// memory.go 维护单次任务的工作记忆，并在上下文逼近窗口上限时裁剪早期工具输出与压缩对话。
package live

import (
	"fmt"
	"sort"
	"strings"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

const (
	defaultCompactionTokens = 48000
	// 即使模型上下文窗口很大，也最多撑到 64000 估算 token 就压缩，避免每轮重复发送超长历史烧 token。
	maxCompactionTokens = 64000
	compactionRatio     = 60
	extremeToolRunes    = 8000
	maxTrackedReadFiles = 28
	maxTrackedCommands  = 16
)

type commandRecord struct {
	Command  string
	ExitCode int
	TimedOut bool
	ErrHint  string
}

// workingMemory 持续记录单次任务中的结构化关键事实，供上下文接近上限时生成工作记忆摘要。
type workingMemory struct {
	filesRead     []string
	filesReadSet  map[string]bool
	filesModified map[string]string
	commands      []commandRecord
	decisions     []string
	diagnostics   map[string]string
}

// newWorkingMemory 创建一个空的工作记忆实例。
func newWorkingMemory() *workingMemory {
	return &workingMemory{
		filesReadSet:  make(map[string]bool),
		filesModified: make(map[string]string),
		diagnostics:   make(map[string]string),
	}
}

// recordRead 去重记录本轮任务已查阅的文件路径（上限 28 个）。
func (m *workingMemory) recordRead(path string) {
	p := strings.TrimSpace(path)
	if p == "" || m.filesReadSet[p] || len(m.filesRead) >= maxTrackedReadFiles {
		return
	}
	m.filesReadSet[p] = true
	m.filesRead = append(m.filesRead, p)
}

// recordModify 记录被修改文件的路径及最新变更摘要。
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

// 保留用户已确定的选择和仍未解决的文件诊断。
func (m *workingMemory) recordDecision(question, answer string) {
	decision := clipRunes(question, 140) + " → " + clipRunes(answer, 140)
	if len(m.decisions) >= 8 {
		m.decisions = m.decisions[1:]
	}
	m.decisions = append(m.decisions, decision)
}

// recordDiagnostics 记录文件最近一次编译器诊断报错，若无错或文件已删除则清除旧记录。
func (m *workingMemory) recordDiagnostics(path string, result map[string]any) {
	if detail, _ := result["diagnostics"].(string); detail != "" {
		delete(m.diagnostics, path)
		if detail != noFileDiagnostics {
			m.diagnostics[path] = clipRunes(detail, 280)
		}
	} else if result["action"] == "deleted" {
		delete(m.diagnostics, path)
	}
}

// recordCommand 滚动保留最近执行的命令、退出码与失败提示，供上下文压缩后恢复进度认知。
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
		Command:  clipRunes(strings.TrimSpace(res.DisplayCommand()), 120),
		ExitCode: res.ExitCode,
		TimedOut: res.TimedOut,
		ErrHint:  hint,
	}
	if len(m.commands) >= maxTrackedCommands {
		m.commands = append(m.commands[:0], m.commands[1:]...)
	}
	m.commands = append(m.commands, rec)
}

// summaryText 将工作记忆渲染为简洁的中文要点摘要，替代被压缩的早期工具对话历史。
func (m *workingMemory) summaryText() string {
	var b strings.Builder
	b.WriteString("此前工具执行记录（早期工具消息已压缩）\n")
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
	if len(m.decisions) > 0 {
		fmt.Fprintf(&b, "- 用户已确认：%s\n", strings.Join(m.decisions, "；"))
	}
	if len(m.diagnostics) > 0 {
		files := make([]string, 0, len(m.diagnostics))
		for file := range m.diagnostics {
			files = append(files, file)
		}
		sort.Strings(files)
		b.WriteString("- 最近一次文件诊断仍有报错：\n")
		for _, file := range files[:min(len(files), 8)] {
			fmt.Fprintf(&b, "  - %s：%s\n", file, m.diagnostics[file])
		}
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

// compactionThreshold 计算触发上下文压缩的估算 token 阈值：已知窗口取 60%，并封顶 64000。
func compactionThreshold(contextWindow int) int {
	if contextWindow <= 0 {
		return defaultCompactionTokens
	}
	return min(contextWindow*compactionRatio/100, maxCompactionTokens)
}

// 压缩时保留当前用户消息原文和最近完整的工具批次。
func compactConversation(messages []model.Message, tools []model.Tool, contextWindow, turnStart int, mem *workingMemory) ([]model.Message, int) {
	if len(messages) <= 4 {
		return messages, turnStart
	}
	threshold := compactionThreshold(contextWindow)
	if estimatePrompt(messages, tools) < threshold {
		trimOversizedToolMessages(messages, keepRecentToolMessages, extremeToolRunes)
		return messages, turnStart
	}
	trimOversizedToolMessages(messages, keepRecentToolMessages, staleToolMaxRunes)
	if estimatePrompt(messages, tools) < threshold {
		return messages, turnStart
	}

	tailStart := max(1, len(messages)-6)
	// 工具图片跟在整个批次末尾，一并向前对齐到发起调用的助手消息。
	for tailStart > 1 && (messages[tailStart].Role == "tool" ||
		(tailStart > turnStart && messages[tailStart].Role == "user")) {
		tailStart--
	}
	if tailStart == 1 {
		return messages, turnStart
	}

	compacted := make([]model.Message, 0, 3+len(messages)-tailStart)
	compacted = append(compacted, messages[0])
	if tailStart <= turnStart {
		compacted = append(compacted, messages[tailStart:]...)
		return compacted, 1 + turnStart - tailStart
	}
	if turnStart == 1 && tailStart == turnStart+1 {
		return messages, turnStart
	}
	compacted = append(compacted, messages[turnStart])
	for _, msg := range messages[turnStart+1 : tailStart] {
		if _, ok := msg.Content.(string); ok && msg.Role == "user" {
			compacted = append(compacted, msg)
		}
	}
	if tailStart > turnStart+1 {
		compacted = append(compacted, model.Message{Role: "assistant", Content: mem.summaryText()})
	}
	compacted = append(compacted, messages[tailStart:]...)
	return compacted, 1
}

// trimOversizedToolMessages 将除最近 keepRecent 条之外的超长工具输出精简为首尾摘录。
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
		// 保留首尾摘录：始终压到 1800 字以内，且不超过触发阈值本身（1600 字档不会越裁越长）。
		keep := min(1800, maxRunes)
		headLen := keep * 2 / 3
		tailLen := keep - headLen
		marker := fmt.Sprintf("\n…[已精简 %d 字符的早期工具输出以节省上下文，如需完整内容可重新读取]…\n", len(runes)-keep)
		trimmed := string(runes[:headLen]) + marker + string(runes[len(runes)-tailLen:])
		if len([]rune(trimmed)) >= len(runes) {
			continue
		}
		messages[idx].Content = trimmed
	}
}

// clipRunes 按 Unicode 字符数安全截断字符串并在超长时附加省略号。
func clipRunes(s string, maxChars int) string {
	r := []rune(s)
	if len(r) <= maxChars {
		return s
	}
	return string(r[:maxChars]) + "…"
}
