// 项目级 Bot 管理：创建绑定固定项目与模型的专属 Bot 会话，并支持空闲时切换其绑定模型。
package task

import (
	"strings"
	"time"
	"unicode/utf8"
)

// BotInput 描述创建项目 Bot 所需的名称、目标项目 ID 与绑定模型 ID。
type BotInput struct {
	Name      string `json:"name"`
	ProjectID string `json:"projectId"`
	ModelID   string `json:"modelId"`
}

// CreateBot 加锁校验名称、项目与模型有效性后，创建一个带独立 BotModelID 的会话。
func (s *Service) CreateBot(input BotInput) (ChatSummary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	name := strings.TrimSpace(input.Name)
	if name == "" || utf8.RuneCountInString(name) > 80 || strings.ContainsAny(name, "\r\n\x00") {
		return ChatSummary{}, fail("invalid_params", "请输入 1 至 80 字的 Bot 名称。")
	}
	if s.project(&input.ProjectID) == nil {
		return ChatSummary{}, fail("not_found", "请先选择已绑定的项目。")
	}
	if s.modelByID(input.ModelID) == nil {
		return ChatSummary{}, fail("model_not_configured", "请选择已配置的模型。")
	}
	return s.createChatLocked(&input.ProjectID, false, name, input.ModelID)
}

// SetBotModel 加锁在 Bot 空闲且未参与团队协作时更新其绑定模型并持久化。
func (s *Service) SetBotModel(chatID, modelID string) (ChatSummary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.chats[chatID]
	if state == nil || state.chat.BotModelID == "" {
		return ChatSummary{}, fail("not_found", "未找到指定 Bot。")
	}
	if state.active != nil || state.teamID != "" {
		return ChatSummary{}, fail("busy", "请等 Bot 完成当前指令后再更换模型。")
	}
	if s.modelByID(modelID) == nil {
		return ChatSummary{}, fail("model_not_configured", "该模型已移除或尚未配置。")
	}
	bot := state.chat
	bot.BotModelID = modelID
	bot.UpdatedAt = time.Now().UTC()
	if err := s.save(change{"chat", bot.ID, bot}); err != nil {
		return ChatSummary{}, err
	}
	state.chat = bot
	return state.summary(), nil
}

// modelByID 在当前可用模型列表中按 ID 查找模型定义，未找到返回 nil。
func (s *Service) modelByID(id string) *Model {
	for _, model := range s.Models() {
		if model.ID == id {
			return &model
		}
	}
	return nil
}
