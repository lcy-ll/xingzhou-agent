// Package geminidock 把 GeminiDock（gemini-app-run）包装成行舟可直接选择的模型。
package geminidock

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/task"
)

const (
	// ModelID 是内置 Gemini.app 模型在行舟协议中的唯一标识。
	ModelID = "gemini-app"
	// ModelName 是模型选择器中展示的名称。
	ModelName = "Gemini.app"
	// defaultTimeoutMin 是单次 Gemini.app 后台任务的默认超时（分钟）。
	defaultTimeoutMin = 15
)

// Binary 返回可执行的 gemini-app-run 或 geminidock 路径。
func Binary() (string, error) {
	if override := strings.TrimSpace(os.Getenv("GEMINI_APP_RUN_BIN")); override != "" {
		if isExecutable(override) {
			return override, nil
		}
		return "", fmt.Errorf("GEMINI_APP_RUN_BIN 指向的文件不可执行：%s", override)
	}
	var candidates []string
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		candidates = append(candidates,
			filepath.Join(home, ".local", "bin", "geminidock"),
			filepath.Join(home, ".local", "share", "geminidock", "gemini-app-run"),
		)
	}
	if path, err := exec.LookPath("gemini-app-run"); err == nil {
		candidates = append(candidates, path)
	}
	for _, candidate := range candidates {
		if isExecutable(candidate) {
			return candidate, nil
		}
	}
	return "", errors.New("未找到 GeminiDock（gemini-app-run），请确认已安装并位于 ~/.local/bin 或 ~/.local/share/geminidock")
}

// Available 报告当前机器是否可使用 GeminiDock 模型。
func Available() bool {
	_, err := Binary()
	return err == nil
}

func isExecutable(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir() && info.Mode()&0111 != 0
}

// buildBrief 将行舟会话的最近上下文与最新用户任务整理为交给 Gemini.app 的任务书正文。
func buildBrief(input task.RunInput) string {
	if len(input.Turns) == 0 {
		return ""
	}
	last := input.Turns[len(input.Turns)-1]
	var b strings.Builder
	if input.PlanOnly {
		b.WriteString("本轮只读：请只阅读代码并报告发现，不要修改文件或运行可能写入的命令。\n\n")
	}
	history := input.Turns[:len(input.Turns)-1]
	start := max(0, len(history)-6)
	if start < len(history) {
		b.WriteString("## 最近对话上下文（供参考）\n")
		for _, turn := range history[start:] {
			text := strings.TrimSpace(turn.Text)
			if text == "" {
				continue
			}
			role := "助手"
			if turn.Role == "user" {
				role = "用户"
			}
			b.WriteString(role + "：" + clipRunes(text, 1600) + "\n\n")
		}
		b.WriteString("## 本次任务\n")
	}
	b.WriteString(strings.TrimSpace(last.Text))
	return strings.TrimSpace(b.String())
}

func clipRunes(text string, limit int) string {
	if utf8.RuneCountInString(text) <= limit {
		return text
	}
	runes := []rune(text)
	return string(runes[:limit]) + "…"
}

// cleanResult 去掉 result.md 末尾用于标识完成的 DONE 行与空白。
func cleanResult(raw string) string {
	lines := strings.Split(raw, "\n")
	for len(lines) > 0 && strings.TrimSpace(lines[len(lines)-1]) == "" {
		lines = lines[:len(lines)-1]
	}
	if len(lines) > 0 {
		last := strings.Trim(strings.TrimSpace(lines[len(lines)-1]), "`*_ \t\r")
		if strings.EqualFold(last, "DONE") {
			lines = lines[:len(lines)-1]
		}
	}
	return strings.TrimSpace(strings.Join(lines, "\n"))
}

func tailText(raw string, maxLines int) string {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	filtered := make([]string, 0, len(lines))
	for _, line := range lines {
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			filtered = append(filtered, trimmed)
		}
	}
	if len(filtered) > maxLines {
		filtered = filtered[len(filtered)-maxLines:]
	}
	return clipRunes(strings.Join(filtered, "\n"), 800)
}

func describeExit(code int, stderr string) string {
	hint := ""
	switch code {
	case 10:
		hint = "辅助功能权限未授权或失效，请在系统设置中重新授权 gemini-ax-helper。"
	case 11:
		hint = "屏幕已锁定，解锁屏幕后重试。"
	case 13:
		hint = "项目目录未在 Gemini.app 中连接，或后台槽位全部被占用。"
	case 14:
		hint = "已尝试发送但界面未确认，可能已发出，请先检查 Gemini.app 再决定是否重发。"
	case 16, 17:
		hint = "Gemini.app 提前停顿或等待人工确认，未写出 DONE。"
	case 124:
		hint = "等待结果超时。"
	}
	detail := tailText(stderr, 4)
	message := fmt.Sprintf("Gemini.app 执行失败（退出码 %d）", code)
	if hint != "" {
		message += "：" + hint
	}
	if detail != "" {
		message += "\n" + detail
	}
	return message
}

