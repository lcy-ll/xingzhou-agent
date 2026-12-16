package insights

import (
	"testing"
	"time"
)

func TestBuildAggregatesAndSortsRuns(t *testing.T) {
	created := time.Date(2026, 12, 17, 0, 0, 0, 0, time.UTC)
	in := Input{
		ChatID: "chat_1", Title: "测试聊天", Now: created.Add(2 * time.Hour), UserMessages: 3,
		Runs: []Run{
			{
				ID: "task_b", CreatedAt: created.Add(time.Minute),
				Usage: &Usage{InputTokens: 640, OutputTokens: 90, TotalTokens: 730, ContextTokens: 640, ContextWindow: 100000, Rounds: 1},
				Steps: []Step{{
					Round: 1, At: created.Add(time.Minute), InputTokens: 640, OutputTokens: 90, ContextTokens: 640, ContextWindow: 100000, Source: "reported",
					DurationMS: 800, WaitMS: 100, ThinkMS: 200, ReplyMS: 500, Prunes: 1,
					Groups: []Group{{Category: "injected", Count: 1, Tokens: 50, Items: []Item{{Label: "当前本机与工作区环境", Tokens: 50}}}},
				}},
				ToolSteps: []ToolStep{{Name: "read_file", Status: "completed", DurationMS: 30}},
				Files:     []File{{Path: "a.go", Change: "modified", Added: 3, Removed: 1}},
				Commands:  []Command{{Command: "go test ./...", ExitCode: 0, DurationMS: 30}},
			},
			{
				ID: "task_a", CreatedAt: created,
				Usage: &Usage{InputTokens: 1000, OutputTokens: 120, TotalTokens: 1120, ContextTokens: 1000, ContextWindow: 100000, Rounds: 1},
				Steps: []Step{{
					Round: 1, At: created.Add(time.Second), InputTokens: 1000, OutputTokens: 120, ContextTokens: 1000, ContextWindow: 100000, Source: "reported",
					Replied: true, DurationMS: 1000, WaitMS: 200, ThinkMS: 300, ReplyMS: 500, Compactions: 1,
					Groups: []Group{
						{Category: "skills", Count: 1, Tokens: 100, Items: []Item{{Label: "专项规范", Tokens: 100}}},
						{Category: "injected", Count: 2, Tokens: 200, Items: []Item{{Label: "项目协作约定", Tokens: 120}, {Label: "当前本机与工作区环境", Tokens: 80}}},
					},
				}},
				ToolSteps: []ToolStep{
					{Name: "thinking", Status: "completed"},
					{Name: "read_file", Status: "completed", DurationMS: 50},
					{Name: "run_command", Status: "failed", DurationMS: 20},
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
	if got.Totals.Steps != 3 || got.Totals.ModelReplies != 1 || got.Totals.SkillLoads != 1 || got.Totals.Injections != 3 ||
		got.Totals.Compactions != 1 || got.Totals.Prunes != 1 || got.Totals.UserMessages != 3 ||
		got.Totals.FileReads != 2 || got.Totals.FileWrites != 0 {
		t.Fatalf("活动统计异常: %+v", got.Totals)
	}
	if got.Totals.RequestMS != 1800 || got.Totals.WaitMS != 300 || got.Totals.ThinkMS != 500 || got.Totals.ReplyMS != 1000 ||
		got.Totals.ToolMS != 100 || got.Totals.OtherMS != 0 {
		t.Fatalf("耗时汇总异常: %+v", got.Totals)
	}
	if len(got.Steps[0].Groups) != 2 || got.Steps[0].Groups[0].Category != "skills" || got.Steps[0].Groups[0].Items[0].Label != "专项规范" {
		t.Fatalf("上下文分组明细未透传: %+v", got.Steps[0].Groups)
	}
	if len(got.Tools) != 2 || got.Tools[0].Name != "read_file" || got.Tools[0].DurationMS != 80 {
		t.Fatalf("工具耗时汇总异常: %+v", got.Tools)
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
