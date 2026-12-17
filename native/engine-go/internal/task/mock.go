// 演示/测试用模拟执行器：提供无外部依赖的回复、搜索、文件产物、慢响应与失败场景。
package task

import (
	"context"
	"time"
)

// MockRunner 实现 Runner 接口，用于 mock 模式演示与自动化协议测试。
type MockRunner struct{}

// Models 返回模拟模式内置的视觉模型与文本模型列表。
func (MockRunner) Models() []Model {
	return []Model{
		{ID: "mock-vision", Name: "模拟视觉模型", SupportsImage: true},
		{ID: "mock-text", Name: "模拟文本模型"},
	}
}

// Validate 校验模拟场景名合法性，artifact 场景要求会话已绑定项目。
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

// Run 按预设场景流式发送模拟文本、搜索来源或产物文件事件，并响应上下文取消。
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

// pause 在等待指定时长期间监听上下文取消，超时返回 true，取消返回 false。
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