// commandEnv 返回补齐常用工具目录的进程环境，避免 GUI 启动时 PATH 缺少 Homebrew Python 或 ~/.local/bin。
func commandEnv() []string {
	oldPath := os.Getenv("PATH")
	var prefixes []string
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		prefixes = append(prefixes, filepath.Join(home, ".local", "bin"))
	}
	prefixes = append(prefixes, "/opt/homebrew/bin", "/usr/local/bin")
	pathValue := strings.Join(prefixes, ":")
	if oldPath != "" {
		pathValue += ":" + oldPath
	}
	env := make([]string, 0, len(os.Environ())+1)
	for _, entry := range os.Environ() {
		if strings.HasPrefix(entry, "PATH=") {
			continue
		}
		env = append(env, entry)
	}
	return append(env, "PATH="+pathValue)
}

// Run 通过 GeminiDock 把当前任务交给 Gemini.app 任务模式执行，并回传结果文件内容。
func Run(ctx context.Context, input task.RunInput, emit func(task.Update)) error {
	if input.Project == nil {
		return &task.Error{Code: "project_required", Message: "选择 Gemini.app 模型前，请先把当前聊天绑定到项目文件夹（且该目录已在 Gemini.app 中连接）。"}
	}
	bin, err := Binary()
	if err != nil {
		return &task.Error{Code: "gemini_unavailable", Message: err.Error()}
	}
	brief := buildBrief(input)
	if brief == "" {
		return &task.Error{Code: "invalid_params", Message: "请提供要交给 Gemini.app 执行的文字任务。"}
	}
	briefFile, err := os.CreateTemp("", "xingzhou-gemini-brief-*.md")
	if err != nil {
		return &task.Error{Code: "storage_error", Message: "无法创建 Gemini.app 临时任务书。"}
	}
	briefPath := briefFile.Name()
	defer os.Remove(briefPath)
	if _, err := briefFile.WriteString(brief); err != nil {
		briefFile.Close()
		return &task.Error{Code: "storage_error", Message: "无法写入 Gemini.app 临时任务书。"}
	}
	if err := briefFile.Close(); err != nil {
		return &task.Error{Code: "storage_error", Message: "无法写入 Gemini.app 临时任务书。"}
	}

	timeout := defaultTimeoutMin
	if raw := strings.TrimSpace(os.Getenv("XINGZHOU_GEMINI_TIMEOUT_MIN")); raw != "" {
		if parsed, convErr := strconv.Atoi(raw); convErr == nil && parsed > 0 {
			timeout = parsed
		}
	}

	emit(task.Update{ToolName: "gemini-app", ToolStatus: "running", ToolDetail: "正在把任务交给 Gemini.app"})
	emit(task.Update{Activity: &task.Activity{Phase: "waiting", Label: "Gemini.app 正在执行任务"}})

	cmd := exec.CommandContext(ctx, bin, "--dir", input.Project.Path, "--brief", briefPath, "--timeout", strconv.Itoa(timeout))
	cmd.Env = commandEnv()
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	cmd.Cancel = func() error {
		if cmd.Process != nil {
			return cmd.Process.Signal(os.Interrupt)
		}
		return nil
	}
	cmd.WaitDelay = 10 * time.Second
	if err := cmd.Start(); err != nil {
		message := "无法启动 GeminiDock：" + err.Error()
		emit(task.Update{ToolName: "gemini-app", ToolStatus: "failed", ToolDetail: message})
		return &task.Error{Code: "gemini_unavailable", Message: message}
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	started := time.Now()
	var waitErr error
	for {
		select {
		case waitErr = <-done:
		case <-ticker.C:
			emit(task.Update{Activity: &task.Activity{Phase: "waiting", Label: fmt.Sprintf("Gemini.app 正在执行任务（已等待 %d 秒）", int(time.Since(started).Seconds()))}})
			continue
		case <-ctx.Done():
			return ctx.Err()
		}
		break
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if waitErr != nil {
		code := 0
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			code = exitErr.ExitCode()
		}
		message := "GeminiDock 执行失败：" + waitErr.Error()
		if code != 0 {
			message = describeExit(code, stderr.String())
		} else if detail := tailText(stderr.String(), 3); detail != "" {
			message += "\n" + detail
		}
		emit(task.Update{ToolName: "gemini-app", ToolStatus: "failed", ToolDetail: message, ToolOutput: message})
		return &task.Error{Code: "gemini_failed", Message: message}
	}

	lines := strings.Split(strings.TrimSpace(stdout.String()), "\n")
	resultPath := ""
	if len(lines) > 0 {
		resultPath = strings.TrimSpace(lines[len(lines)-1])
	}
	data, err := os.ReadFile(resultPath)
	if err != nil {
		message := "Gemini.app 执行结束，但未找到结果文件："
		if resultPath == "" {
			message += "CLI 未返回结果路径"
		} else {
			message += resultPath
		}
		if detail := tailText(stderr.String(), 3); detail != "" {
			message += "\n" + detail
		}
		emit(task.Update{ToolName: "gemini-app", ToolStatus: "failed", ToolDetail: message, ToolOutput: message})
		return &task.Error{Code: "gemini_failed", Message: message}
	}
	result := cleanResult(string(data))
	if result == "" {
		result = "Gemini.app 已完成任务，但未在 result.md 中写入文字总结。"
	}
	emit(task.Update{ToolName: "gemini-app", ToolStatus: "completed", ToolDetail: resultPath, ToolOutput: clipRunes(result, 400)})
	emit(task.Update{Text: result})
	return nil
}
