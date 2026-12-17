package task

import (
	"strings"
	"time"
	"unicode/utf8"
)

type BotInput struct {
	Name      string `json:"name"`
	ProjectID string `json:"projectId"`
	ModelID   string `json:"modelId"`
}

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

func (s *Service) modelByID(id string) *Model {
	for _, model := range s.Models() {
		if model.ID == id {
			return &model
		}
	}
	return nil
}
