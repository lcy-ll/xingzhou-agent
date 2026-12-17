// feedback.go 实现消息表情反馈：记录用户对 Bot 回答的满意/不满意表情，并把反馈摘要写入长期记忆。
package task

import (
	"fmt"
	"strings"
	"unicode/utf8"
)

// ReactionMemoryRecorder 是执行器可选的反馈记忆能力；真实模式由 live.Runner 写入长期记忆。
type ReactionMemoryRecorder interface {
	RecordMessageFeedback(scope, kind, text string) error
}

// reactionFeedback 将允许的表情映射为记忆类型与中文含义，未知表情返回 false。
func reactionFeedback(reaction string) (kind, label string, ok bool) {
	switch reaction {
	case "👍":
		return "preference", "满意、认可", true
	case "❤️":
		return "preference", "喜欢", true
	case "🙏":
		return "preference", "感谢、认可", true
	case "🎉":
		return "preference", "满意、祝贺", true
	case "✅":
		return "preference", "认可", true
	case "🔥":
		return "preference", "非常认可", true
	case "😂":
		return "preference", "觉得有趣", true
	case "😮":
		return "preference", "觉得惊喜", true
	case "🤔":
		return "preference", "有疑问、希望再解释", true
	case "👀":
		return "preference", "正在关注、希望继续", true
	case "👎":
		return "correction", "不认可", true
	case "😢":
		return "correction", "不满意、失望", true
	case "❌":
		return "correction", "不满意、认为有误", true
	default:
		return "", "", false
	}
}

// reactionMemoryText 生成写入长期记忆的反馈句子，带上 Bot 名称、表情含义与回答摘要。
func reactionMemoryText(botName, reaction, answer string) string {
	_, label, _ := reactionFeedback(reaction)
	botName = strings.TrimSpace(botName)
	if botName == "" {
		botName = "行舟"
	}
	excerpt := strings.Join(strings.Fields(answer), " ")
	runes := []rune(excerpt)
	if len(runes) > 80 {
		excerpt = string(runes[:80]) + "…"
	}
	if excerpt == "" {
		excerpt = "（无正文）"
	}
	return fmt.Sprintf("用户对 Bot「%s」的回答给出 %s（%s）：「%s」", botName, reaction, label, excerpt)
}

// recordReactionMemory 在持有 s.mu 下把表情反馈写入长期记忆（执行器不支持时忽略）。
func (s *Service) recordReactionMemory(scope, botName, reaction, answer string) {
	recorder, ok := s.runner.(ReactionMemoryRecorder)
	if !ok {
		return
	}
	kind, _, known := reactionFeedback(reaction)
	if !known {
		return
	}
	text := reactionMemoryText(botName, reaction, answer)
	if utf8.RuneCountInString(text) > maxMemoryTextRunes {
		text = string([]rune(text)[:maxMemoryTextRunes])
	}
	_ = recorder.RecordMessageFeedback(scope, kind, text)
}

// maxMemoryTextRunes 与长期记忆单条上限一致，防止超长反馈被记忆存储拒绝。
const maxMemoryTextRunes = 500

// ReactMessage 加锁为聊天消息保存或清除表情反馈；对 Bot 回答的选择会把反馈写入长期记忆。
func (s *Service) ReactMessage(chatID, messageID, reaction string) (Message, error) {
	reaction = strings.TrimSpace(reaction)
	if reaction != "" {
		if _, _, ok := reactionFeedback(reaction); !ok {
			return Message{}, fail("invalid_params", "不支持的表情反馈。")
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.chats[chatID]
	if state == nil {
		return Message{}, fail("not_found", "未找到指定聊天。")
	}
	var target *Message
	for _, msg := range state.messages {
		if msg.ID == messageID {
			target = msg
			break
		}
	}
	if target == nil {
		return Message{}, fail("not_found", "未找到指定消息。")
	}
	target.Reaction = reaction
	if err := s.save(change{"message", target.ID, *target}); err != nil {
		return Message{}, err
	}
	if reaction != "" && target.Role == "assistant" {
		scope := ""
		if state.chat.ProjectID != nil {
			if proj := s.project(state.chat.ProjectID); proj != nil {
				scope = proj.Path
			}
		}
		s.recordReactionMemory(scope, state.chat.Title, reaction, target.Text)
	}
	return *target, nil
}

// GroupReactInput 描述为群聊某条成员回复设置表情反馈的参数。
type GroupReactInput struct {
	GroupID   string `json:"groupId"`
	MessageID string `json:"messageId"`
	TurnID    string `json:"turnId"`
	Reaction  string `json:"reaction"`
}

// ReactGroupTurn 加锁为群聊轮次保存或清除表情反馈，并把反馈摘要写入长期记忆。
func (s *Service) ReactGroupTurn(input GroupReactInput) (GroupMessage, error) {
	reaction := strings.TrimSpace(input.Reaction)
	if reaction != "" {
		if _, _, ok := reactionFeedback(reaction); !ok {
			return GroupMessage{}, fail("invalid_params", "不支持的表情反馈。")
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	gs := s.groups[input.GroupID]
	if gs == nil {
		return GroupMessage{}, fail("not_found", "未找到指定群聊。")
	}
	var msg *GroupMessage
	for _, item := range gs.messages {
		if item.ID == input.MessageID {
			msg = item
			break
		}
	}
	if msg == nil {
		return GroupMessage{}, fail("not_found", "未找到指定群聊消息。")
	}
	turnIndex := -1
	for i := range msg.Turns {
		if msg.Turns[i].ID == input.TurnID {
			turnIndex = i
			break
		}
	}
	if turnIndex < 0 {
		return GroupMessage{}, fail("not_found", "未找到要反馈的回复。")
	}
	msg.Turns[turnIndex].Reaction = reaction
	if err := s.save(change{"group_message", msg.ID, *msg}); err != nil {
		return GroupMessage{}, err
	}
	if reaction != "" {
		scope := ""
		if gs.group.ProjectID != nil {
			if proj := s.project(gs.group.ProjectID); proj != nil {
				scope = proj.Path
			}
		}
		turn := &msg.Turns[turnIndex]
		s.recordReactionMemory(scope, turn.BotName, reaction, turn.Text)
	}
	return s.groupMessageSnapshotLocked(msg), nil
}
