package live

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

const (
	defaultCompactionTokens = 48000
	minCompactionTokens     = 16000
	extremeToolRunes        = 8000
	maxTrackedReadFiles     = 28
	maxTrackedCommands      = 16
	maxVerificationNudges   = 2
)

type commandRecord struct {
	Command  string
	ExitCode int
	TimedOut bool
	ErrHint  string
}

// workingMemory 持续记录单次任务中的结构化关键事实，供上下文接近上限时生成工作记忆摘要。
type workingMemory struct {
	userGoal      string
	filesRead     []string
	filesReadSet  map[string]bool
	filesModified map[string]string
	commands      []commandRecord
}

func newWorkingMemory(turns []task.Turn) *workingMemory {
	goal := ""
	for i := len(turns) - 1; i >= 0; i-- {
		if turns[i].Role == "user" && strings.TrimSpace(turns[i].Text) != "" {
			goal = clipRunes(strings.TrimSpace(turns[i].Text), 400)
			break
		}
	}
	return &workingMemory{
		userGoal:      goal,
		filesReadSet:  make(map[string]bool),
		filesModified: make(map[string]string),
	}
}

func (m *workingMemory) recordRead(path string) {
	p := strings.TrimSpace(path)
	if p == "" || m.filesReadSet[p] || len(m.filesRead) >= maxTrackedReadFiles {
		return
	}
	m.filesReadSet[p] = true
	m.filesRead = append(m.filesRead, p)
}

func (m *workingMemory) recordModify(path, summary string) {
	p := strings.TrimSpace(path)
	if p == "" {
		return
	}
	if summary == "" {
		summary = "modified"
	}
	m.filesModified[p] = summary
}

func (m *workingMemory) recordCommand(res *workspace.CommandResult) {
	if res == nil {
		return
	}
	hint := ""
	if res.ExitCode != 0 || res.TimedOut {
		raw := strings.TrimSpace(res.Stderr)
		if raw == "" {
			raw = strings.TrimSpace(res.Stdout)
		}
		hint = clipRunes(strings.ReplaceAll(raw, "\n", " "), 180)
	}
	rec := commandRecord{
		Command:  clipRunes(strings.TrimSpace(res.Command), 120),
		ExitCode: res.ExitCode,
		TimedOut: res.TimedOut,
		ErrHint:  hint,
	}
	if len(m.commands) >= maxTrackedCommands {
		m.commands = append(m.commands[:0], m.commands[1:]...)
	}
	m.commands = append(m.commands, rec)
}

func (m *workingMemory) summaryText() string {
	var b strings.Builder
	b.WriteString("[任务工作记忆摘要：以下为早期已压缩轮次的结构化状态，请基于这些事实继续推进当前任务]\n")
	if m.userGoal != "" {
		fmt.Fprintf(&b, "- 用户目标：%s\n", m.userGoal)
	}
	if len(m.filesModified) > 0 {
		paths := make([]string, 0, len(m.filesModified))
		for p := range m.filesModified {
			paths = append(paths, p)
		}
		sort.Strings(paths)
		items := make([]string, 0, len(paths))
		for _, p := range paths {
			items = append(items, fmt.Sprintf("%s(%s)", p, m.filesModified[p]))
		}
		fmt.Fprintf(&b, "- 已改动文件：%s\n", strings.Join(items, ", "))
	}
	if len(m.filesRead) > 0 {
		fmt.Fprintf(&b, "- 已查阅文件：%s\n", strings.Join(m.filesRead, ", "))
	}
	if len(m.commands) > 0 {
		b.WriteString("- 已执行命令：\n")
		for _, c := range m.commands {
			if c.TimedOut {
				fmt.Fprintf(&b, "  - `%s` -> 超时\n", c.Command)
			} else if c.ExitCode != 0 {
				if c.ErrHint != "" {
					fmt.Fprintf(&b, "  - `%s` -> 失败(退出码 %d): %s\n", c.Command, c.ExitCode, c.ErrHint)
				} else {
					fmt.Fprintf(&b, "  - `%s` -> 失败(退出码 %d)\n", c.Command, c.ExitCode)
				}
			} else {
				fmt.Fprintf(&b, "  - `%s` -> 成功(0)\n", c.Command)
			}
		}
	}
	return strings.TrimSpace(b.String())
}

// compactConversation 按模型上下文窗口比例触发结构化压缩：
// 1. 远离上限时保留大部分工具输出，仅对超长早期输出做温和截断；
// 2. 接近上限（约 72%）时将中间历史轮次折叠为一条结构化工作记忆摘要，保留 system、首轮上下文与最近完整轮次，且保证不拆断 assistant(tool_calls) 与 tool 消息配对。
func compactConversation(messages []model.Message, tools []model.Tool, contextWindow int, mem *workingMemory) []model.Message {
	if len(messages) <= 4 {
		return messages
	}
	threshold := defaultCompactionTokens
	if contextWindow > 0 {
		threshold = max(minCompactionTokens, int(float64(contextWindow)*0.72))
	}
	est := estimatePrompt(messages, tools)
	if est < threshold {
		// 未触达上限时，只精简超出 8000 字符的极早大体积工具输出，尽量保持推理完整性。
		trimOversizedToolMessages(messages, keepRecentToolMessages, extremeToolRunes)
		return messages
	}

	// 先精简历史大工具结果，若仍接近上限再做整段结构化折叠。
	trimOversizedToolMessages(messages, keepRecentToolMessages, staleToolMaxRunes)
	if estimatePrompt(messages, tools) < threshold {
		return messages
	}

	// 保留 messages[0]（system）和紧随其后的首条 user 目标消息。
	headEnd := 1
	if headEnd < len(messages) && messages[headEnd].Role == "user" {
		headEnd = 2
	}
	// 至少保留尾部最近 6 条消息，并向前对齐到非 tool 边界，防止破坏 tool_calls -> tool 合法序列。
	tailStart := max(headEnd, len(messages)-6)
	for tailStart > headEnd && messages[tailStart].Role == "tool" {
		tailStart--
	}
	if tailStart <= headEnd+1 || mem == nil {
		return messages
	}

	compacted := make([]model.Message, 0, headEnd+1+(len(messages)-tailStart))
	compacted = append(compacted, messages[:headEnd]...)
	compacted = append(compacted, model.Message{
		Role:    "user",
		Content: mem.summaryText(),
	})
	compacted = append(compacted, messages[tailStart:]...)
	return compacted
}

