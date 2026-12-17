// feedback.go 把用户在消息上的表情反馈写入长期记忆存储（long_memory），供后续对话注入系统提示词。
package live

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/storage"
)

const (
	// feedbackMemoryKind 与长期记忆共用的存储类型，按同样的 JSON 结构读写以保持兼容。
	feedbackMemoryKind = "long_memory"
	maxFeedbackRunes   = 500
	maxFeedbackEntries = 300
)

// feedbackMemoryRecord 是反馈记忆的持久化结构，字段与长期记忆条目保持一致。
type feedbackMemoryRecord struct {
	ID        string    `json:"id"`
	Scope     string    `json:"scope,omitempty"`
	Kind      string    `json:"kind"`
	Text      string    `json:"text"`
	CreatedAt time.Time `json:"createdAt"`
}

// feedbackLooksSecret 粗筛密钥类文本，反馈记忆绝不存凭据。
func feedbackLooksSecret(text string) bool {
	lower := strings.ToLower(text)
	for _, marker := range []string{"sk-", "api_key", "apikey", "password=", "passwd=", "token=", "secret=", "-----begin", "私钥是", "密码是"} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

// RecordMessageFeedback 实现 task 层的反馈记忆回调，按给定范围与记忆类型保存一条反馈记忆。
func (r *Runner) RecordMessageFeedback(scope, kind, text string) error {
	text = strings.TrimSpace(text)
	if text == "" || utf8.RuneCountInString(text) > maxFeedbackRunes {
		return errors.New("反馈记忆须为 1 至 500 字")
	}
	switch kind {
	case "preference", "correction", "fact":
	default:
		kind = "fact"
	}
	if feedbackLooksSecret(text) {
		return errors.New("反馈内容包含疑似凭据，长期记忆不保存")
	}
	sum := sha256.Sum256([]byte(scope + "\x00" + text))
	mem := feedbackMemoryRecord{
		ID:        hex.EncodeToString(sum[:8]),
		Scope:     scope,
		Kind:      kind,
		Text:      text,
		CreatedAt: time.Now().UTC(),
	}
	existing, err := r.db.Load(feedbackMemoryKind)
	if err != nil {
		return err
	}
	isNew := true
	for _, entry := range existing {
		if entry.Key == mem.ID {
			isNew = false
			break
		}
	}
	if isNew && len(existing) >= maxFeedbackEntries {
		return errors.New("长期记忆已达上限")
	}
	data, err := json.Marshal(mem)
	if err != nil {
		return err
	}
	return r.db.Save(storage.Entry{Kind: feedbackMemoryKind, Key: mem.ID, Value: data})
}
