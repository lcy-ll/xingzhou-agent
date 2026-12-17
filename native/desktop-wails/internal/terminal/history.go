// 终端命令历史与补全引擎：持久化本地命令记录、合并 zsh 历史，并提供路径与模糊评分补全建议。
package terminal

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxHistoryEntries  = 5000
	maxZshHistoryItems = 2000
	maxSuggestions     = 8
)

// HistoryEntry 是一条命令历史记录。
type HistoryEntry struct {
	Command  string    `json:"command"`
	Cwd      string    `json:"cwd,omitempty"`
	At       time.Time `json:"at"`
	ExitCode *int      `json:"exitCode,omitempty"`
}

var builtinCommands = []string{
	"ls", "cd", "pwd", "cat", "grep", "find", "git", "npm", "pnpm", "yarn", "node", "python3",
	"go", "make", "docker", "brew", "open", "curl", "chmod", "mkdir", "rm", "cp", "mv", "echo",
	"which", "ps", "kill", "ssh", "scp", "tail", "head", "less", "sed", "awk", "env", "export",
}

// History 保存终端命令历史，并提供基于前缀/子串/模糊匹配与路径补全的建议。
type History struct {
	mu       sync.Mutex
	path     string
	entries  []HistoryEntry
	zshPath  string
	zshMtime time.Time
	zshCache []HistoryEntry
}

// NewHistory 从磁盘加载历史文件。
func NewHistory(path string) *History {
	h := &History{path: path}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		h.zshPath = filepath.Join(home, ".zsh_history")
	}
	h.load()
	return h
}

// load 从本地 JSONL 历史文件加载历史命令并按上限截断。
func (h *History) load() {
	file, err := os.Open(h.path)
	if err != nil {
		return
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)
	for scanner.Scan() {
		var entry HistoryEntry
		if json.Unmarshal(scanner.Bytes(), &entry) != nil {
			continue
		}
		if strings.TrimSpace(entry.Command) == "" {
			continue
		}
		h.entries = append(h.entries, entry)
	}
	if len(h.entries) > maxHistoryEntries {
		h.entries = h.entries[len(h.entries)-maxHistoryEntries:]
	}
}

