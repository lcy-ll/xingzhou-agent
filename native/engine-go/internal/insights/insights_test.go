package insights

import (
	"testing"
	"time"
)

func TestBuildAggregatesAndSortsRuns(t *testing.T) {
	created := time.Date(2026, 12, 17, 0, 0, 0, 0, time.UTC)
	in := Input{
		ChatID: "chat_1", Title: "测试聊天", Now: created.Add(2 * time.Hour),
		Runs: []Run{
			{
				ID: "task_b", CreatedAt: created.Add(time.Minute),
				Usage:     &Usage{InputTokens: 640, OutputTokens: 90, TotalTokens: 730, ContextTokens: 640, ContextWindow: 100000, Rounds: 1},
				Steps:     []Step{{Round: 1, At: created.Add(time.Minute), InputTokens: 640, OutputTokens: 90, ContextTokens: 640, ContextWindow: 100000, Source: "reported"}},
				ToolSteps: []ToolStep{{Name: "read_file", Status: "completed"}},
				Files:     []File{{Path: "a.go", Change: "modified", Added: 3, Removed: 1}},
				Commands:  []Command{{Command: "go test ./...", ExitCode: 0, DurationMS: 30}},
			},
			{
				ID: "task_a", CreatedAt: created,
				Usage: &Usage{InputTokens: 1000, OutputTokens: 120, TotalTokens: 1120, ContextTokens: 1000, ContextWindow: 100000, Rounds: 1},
				Steps: []Step{{Round: 1, At: created.Add(time.Second), InputTokens: 1000, OutputTokens: 120, ContextTokens: 1000, ContextWindow: 100000, Source: "reported"}},
				ToolSteps: []ToolStep{
					{Name: "thinking", Status: "completed"},
					{Name: "read_file", Status: "completed"},
					{Name: "run_command", Status: "failed"},
				},
				Files:    []File{{Path: "a.go", Change: "modified", Added: 2, Removed: 1}},
				Commands: []Command{{Command: "/usr/bin/go test ./...", ExitCode: 1, DurationMS: 20}},
			},
		},
	}
	got := Build(in)
	if len(got.Steps) != 2 || got.Steps[0].TaskID != "task_a" || got.Steps[1].TaskID != "task_b" {
		t.Fatalf("逐轮快照应按任务时间排序并补全任务编号: %+v", got.Steps)
	}
	if got.Totals.Tasks != 2 || got.Totals.Requests != 2 || got.Totals.InputTokens != 1640 || got.Totals.OutputTokens != 210 ||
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
	if got.ChatID != "chat_1" || got.Title != "测试聊天" || !got.GeneratedAt.Equal(in.Now) {
		t.Fatalf("报告头信息异常: %+v", got)
	}
}

func TestBuildLimitsStepsAndCommands(t *testing.T) {
	created := time.Date(2026, 12, 17, 0, 0, 0, 0, time.UTC)
	run := Run{ID: "task_big", CreatedAt: created}
	for i := 0; i < MaxSteps+30; i++ {
		run.Steps = append(run.Steps, Step{Round: i + 1, At: created, InputTokens: 100 + i})
	}
	for i := 0; i < MaxCommands+15; i++ {
		run.Commands = append(run.Commands, Command{Command: "echo ok", ExitCode: 0})
	}
	got := Build(Input{ChatID: "chat_1", Runs: []Run{run}})
	if len(got.Steps) != MaxSteps {
		t.Fatalf("逐轮快照应截断到最近 %d 条，实际 %d", MaxSteps, len(got.Steps))
	}
	if got.Steps[0].Round != 31 || got.Steps[len(got.Steps)-1].Round != MaxSteps+30 {
		t.Fatalf("应保留最近快照: first=%d last=%d", got.Steps[0].Round, got.Steps[len(got.Steps)-1].Round)
	}
	if len(got.Commands) != MaxCommands {
		t.Fatalf("命令记录应截断到最近 %d 条，实际 %d", MaxCommands, len(got.Commands))
	}
}

func TestCommandProgramNormalizesExecutable(t *testing.T) {
	cases := map[string]string{
		"":                                     "",
		"   ":                                  "",
		"/usr/bin/go test ./...":               "go",
		`"/Applications/MyApp/bin/tool" arg`:   "tool",
		"python3 script.py":                    "python3",
		"abcdefghijklmnopqrstuvwxyz0123456789": "abcdefghijklmnopqrstuvwxyz012345",
	}
	for input, want := range cases {
		if got := commandProgram(input); got != want {
			t.Fatalf("commandProgram(%q) = %q, want %q", input, got, want)
		}
	}
}
