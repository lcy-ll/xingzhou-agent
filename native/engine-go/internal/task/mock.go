package task

import (
	"context"
	"time"
)

type MockRunner struct{}

func (MockRunner) Models() []Model {
	return []Model{
		{ID: "mock-vision", Name: "模拟视觉模型", SupportsImage: true},
		{ID: "mock-text", Name: "模拟文本模型"},
	}
}

func (MockRunner) Validate(scenario string, project *string) error {
	switch scenario {
	case "reply", "search", "slow", "failure":
		return nil
	case "artifact":
		if project == nil {
			return fail("project_required", "请先为当前聊天选择项目。")
		}
		return nil
	default:
		return fail("invalid_params", "未知的模拟场景。")
	}
}

func (MockRunner) Run(ctx context.Context, input RunInput, emit func(Update)) error {
	scenario := input.Scenario
	if scenario == "slow" {
		emit(Update{Text: "正在等待模拟回复。"})
		if !pause(ctx, 8*time.Second) {
			return ctx.Err()
		}
	}
	if scenario == "failure" {
		return fail("model_error", "模拟模型返回错误。")
	}
	chunks := []string{"这是", "一条模拟回复。"}
	switch scenario {
	case "search":
		emit(Update{ToolName: "web_search", ToolStatus: "running", ToolDetail: "示例查询"})
		emit(Update{Source: &Source{Title: "模拟搜索结果", URL: "https://example.com/xingzhou-demo"}})
		emit(Update{ToolName: "web_search", ToolStatus: "completed"})
		chunks = []string{"已找到", "一条模拟来源。"}
	case "artifact":
		emit(Update{ToolName: "write_file", ToolStatus: "running", ToolDetail: "demo.txt"})
		emit(Update{File: &FileResult{
			Path: "demo.txt", Change: "created",
			Diff: "--- /dev/null\n+++ b/demo.txt\n@@ -0,0 +1 @@\n+行舟模拟产物\n",
		}})
		emit(Update{ToolName: "write_file", ToolStatus: "completed"})
		chunks = []string{"模拟产物", "已准备好。"}
	}
	for _, chunk := range chunks {
		if !pause(ctx, 35*time.Millisecond) {
			return ctx.Err()
		}
		emit(Update{Text: chunk})
	}
	return nil
}

func pause(ctx context.Context, wait time.Duration) bool {
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}
