package task

import (
	"fmt"
	"strings"
	"time"
)

func (s *Service) startTeamPhase(team *TeamRun) error {
	role := team.activeRole()
	for i, step := range team.Steps {
		if step.Role != role || step.TaskID != "" {
			continue
		}
		_, err := s.sendLocked(SendInput{
			ChatID: step.ChatID, ClientMessageID: fmt.Sprintf("%s-%d", team.ID, i),
			Text: s.teamBrief(team, i), PlanOnly: role != teamImplementer,
			RequireApproval: team.RequireApproval,
		}, team, i)
		if err != nil {
			return err
		}
	}
	return nil
}

// 任务结算持锁推进阶段。同一阶段的报告齐备后才启动下一步。
func (s *Service) advanceTeam(team *TeamRun) {
	if team == nil || team.activeRole() == "" {
		return
	}
	if s.ctx.Err() != nil || s.storageFailure != nil {
		s.finishTeam(team, "interrupted", "引擎停止，已保留现有结果。")
		return
	}
	role := team.activeRole()
	for _, step := range team.Steps {
		if step.Role != role {
			continue
		}
		run := s.runs[step.TaskID]
		if run == nil || run.chat.active == run {
			return
		}
		if run.record.Status != "completed" {
			s.finishTeam(team, "failed", step.Name+" 的当前步骤未完成，可打开会话查看详情。")
			return
		}
	}
	switch role {
	case teamInvestigator:
		team.Status = "implementing"
	case teamImplementer:
		team.Status = "reviewing"
	case teamReviewer:
		s.finishTeam(team, "completed", "")
		return
	}
	if err := s.startTeamPhase(team); err != nil {
		s.finishTeam(team, "failed", ProtocolError(err).Message)
	}
}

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

func (s *Service) teamBrief(team *TeamRun, index int) string {
	step := team.Steps[index]
	var b strings.Builder
	fmt.Fprintf(&b, "用户指令\n%s\n\n", team.Goal)
	switch step.Role {
	case teamInvestigator:
		focus := [...]string{"入口、调用链和根因", "已有测试、复现步骤和边界场景", "接口依赖、兼容性和改动风险"}
		fmt.Fprintf(&b, "协作分工\n只读调查%s。把文件路径、证据、建议和仍存在的疑问交给主 Bot。", focus[index])
	case teamImplementer:
		b.WriteString("协作分工\n根据用户指令负责开发。核实助手提供的路径和结论，完成代码修改并运行相关检查。以下报告供参考。\n")
		for _, other := range team.Steps {
			if other.Role == teamInvestigator {
				if run := s.runs[other.TaskID]; run != nil {
					fmt.Fprintf(&b, "\n调查报告 · %s（%s）\n%s\n", other.Name, other.TaskID, teamExcerpt(run.assistant.Text, 1800))
				}
			}
		}
	case teamReviewer:
		b.WriteString("协作分工\n独立只读复核实现。核对实际文件、差异及检查记录，交付明确结论和仍需人工验证的事项。\n")
		for _, other := range team.Steps {
			if other.Role != teamImplementer {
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

func teamExcerpt(value string, limit int) string {
	runes := []rune(strings.TrimSpace(value))
	if len(runes) <= limit {
		return string(runes)
	}
	head := limit * 2 / 3
	return string(runes[:head]) + "\n…详见原会话…\n" + string(runes[len(runes)-(limit-head):])
}
