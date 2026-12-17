// 多 Bot 协作阶段推进与简报生成：负责派发阶段任务、按复核结论驱动自动返工闭环及拼接各角色上下文提示。
package task

import (
	"fmt"
	"strings"
	"time"
)

// startTeamPhase 在持有 s.mu 下为当前阶段和返工轮次中尚未派发的步骤逐一触发 Bot 任务。
func (s *Service) startTeamPhase(team *TeamRun) error {
	role := team.activeRole()
	for i, step := range team.Steps {
		if step.Role != role || step.Round != team.ReworkRound || step.TaskID != "" {
			continue
		}
		clientMsgID := fmt.Sprintf("%s-%d", team.ID, i)
		if step.Attempts > 0 {
			clientMsgID = fmt.Sprintf("%s-%d-a%d", team.ID, i, step.Attempts)
		}
		_, err := s.sendLocked(SendInput{
			ChatID: step.ChatID, ClientMessageID: clientMsgID,
			Text: s.teamBrief(team, i), PlanOnly: role != teamImplementer,
			RequireApproval: team.RequireApproval,
		}, team, i)
		if err != nil {
			return err
		}
	}
	return nil
}

// advanceTeam 在持有 s.mu 下于单步任务结束时检查阶段齐备性，推动调查→实现→复核或自动返工流转。
func (s *Service) advanceTeam(team *TeamRun) {
	if team == nil || team.activeRole() == "" {
		return
	}
	if s.ctx.Err() != nil || s.storageFailure != nil {
		s.finishTeam(team, "interrupted", "引擎停止，已保留现有结果。")
		return
	}
	role := team.activeRole()
	var reviewerIdx = -1
	for i, step := range team.Steps {
		if step.Role != role || step.Round != team.ReworkRound {
			continue
		}
		run := s.runs[step.TaskID]
		if run == nil || run.chat.active == run {
			return
		}
		if run.record.Status != "completed" {
			s.finishTeam(team, "failed", step.Name+" 的当前步骤未完成，可打开会话查看详情或单步重试。")
			return
		}
		if role == teamReviewer {
			reviewerIdx = i
		}
	}
	switch role {
	case teamDeliberator:
		s.finishTeam(team, "completed", "")
		return
	case teamInvestigator:
		team.Status = "implementing"
	case teamImplementer:
		team.Status = "reviewing"
	case teamReviewer:
		verdict := ""
		if reviewerIdx >= 0 {
			if run := s.runs[team.Steps[reviewerIdx].TaskID]; run != nil && run.assistant != nil {
				verdict = parseReviewVerdict(run.assistant.Text)
				team.Steps[reviewerIdx].Verdict = verdict
			}
		}
		if verdict == "rework" {
			limit := team.effectiveMaxRework()
			if team.ReworkRound < limit {
				team.ReworkRound++
				team.Status = "implementing"
				s.appendReworkRoundLocked(team, "")
				team.UpdatedAt = time.Now().UTC()
				_ = s.save(change{"team", team.ID, *team})
			} else {
				s.finishTeam(team, "needs_decision",
					fmt.Sprintf("已完成 %d 轮自动返工，复核仍指出阻塞问题。请查看复核意见后决定继续返工或接受当前结果。", team.ReworkRound))
				return
			}
		} else {
			s.finishTeam(team, "completed", "")
			return
		}
	}
	team.UpdatedAt = time.Now().UTC()
	_ = s.save(change{"team", team.ID, *team})
	if err := s.startTeamPhase(team); err != nil {
		s.finishTeam(team, "failed", ProtocolError(err).Message)
	}
}

// appendReworkRoundLocked 在持有 s.mu 下向团队步骤列表追加新一轮「实现 → 审查」步骤。
// 实现者与审查者沿用此前已登记的角色负责人（新流程：协作人员实现、指挥官审查；旧记录保持原角色分配）。
func (s *Service) appendReworkRoundLocked(team *TeamRun, feedback string) {
	var implChatID, implName, implModel string
	var revChatID, revName, revModel string
	for _, step := range team.Steps {
		if step.Role == teamImplementer && implChatID == "" {
			implChatID, implName, implModel = step.ChatID, step.Name, step.ModelID
		}
		if step.Role == teamReviewer && revChatID == "" {
			revChatID, revName, revModel = step.ChatID, step.Name, step.ModelID
		}
	}
	if implChatID == "" && len(team.HelperIDs) > 0 {
		implChatID = team.HelperIDs[0]
	}
	if revChatID == "" {
		revChatID = team.LeadID
	}
	if bot := s.chats[implChatID]; bot != nil {
		implName, implModel = bot.chat.Title, bot.chat.BotModelID
	}
	if bot := s.chats[revChatID]; bot != nil {
		revName, revModel = bot.chat.Title, bot.chat.BotModelID
	}
	baseIdx := len(team.Steps)
	team.Steps = append(team.Steps,
		TeamStep{
			ID:       fmt.Sprintf("step-%d", baseIdx),
			ChatID:   implChatID,
			Name:     implName,
			ModelID:  implModel,
			Role:     teamImplementer,
			Round:    team.ReworkRound,
			Status:   "queued",
			Feedback: feedback,
		},
		TeamStep{
			ID:      fmt.Sprintf("step-%d", baseIdx+1),
			ChatID:  revChatID,
			Name:    revName,
			ModelID: revModel,
			Role:    teamReviewer,
			Round:   team.ReworkRound,
			Status:  "queued",
		},
	)
}

