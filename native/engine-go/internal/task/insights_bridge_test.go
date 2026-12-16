package task

import (
	"context"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/workspace"
)

func intPtr(v int) *int { return &v }

func TestContextInsightsAggregatesStepsAndActivity(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	service := New(ctx, &captureRunner{})
	chat, err := service.CreateChat(nil)
	if err != nil {
		t.Fatal(err)
	}
	created := time.Date(2026, 12, 17, 0, 0, 0, 0, time.UTC)
	stepOne := ContextStep{TaskID: "task_a", Round: 1, At: created.Add(time.Second), InputTokens: 1000, OutputTokens: 120, ContextTokens: 1000, ContextWindow: 100000,
		Source: "reported", Breakdown: ContextBreakdown{System: 400, Tools: 200, User: 100, Assistant: 200, ToolResults: 100}}
	stepTwo := ContextStep{TaskID: "task_b", Round: 1, At: created.Add(time.Minute), InputTokens: 640, OutputTokens: 90, ContextTokens: 640, ContextWindow: 100000,
		Source: "reported", Breakdown: ContextBreakdown{System: 300, Tools: 150, User: 80, Assistant: 60, ToolResults: 50}}
	service.runs["task_a"] = &runState{
		record: Record{ID: "task_a", ChatID: chat.ID, Status: "completed", CreatedAt: created},
		chat:   service.chats[chat.ID],
		result: Result{
			TaskID: "task_a", Usage: &Usage{InputTokens: 1000, OutputTokens: 120, TotalTokens: 1120, ContextTokens: 1000, ContextWindow: 100000, Rounds: 1},
			ContextSteps: []ContextStep{stepOne},
			ToolSteps: []ToolStep{
				{ID: "1", Name: "thinking", Status: "completed"},
				{ID: "2", Name: "read_file", Status: "completed"},
				{ID: "3", Name: "run_command", Status: "failed"},
			},
			Files:    []FileResult{{Path: "a.go", Change: "modified", Added: intPtr(2), Removed: intPtr(1)}},
			Commands: []workspace.CommandResult{{Command: "/usr/bin/go test ./...", ExitCode: 1, DurationMS: 20}},
		},
	}
	service.runs["task_b"] = &runState{
		record: Record{ID: "task_b", ChatID: chat.ID, Status: "completed", CreatedAt: created.Add(time.Minute)},
		chat:   service.chats[chat.ID],
		result: Result{
			TaskID: "task_b", Usage: &Usage{InputTokens: 640, OutputTokens: 90, TotalTokens: 730, ContextTokens: 640, ContextWindow: 100000, Rounds: 1},
			ContextSteps: []ContextStep{stepTwo},
			ToolSteps:    []ToolStep{{ID: "4", Name: "read_file", Status: "completed"}},
			Files:        []FileResult{{Path: "a.go", Change: "modified", Added: intPtr(3), Removed: intPtr(1)}},
			Commands:     []workspace.CommandResult{{Command: "go test ./...", ExitCode: 0, DurationMS: 30}},
		},
	}
	got, err := service.ContextInsights(chat.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Steps) != 2 || got.Steps[0].TaskID != "task_a" || got.Steps[1].TaskID != "task_b" {
		t.Fatalf("逐轮快照排序异常: %+v", got.Steps)
	}
	if got.Totals.Requests != 2 || got.Totals.InputTokens != 1640 || got.Totals.OutputTokens != 210 ||
		got.Totals.PeakContextTokens != 1000 || got.Totals.LatestContextTokens != 640 || got.Totals.ContextWindow != 100000 {
		t.Fatalf("用量汇总异常: %+v", got.Totals)
	}
	if got.Totals.ToolCalls != 3 || got.Totals.FailedToolCalls != 1 || len(got.Tools) != 2 || got.Tools[0].Name != "read_file" || got.Tools[0].Count != 2 {
		t.Fatalf("工具汇总异常: totals=%+v tools=%+v", got.Totals, got.Tools)
	}
	if got.Totals.Commands != 2 || got.Totals.FailedCommands != 1 || got.Commands[0].Program != "go" || got.Commands[1].Program != "go" {
		t.Fatalf("命令汇总异常: totals=%+v commands=%+v", got.Totals, got.Commands)
	}
	if got.Totals.ChangedFiles != 1 || len(got.Files) != 1 || got.Files[0].Added != 5 || got.Files[0].Removed != 2 || got.Files[0].Operations != 2 {
		t.Fatalf("文件汇总异常: totals=%+v files=%+v", got.Totals, got.Files)
	}
}
