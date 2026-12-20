// 对话历史上下文构建：按窗口与预算拼装历史轮次、附加产物/命令备注并将更早轮次折叠为工作记忆摘要。
package task

import (
	"fmt"
	"strings"
)

// turnNotes 提取单轮任务的决策选择、有效产物文件与最近命令状态，拼成简洁备注供后续模型核对。
func turnNotes(r *runState) string {
	var notes []string
	for _, choice := range r.result.Decisions {
		notes = append(notes, "用户选择："+choice)
	}
	var files []string
	for _, f := range r.result.Files {
		state := f.Change
		if f.Undone || r.result.Undo == "undone" {
			state = "已撤销"
		}
		files = append(files, f.Path+"("+state+")")
	}
	if len(files) > 0 {
		notes = append(notes, "本轮产物文件："+strings.Join(files, ", "))
	}
	cmds := r.result.Commands
	for _, c := range cmds[max(0, len(cmds)-3):] {
		line := []rune(c.DisplayCommand())
		command := string(line[:min(len(line), 160)])
		state := fmt.Sprintf("退出码 %d", c.ExitCode)
		switch {
		case c.TimedOut:
			state = "超时"
		case c.Cancelled:
			state = "取消"
		}
		notes = append(notes, fmt.Sprintf("命令 %s（%s）", command, state))
	}
	if r.record.Status != "completed" {
		notes = append(notes, "任务状态："+r.record.Status)
	}
	if len(notes) == 0 {
		return ""
	}
	return "[" + strings.Join(notes, "。") + "]"
}

// 单聊历史上下文预算：最多带最近 12 条消息、100 KiB 文本与 8 张图；
// 其中最近 6 条保留原文，更早消息按角色节选（用户 3000 字、助手 1200 字），避免长回复反复占用输入 token。
const (
	recentHistoryWindow      = 12
	recentHistoryFull        = 6
	historyTextBudget        = 100 * 1024
	historyUserMaxRunes      = 3000
	historyAssistantMaxRunes = 1200
)

// clipHistoryText 按距当前轮次的位置节选历史消息：较近消息保留原文，较早消息保留开头与结尾并标注省略中段。
// 保留结尾可避免长消息里的最终结论、用户诉求或群聊提示词末尾的当前消息被切掉。
func clipHistoryText(role, text string, indexFromLatest int) string {
	if indexFromLatest < recentHistoryFull {
		return text
	}
	limit := historyUserMaxRunes
	if role != "user" {
		limit = historyAssistantMaxRunes
	}
	runes := []rune(text)
	if len(runes) <= limit {
		return text
	}
	head := limit * 3 / 4
	tail := limit - head
	return string(runes[:head]) + "…（较早消息中段已节选）…" + string(runes[len(runes)-tail:])
}

// contextTurns 在持有 s.mu 下从后向前截取最多 12 条历史消息（限 100 KiB 文本与 8 张图），超出部分折叠为摘要。
func (s *Service) contextTurns(run *runState) ([]Turn, error) {
	messages := run.chat.messages[:len(run.chat.messages)-1]
	const recentWindow = recentHistoryWindow
	turns := make([]Turn, 0, min(recentWindow+1, len(messages)))
	imagesLeft, textLeft := 8, historyTextBudget
	earliestIncluded := len(messages)
	for i := len(messages) - 1; i >= 0 && len(turns) < recentWindow; i-- {
		message := messages[i]
		if len(message.Text) > textLeft {
			break
		}
		textLeft -= len(message.Text)
		body := clipHistoryText(message.Role, message.Text, len(turns))
		turnText := body
		if message.Role == "assistant" {
			if prev := s.runs[message.TaskID]; prev != nil {
				if note := turnNotes(prev); note != "" {
					turnText = strings.TrimSpace(body + "\n\n" + note)
				}
			}
		}
		turn := Turn{Role: message.Role, Text: turnText}
		for _, image := range message.Images[:min(len(message.Images), imagesLeft)] {
			data, err := s.imageData(s.images[image.ID])
			if err != nil {
				return nil, err
			}
			turn.Images = append(turn.Images, data)
			imagesLeft--
		}
		if turn.Text != "" || len(turn.Images) > 0 {
			turns = append(turns, turn)
			earliestIncluded = i
		}
	}
	for left, right := 0, len(turns)-1; left < right; left, right = left+1, right-1 {
		turns[left], turns[right] = turns[right], turns[left]
	}
	// 当会话超过最近保留窗口时，将更早的历史轮次折叠为一条结构化工作记忆摘要，防止长对话断层失忆。
	if earliestIncluded > 0 {
		if summary := s.summarizeOlderMessages(messages[:earliestIncluded]); summary != "" {
			turns = append([]Turn{{Role: "assistant", Text: summary}}, turns...)
		}
	}
	return turns, nil
}

// summarizeOlderMessages 将滑出最近窗口的早期消息提炼为用户诉求列表与未撤销改动文件清单。
func (s *Service) summarizeOlderMessages(older []*Message) string {
	var userGoals []string
	var touchedFiles []string
	seenFiles := make(map[string]bool)
	for _, msg := range older {
		if msg.Role == "user" {
			line := strings.TrimSpace(strings.ReplaceAll(msg.Text, "\n", " "))
			if line != "" {
				runes := []rune(line)
				if len(runes) > 120 {
					line = string(runes[:120]) + "…"
				}
				userGoals = append(userGoals, line)
			}
		} else if msg.Role == "assistant" && msg.TaskID != "" {
			if prevRun := s.runs[msg.TaskID]; prevRun != nil {
				for _, decision := range prevRun.result.Decisions {
					userGoals = append(userGoals, "用户选择："+decision)
				}
				if prevRun.result.Undo == "undone" {
					continue
				}
				for _, f := range prevRun.result.Files {
					if !f.Undone && !seenFiles[f.Path] {
						seenFiles[f.Path] = true
						touchedFiles = append(touchedFiles, f.Path+"("+f.Change+")")
					}
				}
			}
		}
	}
	if len(userGoals) == 0 && len(touchedFiles) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("[早期对话工作记忆摘要：以下为更早轮次的背景概要，供连续理解使用]\n")
	if len(userGoals) > 0 {
		start := max(0, len(userGoals)-10)
		b.WriteString("- 早期用户诉求：\n")
		for _, g := range userGoals[start:] {
			b.WriteString("  - ")
			b.WriteString(g)
			b.WriteByte('\n')
		}
	}
	if len(touchedFiles) > 0 {
		limit := min(len(touchedFiles), 24)
		b.WriteString("- 早期改动过的文件：")
		b.WriteString(strings.Join(touchedFiles[:limit], ", "))
		b.WriteByte('\n')
	}
	return strings.TrimSpace(b.String())
}