// finishTeam 在持有 s.mu 下将团队置为终态持久化，释放所有参战 Bot 并取消仍关联本团队的活动任务。
func (s *Service) finishTeam(team *TeamRun, status, problem string) {
	team.Status, team.Error = status, problem
	team.UpdatedAt = time.Now().UTC()
	_ = s.save(change{"team", team.ID, *team})
	for _, step := range team.Steps {
		bot := s.chats[step.ChatID]
		if bot == nil || bot.teamID != team.ID {
			continue
		}
		bot.teamID = ""
		if run := bot.active; run != nil && run.record.TeamID == team.ID {
			run.cancel()
		}
	}
}

// parseReviewVerdict 解析复核 Bot 末尾的结构化结论行，仅对明确标注「需返工 / REWORK」触发自动返工。
func parseReviewVerdict(text string) string {
	lines := strings.Split(strings.TrimSpace(text), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if line == "" {
			continue
		}
		clean := strings.Trim(line, "*`#> -•")
		upper := strings.ToUpper(clean)
		switch {
		case strings.Contains(clean, "结论：需返工") || strings.Contains(clean, "结论: 需返工") ||
			strings.Contains(clean, "结论:需返工") || strings.Contains(upper, "VERDICT: REWORK") ||
			strings.Contains(upper, "VERDICT:REWORK"):
			return "rework"
		case strings.Contains(clean, "结论：通过") || strings.Contains(clean, "结论: 通过") ||
			strings.Contains(clean, "结论:通过") || strings.Contains(upper, "VERDICT: PASS") ||
			strings.Contains(upper, "VERDICT:PASS"):
			return "pass"
		}
	}
	return ""
}

// teamBrief 在持有 s.mu 下按步骤角色与返工轮次组装包含前序报告/复核意见的任务简报。
func (s *Service) teamBrief(team *TeamRun, index int) string {
	step := team.Steps[index]
	var b strings.Builder
	fmt.Fprintf(&b, "用户指令\n%s\n\n", team.Goal)
	if team.WorktreePath != "" && (step.Role == teamImplementer || step.Role == teamReviewer) {
		fmt.Fprintf(&b, "隔离工作区\n当前操作运行在独立 Git Worktree（分支 %s），可放心修改与验证，不会直接影响主目录。\n\n", team.WorktreeBranch)
	}
	switch step.Role {
	case teamDeliberator:
		b.WriteString("协作分工\n你正在参与「多 Bot 独立评议」（只读模式）。请基于项目真实代码独立给出你的分析、具体方案、权衡利弊、关键文件路径与潜在风险，避免空泛套话；其他 Bot 也在并行独立作答，你的回答将与他们并排呈现给用户对比。")
	case teamInvestigator:
		focus := [...]string{"入口、调用链和根因", "已有测试、复现步骤和边界场景", "接口依赖、兼容性和改动风险"}
		fmt.Fprintf(&b, "协作分工\n你是协作人员，负责只读调查%s。把文件路径、证据、建议和仍存在的疑问整理清楚，交给负责开发的协作人员。", focus[index%len(focus)])
	case teamImplementer:
		if step.Round == 0 {
			b.WriteString("协作分工\n你是本次协作的开发者，根据指挥官下发的任务负责实现。请结合调查报告核实路径和结论，完成代码修改并运行相关检查。以下调查报告供参考。\n")
			for _, other := range team.Steps {
				if other.Role == teamInvestigator {
					if run := s.runs[other.TaskID]; run != nil {
						fmt.Fprintf(&b, "\n调查报告 · %s（%s）\n%s\n", other.Name, other.TaskID, teamExcerpt(run.assistant.Text, 1800))
					}
				}
			}
		} else {
			fmt.Fprintf(&b, "协作分工（第 %d 轮返工修复）\n根据指挥官在以下审查/人工返工意见中指出的阻塞问题定位并修复，完成后重新运行相关检查确认通过。\n", step.Round)
			if step.Feedback != "" {
				fmt.Fprintf(&b, "\n人工返工意见\n%s\n", step.Feedback)
			}
			for _, other := range team.Steps {
				if other.Role == teamReviewer && other.Round == step.Round-1 {
					if run := s.runs[other.TaskID]; run != nil {
						fmt.Fprintf(&b, "\n上轮审查意见 · %s（%s）\n%s\n", other.Name, other.TaskID, teamExcerpt(run.assistant.Text, 2200))
					}
				}
			}
		}
	case teamReviewer:
		if step.Round == 0 {
			b.WriteString("协作分工\n你是指挥官，负责独立只读审查协作人员交付的实现。核对实际文件、差异及检查记录，交付明确结论和仍需人工验证的事项。\n")
		} else {
			fmt.Fprintf(&b, "协作分工（第 %d 轮审查）\n核对返工后的实际文件、差异及检查记录，确认此前指出的阻塞问题是否已全部解决。\n", step.Round)
		}
		b.WriteString("请在回复末尾单独一行明确写「结论：通过」或「结论：需返工」（仅当存在阻塞性 bug、测试失败或漏改需求时写「结论：需返工」，并逐条列出具体修复项）。\n")
		for _, other := range team.Steps {
			if other.Role != teamImplementer || other.Round != step.Round {
				continue
			}
			run := s.runs[other.TaskID]
			if run == nil {
				continue
			}
			fmt.Fprintf(&b, "\n实现报告 · %s（%s）\n%s\n", other.Name, other.TaskID, teamExcerpt(run.assistant.Text, 1800))
			b.WriteString(teamExcerpt(turnNotes(run), 1800))
		}
	}
	return b.String()
}

// teamExcerpt 将长文本按前 2/3 与后 1/3 截断保留首尾核心内容，控制跨 Bot 传递的上下文长度。
func teamExcerpt(value string, limit int) string {
	runes := []rune(strings.TrimSpace(value))
	if len(runes) <= limit {
		return string(runes)
	}
	head := limit * 2 / 3
	return string(runes[:head]) + "\n…详见原会话…\n" + string(runes[len(runes)-(limit-head):])
}