func trimOversizedToolMessages(messages []model.Message, keepRecent, maxRunes int) {
	toolIndices := make([]int, 0, len(messages))
	for i, msg := range messages {
		if msg.Role == "tool" {
			toolIndices = append(toolIndices, i)
		}
	}
	if len(toolIndices) <= keepRecent {
		return
	}
	cutoff := len(toolIndices) - keepRecent
	for _, idx := range toolIndices[:cutoff] {
		text, ok := messages[idx].Content.(string)
		if !ok {
			continue
		}
		runes := []rune(text)
		if len(runes) <= maxRunes {
			continue
		}
		head := string(runes[:1200])
		tail := string(runes[len(runes)-600:])
		messages[idx].Content = fmt.Sprintf(
			"%s\n…[已精简 %d 字符的早期工具输出以节省上下文，如需完整内容可重新读取]…\n%s",
			head, len(runes)-1800, tail,
		)
	}
}

// verificationGate 在引擎层维护代码修改与命令验证状态，防止改坏代码或测试失败时直接宣称完成。
type verificationGate struct {
	modifiedCode     []string
	modifiedSet      map[string]bool
	ranPassAfterEdit bool
	lastFailed       *workspace.CommandResult
	nudges           int
	optOutTest       bool
}

func newVerificationGate(turns []task.Turn) *verificationGate {
	optOut := false
	for i := len(turns) - 1; i >= 0; i-- {
		if turns[i].Role == "user" {
			lower := strings.ToLower(turns[i].Text)
			for _, kw := range []string{"不需要任何测试", "不需要测试", "不要测试", "不用测试", "跳过测试", "skip test", "no test"} {
				if strings.Contains(lower, kw) {
					optOut = true
					break
				}
			}
			break
		}
	}
	return &verificationGate{
		modifiedSet: make(map[string]bool),
		optOutTest:  optOut,
	}
}

func (g *verificationGate) recordFile(path string) {
	if !isCodeFilePath(path) {
		return
	}
	if !g.modifiedSet[path] {
		g.modifiedSet[path] = true
		g.modifiedCode = append(g.modifiedCode, path)
	}
	g.ranPassAfterEdit = false
}

func (g *verificationGate) recordCommand(res *workspace.CommandResult) {
	if res == nil {
		return
	}
	if res.ExitCode != 0 || res.TimedOut || res.Cancelled {
		copied := *res
		g.lastFailed = &copied
		return
	}
	g.lastFailed = nil
	g.ranPassAfterEdit = true
}

func (g *verificationGate) check(project *task.Project, planOnly bool) (string, bool) {
	if planOnly || g.nudges >= maxVerificationNudges {
		return "", false
	}
	if g.lastFailed != nil {
		g.nudges++
		errSnippet := strings.TrimSpace(g.lastFailed.Stderr)
		if errSnippet == "" {
			errSnippet = strings.TrimSpace(g.lastFailed.Stdout)
		}
		errSnippet = clipRunes(errSnippet, 400)
		msg := fmt.Sprintf(
			"[引擎验收提醒] 上一次命令 `%s` 执行失败（退出码 %d），且尚未看到修复后的成功验证。请继续定位根因并修复后重新验证；若受环境限制确实无法通过，请直接明确说明失败原因与未验证项。",
			clipRunes(g.lastFailed.Command, 120), g.lastFailed.ExitCode,
		)
		if errSnippet != "" {
			msg += "\n失败输出摘录：\n" + errSnippet
		}
		return msg, true
	}
	if len(g.modifiedCode) > 0 && !g.ranPassAfterEdit && !g.optOutTest && g.nudges == 0 && projectHasVerifier(project) {
		g.nudges++
		files := strings.Join(g.modifiedCode[:min(len(g.modifiedCode), 8)], ", ")
		return fmt.Sprintf(
			"[引擎验收提醒] 你修改了代码文件（%s），但修改后尚未运行构建、类型检查或单测验证。请主动运行相关验证命令并用 `git_diff` 复核改动，确认通过后再总结回复；若无法验证请明确说明原因。",
			files,
		), true
	}
	return "", false
}

func isCodeFilePath(path string) bool {
	switch strings.ToLower(filepath.Ext(strings.TrimSpace(path))) {
	case ".go", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs",
		".java", ".kt", ".swift", ".c", ".cc", ".cpp", ".h", ".hpp", ".css", ".scss", ".vue", ".svelte":
		return true
	default:
		return false
	}
}

func projectHasVerifier(project *task.Project) bool {
	if project == nil || project.Path == "" {
		return false
	}
	markers := []string{"go.mod", "package.json", "Makefile", "Cargo.toml", "pyproject.toml"}
	for _, name := range markers {
		if _, err := os.Stat(filepath.Join(project.Path, name)); err == nil {
			return true
		}
	}
	return false
}

func clipRunes(s string, maxChars int) string {
	r := []rune(s)
	if len(r) <= maxChars {
		return s
	}
	return string(r[:maxChars]) + "…"
}
