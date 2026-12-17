// command.go 定义 run_command 工具并负责命令输出裁剪、关键报错提取与完整日志落盘。
package live

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

const (
	modelCommandInlineMaxBytes = 16 * 1024
	modelCommandHeadBytes      = 2500
	modelCommandTailBytes      = 5500
	maxDiagnosticLines         = 35
)

var commandLogSeq atomic.Uint64

var diagnosticTokens = []string{
	"--- fail",
	"fail\t",
	"fail:",
	"error:",
	"error ts",
	"fatal:",
	"panic:",
	"exception",
	"traceback",
	"syntaxerror",
	"typeerror",
	"referenceerror",
	"undefined:",
	"cannot ",
	"build failed",
	"exit status",
	"assertion",
	"data race",
}

// commandTool 构造供模型调用的 run_command 工具 JSON Schema 定义。
func commandTool() model.Tool {
	tool := definition("run_command",
		"以当前本机用户完整权限运行任意本地命令或 Shell 命令。可传可执行文件名与 args 参数数组，也可直接将完整 shell 命令传入 command（不传 args 时自动通过 zsh -c 执行）。无命令白名单、无路径或固定超时限制；超大输出会自动保留首尾与关键报错并将完整日志落盘。", "command")
	fields := tool.Function.Parameters["properties"].(map[string]any)
	fields["args"] = map[string]any{"type": "array", "items": map[string]string{"type": "string"}}
	fields["cwd"] = map[string]string{"type": "string", "description": "工作目录，默认使用当前项目或聊天工作区，支持相对路径、~ 或绝对路径"}
	fields["timeoutMs"] = map[string]any{"type": "integer", "description": "可选超时毫秒数，不传或 0 表示不限时（随时可由用户手动停止）"}
	fields["purpose"] = map[string]string{"type": "string"}
	return tool
}

// runCommand 解析命令参数并在当前项目目录下执行本地命令，返回适合模型上下文的结果摘要。
func (r *Runner) runCommand(ctx context.Context, input task.RunInput, arguments string, emit func(task.Update)) (any, error) {
	var call workspace.CommandInput
	if json.Unmarshal([]byte(arguments), &call) != nil {
		return nil, errors.New("命令参数无效")
	}
	if input.Project == nil || input.Project.Path == "" {
		return nil, errors.New("当前任务缺少工作目录")
	}
	result, err := workspace.RunLocalCommand(ctx, input.Project.Path, call)
	if err != nil {
		return nil, err
	}
	emit(task.Update{Command: &result})
	return r.formatCommandResultForModel(input.ID, result), nil
}

// formatCommandResultForModel 在命令输出超过内联阈值时落盘完整日志，并向模型返回裁剪后的首尾与诊断片段。
func (r *Runner) formatCommandResultForModel(taskID string, result workspace.CommandResult) any {
	if len(result.Stdout)+len(result.Stderr) <= modelCommandInlineMaxBytes {
		return result
	}
	logPath := r.persistCommandLog(taskID, result)
	stdoutView, stdoutClipped := compactCommandStream(result.Stdout)
	stderrView, stderrClipped := compactCommandStream(result.Stderr)
	payload := map[string]any{
		"command":    result.Command,
		"args":       result.Args,
		"cwd":        result.Cwd,
		"exitCode":   result.ExitCode,
		"stdout":     stdoutView,
		"stderr":     stderrView,
		"durationMs": result.DurationMS,
		"timedOut":   result.TimedOut,
		"cancelled":  result.Cancelled,
		"truncated":  result.Truncated || stdoutClipped || stderrClipped,
	}
	if result.Purpose != "" {
		payload["purpose"] = result.Purpose
	}
	if logPath != "" {
		payload["logFile"] = logPath
		payload["note"] = "命令输出较长，已自动提取首尾与关键报错行以节省上下文；如需完整明细可用 read_file 分段读取 logFile。"
	}
	return payload
}

// persistCommandLog 将超长命令的完整 stdout/stderr 写入档案 command-logs 目录供按需分段读取。
func (r *Runner) persistCommandLog(taskID string, result workspace.CommandResult) string {
	dir := filepath.Join(os.TempDir(), "xingzhou-command-logs")
	if r != nil && r.profile != "" {
		dir = filepath.Join(r.profile, "command-logs")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return ""
	}
	seq := commandLogSeq.Add(1)
	safeID := strings.Map(func(c rune) rune {
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			return c
		}
		return '_'
	}, taskID)
	if safeID == "" {
		safeID = "cmd"
	}
	name := fmt.Sprintf("%s-%d-%d.log", safeID, time.Now().Unix(), seq)
	fullPath := filepath.Join(dir, name)
	var b strings.Builder
	fmt.Fprintf(&b, "$ %s\ncwd: %s\nexitCode: %d\ndurationMs: %d\n\n", result.DisplayCommand(), result.Cwd, result.ExitCode, result.DurationMS)
	if result.Stdout != "" {
		b.WriteString("=== STDOUT ===\n")
		b.WriteString(result.Stdout)
		b.WriteString("\n")
	}
	if result.Stderr != "" {
		b.WriteString("=== STDERR ===\n")
		b.WriteString(result.Stderr)
		b.WriteString("\n")
	}
	if err := os.WriteFile(fullPath, []byte(b.String()), 0600); err != nil {
		return ""
	}
	return fullPath
}

// compactCommandStream 保留长命令输出的头部、中间命中的关键报错行及完整末尾，防止编译或单测失败根因被截断。
func compactCommandStream(raw string) (string, bool) {
	if len(raw) <= modelCommandHeadBytes+modelCommandTailBytes+512 {
		return raw, false
	}
	head := strings.ToValidUTF8(raw[:modelCommandHeadBytes], "")
	tailStart := len(raw) - modelCommandTailBytes
	tail := strings.ToValidUTF8(raw[tailStart:], "")
	middle := raw[modelCommandHeadBytes:tailStart]

	diagLines := extractDiagnosticLines(middle, maxDiagnosticLines)
	var b strings.Builder
	b.WriteString(head)
	if len(diagLines) > 0 {
		fmt.Fprintf(&b, "\n\n…[中间省略 %d 字节过程日志，已提取 %d 条关键诊断/报错行]…\n", len(middle), len(diagLines))
		b.WriteString(strings.Join(diagLines, "\n"))
		b.WriteString("\n…[以下为命令末尾输出]…\n\n")
	} else {
		fmt.Fprintf(&b, "\n\n…[中间省略 %d 字节过程日志，以下为命令末尾输出]…\n\n", len(middle))
	}
	b.WriteString(tail)
	return b.String(), true
}

// extractDiagnosticLines 从被省略的中间日志中扫描常见编译、测试及运行时报错行并去重限流。
func extractDiagnosticLines(middle string, limit int) []string {
	var hits []string
	seen := make(map[string]bool)
	for _, rawLine := range strings.Split(middle, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || len(line) < 4 {
			continue
		}
		lower := strings.ToLower(line)
		matched := false
		for _, tok := range diagnosticTokens {
			if strings.Contains(lower, tok) {
				matched = true
				break
			}
		}
		if !matched {
			continue
		}
		clipped := clipRunes(line, 240)
		if seen[clipped] {
			continue
		}
		seen[clipped] = true
		hits = append(hits, clipped)
		if len(hits) >= limit {
			break
		}
	}
	return hits
}
