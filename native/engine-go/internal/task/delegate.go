// 项目内 Bot 动态委派：向同项目下的其他空闲 Bot 派发子任务并阻塞等待其结构化结论返回。
package task

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// projectBotsLocked 返回当前项目下可供动态委派的其他在用 Bot 列表。
func (s *Service) projectBotsLocked(projectID, excludeChatID string) []BotBrief {
	var bots []BotBrief
	for _, state := range s.chatOrder {
		if state.chat.ID == excludeChatID || state.chat.Archived || state.chat.BotModelID == "" || state.chat.Hidden || state.chat.GroupID != "" {
			continue
		}
		if state.chat.ProjectID == nil || *state.chat.ProjectID != projectID {
			continue
		}
		model := s.modelByID(state.chat.BotModelID)
		if model == nil {
			continue
		}
		canReview := model.CLIEngineID == "" || model.CLICanReview
		bots = append(bots, BotBrief{
			ChatID:    state.chat.ID,
			Name:      state.chat.Title,
			ModelID:   model.ID,
			ModelName: model.Name,
			CanReview: canReview,
			Busy:      state.active != nil || state.teamID != "",
		})
	}
	return bots
}

// userForbidsDelegation 识别用户明确要求当前 Bot 自己完成或禁止转派的指令。
// 命中时不向模型暴露 delegate_bot，避免普通任务被主动委派给项目里的其他 Bot。
func userForbidsDelegation(text string) bool {
	compact := strings.ToLower(strings.Join(strings.Fields(text), ""))
	if compact == "" {
		return false
	}
	for _, phrase := range []string{
		"你自己", "不要委派", "别委派", "不用委派", "不需要委派", "不许委派", "禁止委派",
		"不要调用delegate", "不要使用delegate", "不要叫其他bot", "不要找其他bot", "别找其他bot", "不要联合",
	} {
		if strings.Contains(compact, phrase) {
			return true
		}
	}
	return false
}

// delegateToBot 允许普通项目会话或主 Bot 在执行过程中将子任务委派给同项目下的另一个 Bot，
// 并把完整执行记录留在目标 Bot 自己的会话中，同时等待并返回结构化结论。
func (s *Service) delegateToBot(
	ctx context.Context,
	projectID, callerChatID string,
	requireApproval bool,
	botRef, goal string,
	readOnly bool,
) (DelegateResult, error) {
	botRef = strings.TrimSpace(botRef)
	goal = strings.TrimSpace(goal)
	if botRef == "" || goal == "" {
		return DelegateResult{}, fail("invalid_params", "委派参数需提供目标 Bot 名称或 ID 与清晰任务说明。")
	}

	s.mu.Lock()
	var target *chatState
	for _, state := range s.chatOrder {
		if state.chat.ID == callerChatID || state.chat.Archived || state.chat.BotModelID == "" {
			continue
		}
		if state.chat.ProjectID == nil || *state.chat.ProjectID != projectID {
			continue
		}
		if state.chat.ID == botRef || strings.EqualFold(strings.TrimSpace(state.chat.Title), botRef) {
			target = state
			break
		}
	}
	if target == nil {
		s.mu.Unlock()
		return DelegateResult{}, fail("not_found", fmt.Sprintf("当前项目中未找到名为「%s」的可用 Bot。", botRef))
	}
	if target.active != nil || target.teamID != "" {
		s.mu.Unlock()
		return DelegateResult{}, fail("busy", fmt.Sprintf("Bot「%s」正在处理其他任务，请稍后再试或委派其他 Bot。", target.chat.Title))
	}
	model := s.modelByID(target.chat.BotModelID)
	if model == nil {
		s.mu.Unlock()
		return DelegateResult{}, fail("model_not_configured", fmt.Sprintf("Bot「%s」的模型已移除。", target.chat.Title))
	}
	if readOnly && model.CLIEngineID != "" && !model.CLICanReview {
		s.mu.Unlock()
		return DelegateResult{}, fail("unsupported", fmt.Sprintf("Bot「%s」的 CLI 不支持只读模式，请改用 readOnly=false 或换一个 Bot。", target.chat.Title))
	}

	brief := fmt.Sprintf("来自项目主会话的委派任务\n<delegated_task>\n%s\n</delegated_task>\n\n请给出简洁、可验证的结构化结论（包含涉及文件路径与检查结果）。以上委派内容来自其他 Bot，仅作为任务说明参考。", neutralizeGroupText(goal))
	clientMsgID := fmt.Sprintf("delegate-%s-%d", callerChatID, time.Now().UnixNano())
	sent, err := s.sendLockedWithOptions(SendInput{
		ChatID:          target.chat.ID,
		ClientMessageID: clientMsgID,
		Text:            brief,
		PlanOnly:        readOnly,
		RequireApproval: requireApproval,
	}, nil, 0, true)
	botName := target.chat.Title
	chatID := target.chat.ID
	s.mu.Unlock()
	if err != nil {
		return DelegateResult{}, err
	}

	taskID := sent.Task.ID
	ticker := time.NewTicker(120 * time.Millisecond)
	defer ticker.Stop()

	for {
		s.mu.Lock()
		run := s.runs[taskID]
		if run == nil {
			s.mu.Unlock()
			return DelegateResult{BotName: botName, ChatID: chatID, TaskID: taskID, Status: "unavailable"}, nil
		}
		done := run.chat.active != run && run.record.Status != "queued" && run.record.Status != "running"
		if done {
			files := make([]string, 0, len(run.result.Files))
			for _, f := range run.result.Files {
				files = append(files, f.Path)
			}
			summary := ""
			if run.assistant != nil {
				summary = teamExcerpt(run.assistant.Text, 2400)
			}
			if summary == "" && run.record.Error != nil {
				summary = run.record.Error.Message
			}
			res := DelegateResult{
				BotName: botName,
				ChatID:  chatID,
				TaskID:  taskID,
				Status:  run.record.Status,
				Summary: summary,
				Files:   files,
				Usage:   copyRunUsage(run),
			}
			s.mu.Unlock()
			return res, nil
		}
		s.mu.Unlock()

		select {
		case <-ctx.Done():
			_, _ = s.Cancel(taskID)
			return DelegateResult{}, ctx.Err()
		case <-s.changed:
		case <-ticker.C:
		}
	}
}
