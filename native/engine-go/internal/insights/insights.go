// Package insights 汇总单个聊天的上下文快照、工具调用、文件改动与命令执行。
// 该包只依赖传入的快照数据，不访问任务存储，便于独立测试与后续按插件方式扩展。
package insights

import (
	"sort"
	"strings"
	"time"
)

// Breakdown 是单次模型请求的上下文分类估算（单位 token）。
type Breakdown struct {
	System      int `json:"system"`
	Tools       int `json:"tools"`
	User        int `json:"user"`
	Assistant   int `json:"assistant"`
	Reasoning   int `json:"reasoning"`
	ToolCalls   int `json:"toolCalls"`
	ToolResults int `json:"toolResults"`
	Images      int `json:"images"`
}

// Step 是一次模型请求的上下文快照。
type Step struct {
	TaskID        string    `json:"taskId,omitempty"`
	Round         int       `json:"round"`
	At            time.Time `json:"at"`
	InputTokens   int       `json:"inputTokens"`
	OutputTokens  int       `json:"outputTokens"`
	ContextTokens int       `json:"contextTokens"`
	ContextWindow int       `json:"contextWindow,omitempty"`
	Source        string    `json:"source"`
	Breakdown     Breakdown `json:"breakdown"`
}

// Usage 是任务累计用量输入。
type Usage struct {
	InputTokens   int
	OutputTokens  int
	TotalTokens   int
	ContextTokens int
	ContextWindow int
	Rounds        int
}

type ToolStep struct {
	Name   string
	Status string
}

type File struct {
	Path    string
	Change  string
	Added   int
	Removed int
}

type Command struct {
	Command    string
	ExitCode   int
	DurationMS int64
	TimedOut   bool
	Cancelled  bool
}

// Run 是单个任务的洞察输入快照。
type Run struct {
	ID        string
	CreatedAt time.Time
	Usage     *Usage
	Steps     []Step
	ToolSteps []ToolStep
	Files     []File
	Commands  []Command
}

// Input 是单个聊天的洞察输入。
type Input struct {
	ChatID string
	Title  string
	Now    time.Time
	Runs   []Run
}

// Totals 是聊天内任务汇总，供上下文洞察页顶部卡片使用。
type Totals struct {
	Tasks               int `json:"tasks"`
	Requests            int `json:"requests"`
	InputTokens         int `json:"inputTokens"`
	OutputTokens        int `json:"outputTokens"`
	TotalTokens         int `json:"totalTokens"`
	PeakContextTokens   int `json:"peakContextTokens"`
	LatestContextTokens int `json:"latestContextTokens"`
	ContextWindow       int `json:"contextWindow,omitempty"`
	ToolCalls           int `json:"toolCalls"`
	FailedToolCalls     int `json:"failedToolCalls"`
	Commands            int `json:"commands"`
	FailedCommands      int `json:"failedCommands"`
	ChangedFiles        int `json:"changedFiles"`
}

type ToolStat struct {
	Name   string `json:"name"`
	Count  int    `json:"count"`
	Failed int    `json:"failed"`
}

type FileStat struct {
	Path       string `json:"path"`
	Change     string `json:"change"`
	Added      int    `json:"added"`
	Removed    int    `json:"removed"`
	Operations int    `json:"operations"`
	LastTaskID string `json:"lastTaskId,omitempty"`
}

type CommandStat struct {
	TaskID     string `json:"taskId"`
	Command    string `json:"command"`
	Program    string `json:"program"`
	ExitCode   int    `json:"exitCode"`
	DurationMS int64  `json:"durationMs"`
	TimedOut   bool   `json:"timedOut"`
	Cancelled  bool   `json:"cancelled"`
}

// Report 是上下文洞察接口返回结构。
type Report struct {
	ChatID      string        `json:"chatId"`
	Title       string        `json:"title"`
	GeneratedAt time.Time     `json:"generatedAt"`
	Steps       []Step        `json:"steps"`
	Totals      Totals        `json:"totals"`
	Tools       []ToolStat    `json:"tools"`
	Files       []FileStat    `json:"files"`
	Commands    []CommandStat `json:"commands"`
}

// MaxSteps 与 MaxCommands 限制返回的历史明细数量，避免长会话响应过大。
const MaxSteps = 240
const MaxCommands = 60

