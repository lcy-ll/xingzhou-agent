// long_memory.go 实现跨会话长期记忆：用户偏好、纠正与项目事实存入本地 SQLite，
// 开工时注入系统提示词，并通过 remember / recall_memory / forget_memory 工具维护。
package live

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

const (
	longMemoryKind     = "long_memory"
	maxLongMemories    = 300
	maxMemoryTextRunes = 500
	injectMemoryLimit  = 12
	injectMemoryRunes  = 1600
)

// longMemory 是一条长期记忆。Scope 为空表示全局，否则为项目绝对路径。
type longMemory struct {
	ID        string    `json:"id"`
	Scope     string    `json:"scope,omitempty"`
	Kind      string    `json:"kind"` // preference | correction | fact
	Text      string    `json:"text"`
	CreatedAt time.Time `json:"createdAt"`
}

var memoryKindLabel = map[string]string{
	"preference": "偏好",
	"correction": "纠正",
	"fact":       "事实",
}

// looksLikeSecret 粗筛密钥类文本，长期记忆绝不存凭据。
func looksLikeSecret(text string) bool {
	lower := strings.ToLower(text)
	for _, marker := range []string{"sk-", "api_key", "apikey", "password=", "passwd=", "token=", "secret=", "-----begin", "私钥是", "密码是"} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

// saveLongMemory 校验并保存一条记忆；同范围同文本视为更新，不重复堆积。
func (r *Runner) saveLongMemory(scope, kind, text string) (longMemory, error) {
	text = strings.TrimSpace(text)
	if text == "" || utf8.RuneCountInString(text) > maxMemoryTextRunes {
		return longMemory{}, errors.New("记忆文本须为 1 至 500 字")
	}
	if _, ok := memoryKindLabel[kind]; !ok {
		kind = "fact"
	}
	if looksLikeSecret(text) {
		return longMemory{}, errors.New("这条像是密钥或密码，长期记忆不存凭据，已拒绝")
	}
	sum := sha256.Sum256([]byte(scope + "\x00" + text))
	mem := longMemory{
		ID:        hex.EncodeToString(sum[:8]),
		Scope:     scope,
		Kind:      kind,
		Text:      text,
		CreatedAt: time.Now().UTC(),
	}
	all, err := r.listAllLongMemories()
	if err != nil {
		return longMemory{}, err
	}
	isNew := true
	for _, old := range all {
		if old.ID == mem.ID {
			isNew = false
			break
		}
	}
	if isNew && len(all) >= maxLongMemories {
		return longMemory{}, errors.New("长期记忆已达上限，请先用 forget_memory 清理过期条目")
	}
	data, err := json.Marshal(mem)
	if err != nil {
		return longMemory{}, err
	}
	if err := r.db.Save(storage.Entry{Kind: longMemoryKind, Key: mem.ID, Value: data}); err != nil {
		return longMemory{}, err
	}
	return mem, nil
}

// listAllLongMemories 读取全部记忆（含所有项目范围），最新在前，仅用于去重与总量上限统计。
func (r *Runner) listAllLongMemories() ([]longMemory, error) {
	entries, err := r.db.Load(longMemoryKind)
	if err != nil {
		return nil, err
	}
	var out []longMemory
	for _, entry := range entries {
		var mem longMemory
		if json.Unmarshal(entry.Value, &mem) != nil || mem.Text == "" {
			continue
		}
		out = append(out, mem)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

// listLongMemories 读取当前范围可见的记忆：全局条目加该项目条目；scope 为空时只返回全局条目。
func (r *Runner) listLongMemories(scope string) ([]longMemory, error) {
	all, err := r.listAllLongMemories()
	if err != nil {
		return nil, err
	}
	out := make([]longMemory, 0, len(all))
	for _, mem := range all {
		if mem.Scope != "" && mem.Scope != scope {
			continue
		}
		out = append(out, mem)
	}
	return out, nil
}

// searchLongMemories 按关键词子串检索记忆，空查询返回最近条目。
func (r *Runner) searchLongMemories(scope, query string) ([]longMemory, error) {
	all, err := r.listLongMemories(scope)
	if err != nil {
		return nil, err
	}
	query = strings.TrimSpace(strings.ToLower(query))
	if query == "" {
		if len(all) > injectMemoryLimit {
			all = all[:injectMemoryLimit]
		}
		return all, nil
	}
	var out []longMemory
	for _, mem := range all {
		if strings.Contains(strings.ToLower(mem.Text), query) {
			out = append(out, mem)
		}
	}
	return out, nil
}

// forgetLongMemory 按 ID 删除一条记忆。
func (r *Runner) forgetLongMemory(id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return errors.New("缺少要删除的记忆 ID")
	}
	return r.db.Delete(storage.Key{Kind: longMemoryKind, Key: id})
}

// memoryPromptText 把当前范围的记忆渲染为注入文本：偏好与纠正优先，总量有界。
func (r *Runner) memoryPromptText(scope string) string {
	all, err := r.listLongMemories(scope)
	if err != nil || len(all) == 0 {
		return ""
	}
	return renderMemoryPrompt(all)
}

// memoryPromptTextFor 只注入与本次用户请求有词面关联的长期记忆；没有有效关键词时返回空，交给 recall_memory 按需查询。
func (r *Runner) memoryPromptTextFor(scope, query string) string {
	tokens := memoryQueryTokens(query)
	if len(tokens) == 0 {
		return ""
	}
	all, err := r.listLongMemories(scope)
	if err != nil || len(all) == 0 {
		return ""
	}
	var matched []longMemory
	for _, mem := range all {
		lower := strings.ToLower(mem.Text)
		for _, tok := range tokens {
			if strings.Contains(lower, tok) {
				matched = append(matched, mem)
				break
			}
		}
	}
	if len(matched) == 0 {
		return ""
	}
	return renderMemoryPrompt(matched)
}

// memoryQueryTokens 提取查询里的英文/数字词与中文二元组作为轻量匹配词元；单字和纯标点不参与匹配。
func memoryQueryTokens(query string) []string {
	query = strings.ToLower(strings.TrimSpace(query))
	if query == "" {
		return nil
	}
	var tokens []string
	seen := map[string]bool{}
	add := func(tok string) {
		if tok != "" && !seen[tok] {
			seen[tok] = true
			tokens = append(tokens, tok)
		}
	}
	var word strings.Builder
	var han []rune
	flushWord := func() {
		if word.Len() >= 2 {
			add(word.String())
		}
		word.Reset()
	}
	flushHan := func() {
		for i := 0; i+1 < len(han); i++ {
			add(string(han[i : i+2]))
		}
		han = han[:0]
	}
	for _, r := range query {
		switch {
		case unicode.Is(unicode.Han, r):
			flushWord()
			han = append(han, r)
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			flushHan()
			word.WriteRune(r)
		default:
			flushWord()
			flushHan()
		}
	}
	flushWord()
	flushHan()
	return tokens
}

func renderMemoryPrompt(all []longMemory) string {
	if len(all) == 0 {
		return ""
	}
	ordered := append([]longMemory(nil), all...)
	order := map[string]int{"preference": 0, "correction": 1, "fact": 2}
	sort.SliceStable(ordered, func(i, j int) bool { return order[ordered[i].Kind] < order[ordered[j].Kind] })
	var b strings.Builder
	runes := 0
	count := 0
	for _, mem := range ordered {
		if count >= injectMemoryLimit {
			break
		}
		line := fmt.Sprintf("- [%s] %s\n", memoryKindLabel[mem.Kind], mem.Text)
		if runes+utf8.RuneCountInString(line) > injectMemoryRunes {
			break
		}
		b.WriteString(line)
		runes += utf8.RuneCountInString(line)
		count++
	}
	return strings.TrimSpace(b.String())
}

// memoryScope 决定记忆范围：scope=project 时绑当前项目路径，否则全局。
func memoryScope(input task.RunInput, scope string) string {
	if scope == "project" && input.Project != nil {
		return input.Project.Path
	}
	return ""
}

// rememberTool 构造 remember 工具声明。
func rememberTool() model.Tool {
	return model.Tool{Type: "function", Function: model.ToolDefinition{
		Name:        "remember",
		Description: "把用户偏好、纠正或项目事实存入长期记忆；不要存密钥或密码。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"text":  map[string]string{"type": "string", "description": "一句话记忆"},
				"kind":  map[string]any{"type": "string", "enum": []string{"preference", "correction", "fact"}, "description": "preference=用户偏好，correction=用户纠正过你的错误做法，fact=项目/用户事实"},
				"scope": map[string]any{"type": "string", "enum": []string{"global", "project"}, "description": "global 或 project，默认 global"},
			},
			"required":             []string{"text", "kind"},
			"additionalProperties": false,
		},
	}}
}

// recallMemoryTool 构造 recall_memory 工具声明。
func recallMemoryTool() model.Tool {
	return model.Tool{Type: "function", Function: model.ToolDefinition{
		Name:        "recall_memory",
		Description: "检索长期记忆；query 留空返回最近条目。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"query": map[string]string{"type": "string", "description": "关键词，可留空"},
			},
			"required":             []string{},
			"additionalProperties": false,
		},
	}}
}

// forgetMemoryTool 构造 forget_memory 工具声明。
func forgetMemoryTool() model.Tool {
	return model.Tool{Type: "function", Function: model.ToolDefinition{
		Name:        "forget_memory",
		Description: "按 ID 删除一条长期记忆。",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"id": map[string]string{"type": "string", "description": "记忆 ID"},
			},
			"required":             []string{"id"},
			"additionalProperties": false,
		},
	}}
}
