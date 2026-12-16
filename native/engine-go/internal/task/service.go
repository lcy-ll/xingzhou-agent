package task

import (
	"context"
	"encoding/base64"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

type chatState struct {
	chat     Chat
	messages []*Message
	active   *runState
	sent     map[string]*runState
}

type storedImage struct {
	image  Image
	chatID string
	bytes  []byte
}

type Service struct {
	mu         sync.Mutex
	ctx        context.Context
	runner     Runner
	changed    chan struct{}
	nextID     uint64
	chats      map[string]*chatState
	chatOrder  []*chatState
	projects   []Project
	runs       map[string]*runState
	images     map[string]storedImage
	imageBytes int
	active     int
	model      *string
}

func New(ctx context.Context, runner Runner) *Service {
	service := &Service{
		ctx: ctx, runner: runner, changed: make(chan struct{}, 1),
		chats: make(map[string]*chatState), runs: make(map[string]*runState),
		images: make(map[string]storedImage),
	}
	if models := service.Models(); len(models) > 0 {
		service.model = &models[0].ID
	}
	return service
}

func (s *Service) id(prefix string) string {
	s.nextID++
	return fmt.Sprintf("%s_%d", prefix, s.nextID)
}

func (s *Service) Changed() <-chan struct{} { return s.changed }

func (s *Service) Models() []Model {
	if s.runner == nil {
		return []Model{}
	}
	return s.runner.Models()
}

func (s *Service) Settings() ModelSettings {
	s.mu.Lock()
	defer s.mu.Unlock()
	return ModelSettings{ModelID: s.model}
}

func (s *Service) SetModel(modelID string) (ModelSettings, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.runner == nil {
		return ModelSettings{}, fail("unsupported", "当前引擎未启用模型。")
	}
	for _, model := range s.Models() {
		if model.ID == modelID {
			s.model = &modelID
			return ModelSettings{ModelID: s.model}, nil
		}
	}
	return ModelSettings{}, fail("not_found", "未找到指定模型。")
}

func (s *Service) Projects() []Project {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Project{}, s.projects...)
}

func (s *Service) AddProject(path, name string) (Project, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	path = filepath.Clean(path)
	name = strings.TrimSpace(name)
	if !filepath.IsAbs(path) || len(path) > 4096 || strings.ContainsRune(path, 0) || utf8.RuneCountInString(name) > 120 {
		return Project{}, fail("invalid_params", "请使用有效的绝对项目路径和项目名称。")
	}
	for _, project := range s.projects {
		if project.Path == path {
			return project, nil
		}
	}
	if len(s.projects) >= MaxStoredChats {
		return Project{}, fail("capacity_exceeded", "当前会话进程的项目数量已达上限。")
	}
	if name == "" {
		name = filepath.Base(path)
	}
	project := Project{ID: s.id("proj"), Name: name, Path: path}
	s.projects = append(s.projects, project)
	return project, nil
}

func (s *Service) hasProject(projectID *string) bool {
	if projectID == nil {
		return true
	}
	for _, project := range s.projects {
		if project.ID == *projectID {
			return true
		}
	}
	return false
}

func (s *Service) CreateChat(projectID *string) (ChatSummary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.hasProject(projectID) {
		return ChatSummary{}, fail("not_found", "未找到指定项目。")
	}
	if len(s.chats) >= MaxStoredChats {
		return ChatSummary{}, fail("capacity_exceeded", "当前会话进程的聊天数量已达上限。")
	}
	now := time.Now().UTC()
	state := &chatState{
		chat: Chat{ID: s.id("chat"), Title: "新聊天", ProjectID: projectID, CreatedAt: now, UpdatedAt: now},
		sent: make(map[string]*runState),
	}
	s.chats[state.chat.ID] = state
	s.chatOrder = append(s.chatOrder, state)
	return state.summary(), nil
}

func (s *Service) Chat(chatID string) (ChatSummary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.chats[chatID]
	if state == nil {
		return ChatSummary{}, fail("not_found", "未找到指定聊天。")
	}
	return state.summary(), nil
}

func (s *Service) SetProject(chatID string, projectID *string) (ChatSummary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.chats[chatID]
	if state == nil || !s.hasProject(projectID) {
		return ChatSummary{}, fail("not_found", "未找到指定聊天或项目。")
	}
	if state.active != nil {
		return ChatSummary{}, fail("busy", "请结束当前任务后再切换项目。")
	}
	state.chat.ProjectID = projectID
	state.chat.UpdatedAt = time.Now().UTC()
	return state.summary(), nil
}

