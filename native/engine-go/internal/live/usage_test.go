package live

import (
	"testing"

	"xingzhou-agent/native/engine-go/internal/model"
)

func TestEstimateBreakdownCoversCategoriesAndMatchesPromptEstimate(t *testing.T) {
	messages := []model.Message{
		{Role: "system", Content: "你是行舟助手"},
		{Role: "user", Content: "帮我看看这个项目"},
		{Role: "assistant", Content: "先读取文件", ReasoningContent: "先分析问题根因"},
		{Role: "assistant", Calls: []model.Call{{ID: "c1", Type: "function", Function: model.Function{Name: "read_file", Arguments: `{"path":"main.go"}`}}}},
		{Role: "tool", CallID: "c1", Content: `{"path":"main.go","text":"package main"}`},
		{Role: "user", Content: []model.Part{{Type: "text", Text: "图片说明"}, {Type: "image_url", ImageURL: &model.ImageURL{URL: "data:image/png;base64,AA=="}}}},
	}
	tools := []model.Tool{{
		Type: "function",
		Function: model.ToolDefinition{
			Name: "read_file", Description: "读取文件",
			Parameters: map[string]any{"type": "object", "properties": map[string]any{"path": map[string]any{"type": "string"}}},
		},
	}}
	b := estimateBreakdown(messages, tools)
	if b.System == 0 || b.Tools == 0 || b.User == 0 || b.Assistant == 0 || b.Reasoning == 0 || b.ToolCalls == 0 || b.ToolResults == 0 || b.Images == 0 {
		t.Fatalf("分类估算缺少类别: %+v", b)
	}
	if b.Sum() != estimatePrompt(messages, tools) {
		t.Fatalf("分类合计 %d 与总估算 %d 不一致", b.Sum(), estimatePrompt(messages, tools))
	}
}