// Build 汇总聊天内各任务的逐轮快照、工具调用、文件改动和命令执行。
func Build(in Input) Report {
	now := in.Now
	if now.IsZero() {
		now = time.Now().UTC()
	}
	out := Report{
		ChatID: in.ChatID, Title: in.Title, GeneratedAt: now,
		Steps: []Step{}, Tools: []ToolStat{}, Files: []FileStat{}, Commands: []CommandStat{},
	}
	runs := append([]Run(nil), in.Runs...)
	sort.SliceStable(runs, func(i, j int) bool {
		if !runs[i].CreatedAt.Equal(runs[j].CreatedAt) {
			return runs[i].CreatedAt.Before(runs[j].CreatedAt)
		}
		return runs[i].ID < runs[j].ID
	})
	toolMap := map[string]*ToolStat{}
	fileMap := map[string]*FileStat{}
	for _, run := range runs {
		out.Totals.Tasks++
		if usage := run.Usage; usage != nil {
			out.Totals.Requests += usage.Rounds
			out.Totals.InputTokens += usage.InputTokens
			out.Totals.OutputTokens += usage.OutputTokens
			out.Totals.TotalTokens += usage.TotalTokens
			if usage.ContextWindow > 0 {
				out.Totals.ContextWindow = usage.ContextWindow
			}
			if usage.ContextTokens > out.Totals.PeakContextTokens {
				out.Totals.PeakContextTokens = usage.ContextTokens
			}
			out.Totals.LatestContextTokens = usage.ContextTokens
		}
		for _, step := range run.Steps {
			if step.TaskID == "" {
				step.TaskID = run.ID
			}
			if step.InputTokens > out.Totals.PeakContextTokens {
				out.Totals.PeakContextTokens = step.InputTokens
			}
			if step.ContextWindow > 0 {
				out.Totals.ContextWindow = step.ContextWindow
			}
			out.Totals.LatestContextTokens = step.InputTokens
			out.Steps = append(out.Steps, step)
		}
		if len(run.Steps) > 0 && (run.Usage == nil || run.Usage.Rounds == 0) {
			out.Totals.Requests += len(run.Steps)
		}
		for _, step := range run.ToolSteps {
			if step.Name == "" || step.Name == "thinking" {
				continue
			}
			item := toolMap[step.Name]
			if item == nil {
				item = &ToolStat{Name: step.Name}
				toolMap[step.Name] = item
			}
			item.Count++
			if step.Status == "failed" {
				item.Failed++
				out.Totals.FailedToolCalls++
			}
			out.Totals.ToolCalls++
		}
		for _, file := range run.Files {
			item := fileMap[file.Path]
			if item == nil {
				item = &FileStat{Path: file.Path}
				fileMap[file.Path] = item
			}
			item.Change = file.Change
			item.Added += file.Added
			item.Removed += file.Removed
			item.Operations++
			item.LastTaskID = run.ID
		}
		for _, command := range run.Commands {
			failed := command.ExitCode != 0 || command.TimedOut || command.Cancelled
			out.Totals.Commands++
			if failed {
				out.Totals.FailedCommands++
			}
			out.Commands = append(out.Commands, CommandStat{
				TaskID: run.ID, Command: command.Command, Program: commandProgram(command.Command),
				ExitCode: command.ExitCode, DurationMS: command.DurationMS, TimedOut: command.TimedOut, Cancelled: command.Cancelled,
			})
		}
	}
	if len(out.Steps) > MaxSteps {
		out.Steps = out.Steps[len(out.Steps)-MaxSteps:]
	}
	if len(out.Commands) > MaxCommands {
		out.Commands = out.Commands[len(out.Commands)-MaxCommands:]
	}
	for _, item := range toolMap {
		out.Tools = append(out.Tools, *item)
	}
	sort.Slice(out.Tools, func(i, j int) bool {
		if out.Tools[i].Count != out.Tools[j].Count {
			return out.Tools[i].Count > out.Tools[j].Count
		}
		return out.Tools[i].Name < out.Tools[j].Name
	})
	for _, item := range fileMap {
		out.Files = append(out.Files, *item)
	}
	sort.Slice(out.Files, func(i, j int) bool {
		left, right := out.Files[i].Added+out.Files[i].Removed, out.Files[j].Added+out.Files[j].Removed
		if left != right {
			return left > right
		}
		return out.Files[i].Path < out.Files[j].Path
	})
	out.Totals.ChangedFiles = len(out.Files)
	return out
}

func commandProgram(raw string) string {
	fields := strings.Fields(strings.TrimSpace(raw))
	if len(fields) == 0 {
		return ""
	}
	program := strings.Trim(fields[0], "\"'")
	if slash := strings.LastIndexAny(program, `/\\`); slash >= 0 && slash+1 < len(program) {
		program = program[slash+1:]
	}
	if len(program) > 32 {
		program = program[:32]
	}
	return program
}
