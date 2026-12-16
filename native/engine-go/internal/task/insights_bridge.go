package task

import (
	"time"

	"xingzhou-agent/native/engine-go/internal/insights"
)

// ContextInsights 汇总单个聊天的上下文快照与文件/命令/工具活动。
// 该文件只负责把任务存储中的状态转换为 insights 包的输入，具体聚合逻辑在 internal/insights。
func (s *Service) ContextInsights(chatID string) (insights.Report, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.chats[chatID]
	if state == nil {
		return insights.Report{}, fail("not_found", "未找到指定聊天。")
	}
	input := insights.Input{ChatID: chatID, Title: state.chat.Title, Now: time.Now().UTC()}
	for _, run := range s.runs {
		if run.record.ChatID != chatID {
			continue
		}
		item := insights.Run{ID: run.record.ID, CreatedAt: run.record.CreatedAt}
		if usage := run.result.Usage; usage != nil {
			item.Usage = &insights.Usage{
				InputTokens: usage.InputTokens, OutputTokens: usage.OutputTokens, TotalTokens: usage.TotalTokens,
				ContextTokens: usage.ContextTokens, ContextWindow: usage.ContextWindow, Rounds: usage.Rounds,
			}
		}
		for _, step := range run.result.ContextSteps {
			item.Steps = append(item.Steps, insights.Step{
				TaskID: step.TaskID, Round: step.Round, At: step.At,
				InputTokens: step.InputTokens, OutputTokens: step.OutputTokens,
				ContextTokens: step.ContextTokens, ContextWindow: step.ContextWindow, Source: step.Source,
				Breakdown: insights.Breakdown{
					System: step.Breakdown.System, Tools: step.Breakdown.Tools, User: step.Breakdown.User,
					Assistant: step.Breakdown.Assistant, Reasoning: step.Breakdown.Reasoning,
					ToolCalls: step.Breakdown.ToolCalls, ToolResults: step.Breakdown.ToolResults, Images: step.Breakdown.Images,
				},
			})
		}
		for _, step := range run.result.ToolSteps {
			item.ToolSteps = append(item.ToolSteps, insights.ToolStep{Name: step.Name, Status: step.Status})
		}
		for _, file := range run.result.Files {
			entry := insights.File{Path: file.Path, Change: file.Change}
			if file.Added != nil {
				entry.Added = *file.Added
			}
			if file.Removed != nil {
				entry.Removed = *file.Removed
			}
			item.Files = append(item.Files, entry)
		}
		for _, command := range run.result.Commands {
			item.Commands = append(item.Commands, insights.Command{
				Command: command.Command, ExitCode: command.ExitCode, DurationMS: command.DurationMS,
				TimedOut: command.TimedOut, Cancelled: command.Cancelled,
			})
		}
		input.Runs = append(input.Runs, item)
	}
	return insights.Build(input), nil
}
