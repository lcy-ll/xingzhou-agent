package live

import (
	"unicode"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
)

type usageTracker struct {
	value    task.Usage
	reported int
}

func (u *usageTracker) record(messages []model.Message, tools []model.Tool, text string, calls []model.Call,
	reported *model.Usage, emit func(task.Update)) {
	prompt, output, total := 0, 0, 0
	u.value.Rounds++
	source := "estimated"
	if reported != nil {
		source = "reported"
		u.reported++
		prompt, output, total = reported.Prompt, reported.Completion, reported.Total
	} else {
		prompt = estimatePrompt(messages, tools)
		output = estimateText(text)
		for _, call := range calls {
			output += estimateText(call.Function.Name) + estimateText(call.Function.Arguments)
		}
	}
	if total == 0 {
		total = prompt + output
	}
	u.value.InputTokens += prompt
	u.value.OutputTokens += output
	u.value.TotalTokens += total
	u.value.ContextTokens = prompt
	u.value.ContextSource = source
	switch u.reported {
	case 0:
		u.value.Source = "estimated"
	case u.value.Rounds:
		u.value.Source = "reported"
	default:
		u.value.Source = "mixed"
	}
	snapshot := u.value
	emit(task.Update{Usage: &snapshot})
}

// 兼容接口省略用量时给出估算。图片使用独立占位估算，避免把 Base64 长度算进文本配额。
func estimatePrompt(messages []model.Message, tools []model.Tool) int {
	result := 3
	for _, msg := range messages {
		result += 4 + estimateText(msg.Role) + estimateText(msg.ReasoningContent)
		switch content := msg.Content.(type) {
		case string:
			result += estimateText(content)
		case []model.Part:
			for _, part := range content {
				if part.ImageURL != nil {
					result += 768
				} else {
					result += estimateText(part.Text)
				}
			}
		}
		for _, call := range msg.Calls {
			result += estimateText(call.Function.Name) + estimateText(call.Function.Arguments)
		}
	}
	for _, tool := range tools {
		result += 24 + estimateText(tool.Function.Name) + estimateText(tool.Function.Description)
	}
	return result
}

func estimateText(value string) int {
	runes := utf8.RuneCountInString(value)
	han := 0
	for _, letter := range value {
		if unicode.Is(unicode.Han, letter) {
			han++
		}
	}
	return han + (runes-han+3)/4
}