// Record 追加一条命令历史并落盘。
func (h *History) Record(entry HistoryEntry) error {
	entry.Command = strings.TrimSpace(entry.Command)
	if entry.Command == "" {
		return nil
	}
	if entry.At.IsZero() {
		entry.At = time.Now()
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.entries = append(h.entries, entry)
	rewrite := false
	if len(h.entries) > maxHistoryEntries {
		h.entries = h.entries[len(h.entries)-maxHistoryEntries:]
		rewrite = true
	}
	if err := os.MkdirAll(filepath.Dir(h.path), 0700); err != nil {
		return err
	}
	if rewrite {
		return h.rewriteLocked()
	}
	raw, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(h.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		return err
	}
	defer file.Close()
	if _, err := file.Write(append(raw, '\n')); err != nil {
		return err
	}
	return nil
}

// rewriteLocked 在锁内将内存中的历史条目全量覆写回磁盘文件。
func (h *History) rewriteLocked() error {
	file, err := os.OpenFile(h.path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return err
	}
	defer file.Close()
	writer := bufio.NewWriter(file)
	for _, entry := range h.entries {
		raw, err := json.Marshal(entry)
		if err != nil {
			continue
		}
		if _, err := writer.Write(append(raw, '\n')); err != nil {
			return err
		}
	}
	return writer.Flush()
}

// Recent 返回最近的去重历史（倒序）。
func (h *History) Recent(limit int) []HistoryEntry {
	return h.Suggest("", "", limit)
}

// Suggest 返回自动补全建议：优先路径补全，其次历史命令匹配，最后是常用命令前缀。
func (h *History) Suggest(query, cwd string, limit int) []HistoryEntry {
	if limit <= 0 {
		limit = maxSuggestions
	}
	limit = min(limit, 20)
	h.mu.Lock()
	historyEntries := append([]HistoryEntry(nil), h.entries...)
	zshEntries := h.loadZshLocked()
	h.mu.Unlock()

	candidates := make([]HistoryEntry, 0, len(historyEntries)+len(zshEntries))
	candidates = append(candidates, zshEntries...)
	candidates = append(candidates, historyEntries...)

	trimmed := strings.TrimSpace(query)
	lowerQuery := strings.ToLower(trimmed)

	// 去重：保留最近一次出现，并统计次数。
	type candidate struct {
		entry HistoryEntry
		count int
	}
	byCommand := map[string]*candidate{}
	order := make([]string, 0)
	for i := len(candidates) - 1; i >= 0; i-- {
		entry := candidates[i]
		cmd := strings.TrimSpace(entry.Command)
		if cmd == "" {
			continue
		}
		if existing, ok := byCommand[cmd]; ok {
			existing.count++
			continue
		}
		byCommand[cmd] = &candidate{entry: entry, count: 1}
		order = append(order, cmd)
	}

	type scored struct {
		entry HistoryEntry
		score int
	}
	results := make([]scored, 0, len(order))
	for _, cmd := range order {
		item := byCommand[cmd]
		if trimmed != "" && cmd == trimmed {
			continue
		}
		score := scoreCommand(cmd, lowerQuery, item.entry, cwd, item.count)
		if trimmed == "" && score <= 0 {
			score = 1
		}
		if score <= 0 {
			continue
		}
		results = append(results, scored{entry: item.entry, score: score})
	}
	sort.SliceStable(results, func(i, j int) bool {
		if results[i].score != results[j].score {
			return results[i].score > results[j].score
		}
		return results[i].entry.At.After(results[j].entry.At)
	})

	out := make([]HistoryEntry, 0, limit)
	seen := map[string]bool{}
	appendUnique := func(command string) {
		command = strings.TrimSpace(command)
		if command == "" || seen[command] || len(out) >= limit {
			return
		}
		seen[command] = true
		out = append(out, HistoryEntry{Command: command})
	}
	for _, item := range pathCompletions(query, cwd) {
		appendUnique(item)
	}
	for _, item := range results {
		if len(out) >= limit {
			break
		}
		appendUnique(item.entry.Command)
	}
	if trimmed != "" && !strings.Contains(trimmed, " ") && len(out) < limit {
		for _, builtin := range builtinCommands {
			if strings.HasPrefix(builtin, lowerQuery) {
				appendUnique(builtin)
			}
		}
	}
	return out
}

// scoreCommand 结合前缀/分词/子串/子序列匹配、同目录加权、频次与时效计算候选命令得分。
func scoreCommand(command, lowerQuery string, entry HistoryEntry, cwd string, count int) int {
	lowerCmd := strings.ToLower(command)
	score := 0
	if lowerQuery == "" {
		score = 100
	} else {
		switch {
		case strings.HasPrefix(lowerCmd, lowerQuery):
			score = 1000 - min(len(lowerCmd)-len(lowerQuery), 200)
		case hasTokenPrefix(lowerCmd, lowerQuery):
			score = 700 - min(len(lowerCmd)-len(lowerQuery), 200)
		case strings.Contains(lowerCmd, lowerQuery):
			idx := strings.Index(lowerCmd, lowerQuery)
			score = 600 - min(idx*3, 300)
		default:
			if gaps, ok := subsequenceGap(lowerCmd, lowerQuery); ok {
				score = 350 - min(gaps*3, 250)
			}
		}
		if score <= 0 {
			return 0
		}
	}
	if cwd != "" && entry.Cwd == cwd {
		score += 80
	}
	score += min(count, 10) * 5
	if !entry.At.IsZero() {
		ageDays := int(time.Since(entry.At).Hours() / 24)
		if ageDays < 30 {
			score += max(0, 40-ageDays)
		}
	}
	return score
}

// hasTokenPrefix 判断命令中是否包含以查询串开头的独立词段。
func hasTokenPrefix(lowerCmd, lowerQuery string) bool {
	fields := strings.Fields(lowerCmd)
	for _, field := range fields {
		if strings.HasPrefix(field, lowerQuery) {
			return true
		}
	}
	return false
}

// subsequenceGap 检查查询串是否为目标文本的子序列，并返回匹配字符间的总间隔数。
func subsequenceGap(text, query string) (int, bool) {
	if query == "" {
		return 0, true
	}
	qi := 0
	first := -1
	last := -1
	for i := 0; i < len(text) && qi < len(query); i++ {
		if text[i] == query[qi] {
			if first < 0 {
				first = i
			}
			last = i
			qi++
		}
	}
	if qi < len(query) {
		return 0, false
	}
	return last - first - (len(query) - 1), true
}

// pathCompletions 针对最后一个以路径形式出现的 token 做目录/文件补全。
func pathCompletions(query, cwd string) []string {
	trimmedRight := strings.TrimRight(query, "")
	if trimmedRight == "" || strings.HasSuffix(trimmedRight, " ") {
		return nil
	}
	spaceIdx := strings.LastIndex(trimmedRight, " ")
	prefix := ""
	token := trimmedRight
	if spaceIdx >= 0 {
		prefix = trimmedRight[:spaceIdx+1]
		token = trimmedRight[spaceIdx+1:]
	}
	// 单个词（没有空格、没有路径分隔符）时不做路径补全，避免干扰命令名补全。
	if spaceIdx < 0 && !strings.Contains(token, "/") && !strings.HasPrefix(token, "~") {
		return nil
	}
	dirToken := token
	basePrefix := ""
	if !strings.HasSuffix(token, "/") {
		if idx := strings.LastIndex(token, "/"); idx >= 0 {
			dirToken = token[:idx+1]
			basePrefix = token[idx+1:]
		} else if strings.HasPrefix(token, "~") {
			dirToken = "~/"
			basePrefix = token[1:]
		} else {
			dirToken = ""
			basePrefix = token
		}
	}
	expanded := dirToken
	if strings.HasPrefix(expanded, "~") {
		if home, err := os.UserHomeDir(); err == nil {
			expanded = filepath.Join(home, strings.TrimPrefix(expanded, "~"))
		}
	}
	if !filepath.IsAbs(expanded) {
		base := cwd
		if base == "" {
			base, _ = os.UserHomeDir()
		}
		expanded = filepath.Join(base, expanded)
	}
	entries, err := os.ReadDir(expanded)
	if err != nil {
		return nil
	}
	lowerBase := strings.ToLower(basePrefix)
	out := make([]string, 0, 6)
	for i, entry := range entries {
		if i >= 200 || len(out) >= 6 {
			break
		}
		name := entry.Name()
		if strings.HasPrefix(name, ".") && !strings.HasPrefix(basePrefix, ".") {
			continue
		}
		if lowerBase != "" && !strings.HasPrefix(strings.ToLower(name), lowerBase) {
			continue
		}
		completion := prefix + dirToken + name
		if entry.IsDir() {
			completion += "/"
		}
		out = append(out, completion)
	}
	return out
}

// loadZshLocked 按修改时间缓存解析用户 ~/.zsh_history 中的历史命令。
func (h *History) loadZshLocked() []HistoryEntry {
	if h.zshPath == "" {
		return nil
	}
	info, err := os.Stat(h.zshPath)
	if err != nil {
		return nil
	}
	if info.ModTime().Equal(h.zshMtime) {
		return h.zshCache
	}
	file, err := os.Open(h.zshPath)
	if err != nil {
		return nil
	}
	defer file.Close()
	entries := make([]HistoryEntry, 0, 256)
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)
	pending := ""
	for scanner.Scan() {
		line := scanner.Text()
		if pending != "" {
			line = pending + "\n" + line
			pending = ""
		}
		if strings.HasSuffix(line, "\\") {
			pending = strings.TrimSuffix(line, "\\")
			continue
		}
		command := line
		at := time.Time{}
		if strings.HasPrefix(line, ": ") {
			if idx := strings.Index(line, ";"); idx > 2 {
				meta := line[2:idx]
				if parts := strings.SplitN(meta, ":", 2); len(parts) > 0 {
					if ts, err := strconv.ParseInt(strings.TrimSpace(parts[0]), 10, 64); err == nil {
						at = time.Unix(ts, 0)
					}
				}
				command = line[idx+1:]
			}
		}
		command = strings.TrimSpace(command)
		if command == "" || strings.HasPrefix(command, "#") {
			continue
		}
		entries = append(entries, HistoryEntry{Command: command, At: at})
	}
	if len(entries) > maxZshHistoryItems {
		entries = entries[len(entries)-maxZshHistoryItems:]
	}
	h.zshCache = entries
	h.zshMtime = info.ModTime()
	return entries
}