func (c *chatState) summary() ChatSummary {
	summary := ChatSummary{Chat: c.chat}
	if c.active != nil {
		id := c.active.record.ID
		summary.ActiveTaskID = &id
	}
	return summary
}

func (s *Service) Chats(cursor string, limit int) (Page[ChatSummary], error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return listPage(s.chatOrder, cursor, limit,
		func(state *chatState) string { return state.chat.ID },
		func(state *chatState) ChatSummary { return state.summary() },
	)
}

func (s *Service) Messages(chatID, cursor string, limit int) (Page[Message], error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.chats[chatID]
	if state == nil {
		return Page[Message]{}, fail("not_found", "未找到指定聊天。")
	}
	return listPage(state.messages, cursor, limit,
		func(message *Message) string { return message.ID },
		func(message *Message) Message { return *message },
	)
}

func listPage[T, U any](values []T, cursor string, limit int, id func(T) string, value func(T) U) (Page[U], error) {
	size, err := pageSize(limit)
	if err != nil {
		return Page[U]{}, err
	}
	start := 0
	if cursor != "" {
		for i, item := range values {
			if id(item) == cursor {
				start = i + 1
				break
			}
		}
		if start == 0 {
			return Page[U]{}, fail("invalid_cursor", "分页游标已失效。")
		}
	}
	end := min(start+size, len(values))
	page := Page[U]{Items: make([]U, 0, end-start)}
	for _, item := range values[start:end] {
		page.Items = append(page.Items, value(item))
	}
	if end < len(values) {
		next := id(values[end-1])
		page.NextCursor = &next
	}
	return page, nil
}

func pageSize(size int) (int, error) {
	if size < 0 || size > MaxPageSize {
		return 0, fail("invalid_params", "limit 应在 1 到 50 之间。")
	}
	if size == 0 {
		return 20, nil
	}
	return size, nil
}

func (s *Service) Image(chatID, imageID string) (ImageData, error) {
	s.mu.Lock()
	image, exists := s.images[imageID]
	s.mu.Unlock()
	if !exists || image.chatID != chatID {
		return ImageData{}, fail("not_found", "未找到指定图片。")
	}
	return ImageData{Image: image.image, DataBase64: base64.StdEncoding.EncodeToString(image.bytes)}, nil
}

// 单条历史由当前进程提供，方便界面启动后直接验证导航和回放。
func (s *Service) SeedMock() {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Date(2026, time.January, 1, 9, 0, 0, 0, time.UTC)
	project := Project{ID: "proj_demo", Name: "示例项目", Path: "/demo/xingzhou"}
	s.projects = append(s.projects, project)
	chat := &chatState{chat: Chat{
		ID: "chat_demo", Title: "示例聊天", ProjectID: &project.ID, CreatedAt: now, UpdatedAt: now,
	}, sent: make(map[string]*runState)}
	user := &Message{ID: "msg_demo_user", Role: "user", Text: "你好", Images: []Image{}, TaskID: "task_demo", CreatedAt: now}
	assistant := &Message{ID: "msg_demo_assistant", Role: "assistant", Text: "你好，这是模拟引擎。", Images: []Image{}, TaskID: "task_demo", CreatedAt: now}
	record := Record{ID: "task_demo", ChatID: chat.chat.ID, ProjectID: &project.ID, UserMessageID: user.ID,
		AssistantMessageID: assistant.ID, ModelID: "mock-vision", Status: "completed", CreatedAt: now}
	run := &runState{record: record, chat: chat, user: user, assistant: assistant, result: emptyResult(record.ID)}
	run.events = []Event{
		{TaskID: record.ID, Seq: 1, At: now, Type: "task.status", Data: statusData{Status: "running"}},
		{TaskID: record.ID, Seq: 2, At: now, Type: "message.delta", Data: deltaData{MessageID: assistant.ID, Text: assistant.Text}},
		{TaskID: record.ID, Seq: 3, At: now, Type: "task.finished", Data: statusData{Status: "completed"}},
	}
	run.lastSeq = len(run.events)
	chat.messages = []*Message{user, assistant}
	s.chats[chat.chat.ID] = chat
	s.chatOrder = append(s.chatOrder, chat)
	s.runs[record.ID] = run
}
