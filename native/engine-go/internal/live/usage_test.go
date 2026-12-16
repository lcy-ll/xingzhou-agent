package live

import (
	"testing"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
)

func TestEstimateBreakdownCoversCategoriesAndMatchesPromptEstimate(t *testing.T) {
	systemPrompt := "你是行舟助手\n## 核心行动铁律\n先读文件再修改。\n## 专项规范：视觉美学、前端界面与 2D SVG/Canvas 创作\n注意构图与配色。\n## 当前本机与工作区环境\n- 当前工作目录：/tmp/demo\n"
	messages := []model.Message{
		{Role: "system", Content: systemPrompt},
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
	if b.System == 0 || b.Skills == 0 || b.Injected == 0 || b.Tools == 0 || b.User == 0 || b.Assistant == 0 || b.Reasoning == 0 || b.ToolCalls == 0 || b.ToolResults == 0 || b.Images == 0 {
		t.Fatalf("分类估算缺少类别: %+v", b)
	}
	if b.Sum() != estimatePrompt(messages, tools) {
		t.Fatalf("分类合计 %d 与总估算 %d 不一致", b.Sum(), estimatePrompt(messages, tools))
	}
	_, groups := estimateContext(messages, tools)
	counts := map[string]int{}
	labels := map[string][]string{}
	for _, group := range groups {
		counts[group.Category] = group.Count
		for _, item := range group.Items {
			labels[group.Category] = append(labels[group.Category], item.Label)
		}
	}
	if counts["tools"] != 1 || counts["user"] != 2 || counts["skills"] != 1 || counts["injected"] != 1 || counts["system"] < 2 || counts["images"] != 1 {
		t.Fatalf("上下文分组计数异常: %+v", counts)
	}
	if len(labels["tools"]) != 1 || labels["tools"][0] != "read_file" {
		t.Fatalf("工具定义条目异常: %+v", labels["tools"])
	}
	foundSkill := false
	for _, label := range labels["skills"] {
		if label == "专项规范：视觉美学、前端界面与 2D SVG/Canvas 创作" {
			foundSkill = true
		}
	}
	if !foundSkill {
		t.Fatalf("技能注入条目应保留分节标题: %+v", labels["skills"])
	}
}

func TestUsageRecordCapturesTimingEventsAndReply(t *testing.T) {
	var captured task.Update
	tracker := usageTracker{value: task.Usage{ContextWindow: 100000}}
	messages := []model.Message{{Role: "user", Content: "你好"}}
	meta := roundMeta{DurationMS: 1200, WaitMS: 200, ThinkMS: 300, ReplyMS: 700, Compactions: 1, Prunes: 2}
	tracker.record(messages, nil, "收到", nil, nil, meta, func(u task.Update) { captured = u })
	if captured.ContextStep == nil {
		t.Fatal("应发出上下文快照")
	}
	step := captured.ContextStep
	if step.Round != 1 || !step.Replied || step.DurationMS != 1200 || step.WaitMS != 200 || step.ThinkMS != 300 || step.ReplyMS != 700 || step.Compactions != 1 || step.Prunes != 2 {
		t.Fatalf("快照未记录耗时或事件: %+v", step)
	}
	if len(step.Groups) == 0 {
		t.Fatalf("快照应包含上下文分组明细: %+v", step)
	}
}

func TestBuildContextGroupsCapsItemsWithSummary(t *testing.T) {
	collector := &contextCollector{items: map[string][]task.ContextItem{}}
	for i := 0; i < maxGroupItemsForTest+5; i++ {
		collector.items["user"] = append(collector.items["user"], task.ContextItem{Label: "消息", Tokens: 10})
	}
	collector.breakdown.User = (maxGroupItemsForTest + 5) * 10
	groups := buildContextGroups(collector)
	if len(groups) != 1 {
		t.Fatalf("应只有一个分组: %+v", groups)
	}
	group := groups[0]
	if group.Count != maxGroupItemsForTest+5 || len(group.Items) != 61 {
		t.Fatalf("超限条目应折叠为一条汇总: count=%d items=%d", group.Count, len(group.Items))
	}
	last := group.Items[len(group.Items)-1]
	if last.Label != "其余 5 项" || last.Tokens != 50 {
		t.Fatalf("汇总条目异常: %+v", last)
	}
}

const maxGroupItemsForTest = 60
