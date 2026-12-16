package live

import (
	"encoding/json"
	"time"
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
	breakdown := estimateBreakdown(messages, tools)
	roundSource := "estimated"
	if reported != nil {
		roundSource = "reported"
	}
	u.value.InputTokens += prompt
	u.value.OutputTokens += output
	u.value.TotalTokens += total
	u.value.ContextTokens = prompt
	u.value.ContextSource = source
	u.value.Breakdown = &breakdown
	switch u.reported {
	case 0:
		u.value.Source = "estimated"
	case u.value.Rounds:
		u.value.Source = "reported"
	default:
		u.value.Source = "mixed"
	}
	snapshot := u.value
	step := &task.ContextStep{
		Round: u.value.Rounds, At: time.Now().UTC(), InputTokens: prompt, OutputTokens: output,
		ContextTokens: prompt, ContextWindow: u.value.ContextWindow, Source: roundSource, Breakdown: breakdown,
	}
	emit(task.Update{Usage: &snapshot, ContextStep: step})
}

// 兼容接口省略用量时给出估算。图片使用独立占位估算，避免把 Base64 长度算进文本配额。
func estimatePrompt(messages []model.Message, tools []model.Tool) int {
	return estimateBreakdown(messages, tools).Sum()
}

// estimateBreakdown 按上下文类别拆分估算，和 estimatePrompt 使用同一套字符/字符数折算规则。
func estimateBreakdown(messages []model.Message, tools []model.Tool) (b task.ContextBreakdown) {
	b.System = 3
	for _, tool := range tools {
		params := 0
		if tool.Function.Parameters != nil {
			if raw, err := json.Marshal(tool.Function.Parameters); err == nil {
				params = estimateText(string(raw))
			}
		}
		b.Tools += 24 + estimateText(tool.Function.Name) + estimateText(tool.Function.Description) + params
	}
	for _, msg := range messages {
		overhead := 4 + estimateText(msg.Role)
		b.Reasoning += estimateText(msg.ReasoningContent)
		switch msg.Role {
		case "system":
			b.System += overhead
		case "user":
			b.User += overhead
		case "assistant":
			b.Assistant += overhead
		default:
			b.ToolResults += overhead
		}
		switch content := msg.Content.(type) {
		case string:
			addBreakdownContent(&b, msg.Role, estimateText(content))
		case []model.Part:
			for _, part := range content {
				if part.ImageURL != nil {
					b.Images += 768
				} else {
					addBreakdownContent(&b, msg.Role, estimateText(part.Text))
				}
			}
		}
		for _, call := range msg.Calls {
			b.ToolCalls += estimateText(call.Function.Name) + estimateText(call.Function.Arguments)
		}
	}
	return b
}

func addBreakdownContent(b *task.ContextBreakdown, role string, tokens int) {
	switch role {
	case "system":
		b.System += tokens
	case "user":
		b.User += tokens
	case "assistant":
		b.Assistant += tokens
	default:
		b.ToolResults += tokens
	}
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
