// 任务与会话核心服务：管理项目、会话、消息分页、分支分叉、图片存取与全局默认模型状态（内部以 mu 互斥保护）。
package task

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/agents"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

type chatState struct {
	chat               Chat
	messages           []*Message
	active             *runState
	sent               map[string]*runState
	approvedCategories map[string]bool
	teamID             string
}

type storedImage struct {
	image  Image
	chatID string
	bytes  []byte
}

// Service 是行舟引擎的核心状态机，持有项目、会话、任务、图片与团队的内存索引并协调持久化。
type Service struct {
	mu sync.Mutex
	// repoMu 串行化同一引擎内的 Worktree 创建、合并与清理等 Git 仓库操作，避免并行协作同时改写仓库元数据。
	repoMu         sync.Mutex
	ctx            context.Context
	runner         Runner
	changed        chan struct{}
	nextID         uint64
	chats          map[string]*chatState
	chatOrder      []*chatState
	projects       []Project
	teams          map[string]*TeamRun
	deletedChats   []DeletedChat
	groups         map[string]*groupState
	groupChats     map[string]*chatState
	werewolfGames  map[string]*werewolfGame
	botLookup      BotLookup
	runs           map[string]*runState
	images         map[string]storedImage
	imageBytes     int
	active         int
	model          *string
	db             *storage.DB
	storageFailure error
	workers        sync.WaitGroup
}

// SetBotLookup 注入新版 Bot 查询器，使群聊成员解析与执行支持新版 bots 表成员。
func (s *Service) SetBotLookup(lookup BotLookup) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.botLookup = lookup
}

// New 创建纯内存任务服务并默认选中第一个可用模型（持久化模式请使用 NewPersistent）。
func New(ctx context.Context, runner Runner) *Service {
	service := &Service{
		ctx: ctx, runner: runner, changed: make(chan struct{}, 1),
		chats: make(map[string]*chatState), runs: make(map[string]*runState),
		images: make(map[string]storedImage), teams: make(map[string]*TeamRun),
		groups: make(map[string]*groupState), groupChats: make(map[string]*chatState),
		werewolfGames: make(map[string]*werewolfGame),
	}
	if models := service.Models(); len(models) > 0 {
		service.model = &models[0].ID
	}
	return service
}

// id 在持有 s.mu 下生成单调递增的带前缀唯一标识符。
func (s *Service) id(prefix string) string {
	s.nextID++
	return fmt.Sprintf("%s_%d", prefix, s.nextID)
}

// Changed 返回容量为 1 的变更通知通道，用于唤醒 IPC 推送新任务事件。
func (s *Service) Changed() <-chan struct{} { return s.changed }

// Models 返回当前执行器暴露的全部可用模型（含本地 CLI 引擎模型）。
func (s *Service) Models() []Model {
	if s.runner == nil {
		return []Model{}
	}
	return s.runner.Models()
}

// Agents 返回执行器提供的统一 Agent 目录；不支持 Agent 目录的测试执行器返回空列表。
func (s *Service) Agents() []agents.Descriptor {
	if s.runner == nil {
		return []agents.Descriptor{}
	}
	if provider, ok := s.runner.(interface{ Agents() []agents.Descriptor }); ok {
		return provider.Agents()
	}
	return []agents.Descriptor{}
}

// SearchEnabled 查询底层执行器是否已启用联网搜索能力。
func (s *Service) SearchEnabled() bool {
	runner, ok := s.runner.(interface{ SearchEnabled() bool })
	return ok && runner.SearchEnabled()
}

// Settings 加锁返回当前生效的默认非 CLI 模型配置。
func (s *Service) Settings() ModelSettings {
	s.mu.Lock()
	defer s.mu.Unlock()
	return ModelSettings{ModelID: s.activeModel()}
}

// activeModel 在持有 s.mu 下解析当前有效的默认非 CLI 模型，原选中模型不可用时回退首个模型。
func (s *Service) activeModel() *string {
	var first *string
	for _, model := range s.Models() {
		if model.CLIEngineID != "" {
			continue
		}
		if s.model != nil && model.ID == *s.model {
			return s.model
		}
		if first == nil {
			first = &model.ID
		}
	}
	return first
}

// SetModel 加锁切换并持久化全局默认非 CLI 模型。
func (s *Service) SetModel(modelID string) (ModelSettings, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.runner == nil {
		return ModelSettings{}, fail("unsupported", "当前引擎未启用模型。")
	}
	for _, model := range s.Models() {
		if model.ID == modelID && model.CLIEngineID == "" {
			if err := s.save(change{"setting", "model", modelID}); err != nil {
				return ModelSettings{}, err
			}
			s.model = &modelID
			return ModelSettings{ModelID: s.model}, nil
		}
	}
	return ModelSettings{}, fail("not_found", "未找到指定模型。")
}

// Projects 加锁返回已注册项目的只读副本列表。
func (s *Service) Projects() []Project {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Project{}, s.projects...)
}

// AddProject 加锁校验路径、解析规范目录身份并注册项目（同路径与身份时幂等返回已有记录）。
func (s *Service) AddProject(path, name string) (Project, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	path = filepath.Clean(path)
	name = strings.TrimSpace(name)
	if !filepath.IsAbs(path) || len(path) > 4096 || strings.ContainsRune(path, 0) || utf8.RuneCountInString(name) > 120 {
		return Project{}, fail("invalid_params", "请使用有效的绝对项目路径和项目名称。")
	}
	var identity string
	if runner, ok := s.runner.(WorkspaceRunner); ok {
		var err error
		path, identity, err = runner.ResolveProject(path)
		if err != nil {
			return Project{}, err
		}
	}
	for _, project := range s.projects {
		if project.Path == path && project.DirectoryKey == identity {
			return project, nil
		}
	}
	if s.db == nil && len(s.projects) >= MaxStoredChats {
		return Project{}, fail("capacity_exceeded", "当前会话进程的项目数量已达上限。")
	}
	if name == "" {
		name = filepath.Base(path)
	}
	project := Project{ID: s.id("proj"), Name: name, Path: path, DirectoryKey: identity}
	if err := s.save(change{"project", project.ID, project}); err != nil {
		return Project{}, err
	}
	s.projects = append(s.projects, project)
	return project, nil
}

// RenameProject 加锁校验名称并更新已注册项目的显示名称。
func (s *Service) RenameProject(projectID, rawName string) (Project, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	name := strings.TrimSpace(rawName)
	if name == "" || utf8.RuneCountInString(name) > 120 || strings.ContainsAny(name, "\r\n\x00") {
		return Project{}, fail("invalid_params", "项目名称不能为空且不超过 120 字。")
	}
	for i, project := range s.projects {
		if project.ID == projectID {
			project.Name = name
			if err := s.save(change{"project", project.ID, project}); err != nil {
				return Project{}, err
			}
			s.projects[i] = project
			return project, nil
		}
	}
	return Project{}, fail("not_found", "未找到指定项目。")
}

// RemoveProject 加锁确认项目下无活动任务或协作后，解绑关联会话并删除项目记录。
func (s *Service) RemoveProject(projectID string) (map[string]any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	for i, project := range s.projects {
		if project.ID == projectID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return nil, fail("not_found", "未找到指定项目。")
	}
	var updatedChats []change
	for _, state := range s.chatOrder {
		if state.chat.ProjectID != nil && *state.chat.ProjectID == projectID {
			if state.active != nil || state.teamID != "" {
				return nil, fail("busy", "该项目下仍有正在运行的任务，请先停止后再移除。")
			}
			updated := state.chat
			updated.ProjectID = nil
			updatedChats = append(updatedChats, change{"chat", updated.ID, updated})
		}
	}
	if len(updatedChats) > 0 {
		if err := s.save(updatedChats...); err != nil {
			return nil, err
		}
		for _, state := range s.chatOrder {
			if state.chat.ProjectID != nil && *state.chat.ProjectID == projectID {
				state.chat.ProjectID = nil
			}
		}
	}
	var updatedGroups []change
	for _, gs := range s.groups {
		if gs.group.ProjectID != nil && *gs.group.ProjectID == projectID {
			updated := gs.group
			updated.ProjectID = nil
			updated.UpdatedAt = time.Now().UTC()
			updatedGroups = append(updatedGroups, change{"group", updated.ID, updated})
		}
	}
	if len(updatedGroups) > 0 {
		if err := s.save(updatedGroups...); err != nil {
			return nil, err
		}
		for _, gs := range s.groups {
			if gs.group.ProjectID != nil && *gs.group.ProjectID == projectID {
				gs.group.ProjectID = nil
			}
		}
	}
	if err := s.remove(storage.Key{Kind: "project", Key: projectID}); err != nil {
		return nil, err
	}
	s.projects = append(s.projects[:idx], s.projects[idx+1:]...)
	return map[string]any{"removed": true, "projectId": projectID}, nil
}

// ListProjectFiles 无锁列出项目指定子目录内容（过滤 node_modules/.DS_Store 并按目录优先排序）。
func (s *Service) ListProjectFiles(projectID, dir string) ([]workspace.DirEntry, error) {
	s.mu.Lock()
	project := s.project(&projectID)
	runner := s.runner
	s.mu.Unlock()
	if project == nil {
		return nil, fail("not_found", "未找到指定项目。")
	}
	if dir == "" {
		dir = "."
	}
	var entries []workspace.DirEntry
	var err error
	if lister, ok := runner.(interface {
		ListDir(Project, string) ([]workspace.DirEntry, error)
	}); ok {
		entries, err = lister.ListDir(*project, dir)
	} else {
		path, key := project.Path, project.DirectoryKey
		if key == "" {
			path, key, err = workspace.Resolve(path)
			if err != nil {
				return nil, fail("workspace_error", "无法访问项目目录。")
			}
		}
		entries, err = workspace.List(path, key, dir)
		if err != nil {
			return nil, fail("workspace_error", "无法列出项目目录。")
		}
	}
	if err != nil {
		return nil, err
	}
	filtered := make([]workspace.DirEntry, 0, len(entries))
	for _, entry := range entries {
		if entry.Name == "node_modules" || entry.Name == ".DS_Store" {
			continue
		}
		filtered = append(filtered, entry)
	}
	sort.Slice(filtered, func(i, j int) bool {
		if filtered[i].Kind != filtered[j].Kind {
			return filtered[i].Kind == "directory"
		}
		return strings.ToLower(filtered[i].Name) < strings.ToLower(filtered[j].Name)
	})
	return filtered, nil
}

func (s *Service) hasProject(projectID *string) bool {
	return projectID == nil || s.project(projectID) != nil
}

func (s *Service) project(projectID *string) *Project {
	if projectID == nil {
		return nil
	}
	for _, project := range s.projects {
		if project.ID == *projectID {
			return &project
		}
	}
	return nil
}

// CreateChat 创建一个绑定可选项目的普通可见聊天会话。
func (s *Service) CreateChat(projectID *string) (ChatSummary, error) {
	return s.CreateChatWithOptions(projectID, false)
}

// CreateChatWithOptions 加锁创建普通聊天或隐藏侧边提问会话。
func (s *Service) CreateChatWithOptions(projectID *string, hidden bool) (ChatSummary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.hasProject(projectID) {
		return ChatSummary{}, fail("not_found", "未找到指定项目。")
	}
	chatTitle := "新聊天"
	if hidden {
		chatTitle = "侧边提问"
	}
	return s.createChatLocked(projectID, hidden, chatTitle, "")
}

// createChatLocked 在持有 s.mu 下创建并持久化新会话或项目 Bot，受纯内存容量上限约束。
func (s *Service) createChatLocked(projectID *string, hidden bool, title, modelID string) (ChatSummary, error) {
	if s.db == nil && len(s.chats) >= MaxStoredChats {
		return ChatSummary{}, fail("capacity_exceeded", "当前会话进程的聊天数量已达上限。")
	}
	now := time.Now().UTC()
	id := s.id("chat")
	state := &chatState{
		chat: Chat{ID: id, Title: title, ProjectID: projectID, Hidden: hidden, BotModelID: modelID,
			WorkspaceDir: s.newWorkspaceDir(now, id), CreatedAt: now, UpdatedAt: now},
		sent: make(map[string]*runState),
	}
	if err := s.save(change{"chat", state.chat.ID, state.chat}); err != nil {
		return ChatSummary{}, err
	}
	s.chats[state.chat.ID] = state
	s.chatOrder = append(s.chatOrder, state)
	return state.summary(), nil
}

// Chat 加锁获取单个会话的摘要信息（含当前活跃任务 ID）。
func (s *Service) Chat(chatID string) (ChatSummary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.chats[chatID]
	if state == nil {
		return ChatSummary{}, fail("not_found", "未找到指定聊天。")
	}
	return state.summary(), nil
}

// SetProject 加锁在会话空闲时切换或清除其绑定的项目。
func (s *Service) SetProject(chatID string, projectID *string) (ChatSummary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.chats[chatID]
	if state == nil || !s.hasProject(projectID) {
		return ChatSummary{}, fail("not_found", "未找到指定聊天或项目。")
	}
	if state.active != nil || state.teamID != "" {
		return ChatSummary{}, fail("busy", "请结束当前任务后再切换项目。")
	}
	chat := state.chat
	chat.ProjectID = projectID
	chat.UpdatedAt = time.Now().UTC()
	if err := s.save(change{"chat", chat.ID, chat}); err != nil {
		return ChatSummary{}, err
	}
	state.chat = chat
	return state.summary(), nil
}

// RenameChat 加锁更新会话标题并持久化。
func (s *Service) RenameChat(chatID, rawTitle string) (ChatSummary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.chats[chatID]
	if state == nil {
		return ChatSummary{}, fail("not_found", "未找到指定聊天。")
	}
	cleaned := strings.TrimSpace(rawTitle)
	if cleaned == "" || utf8.RuneCountInString(cleaned) > 120 || strings.ContainsAny(cleaned, "\r\n\x00") {
		return ChatSummary{}, fail("invalid_params", "聊天标题不能为空且不超过 120 字。")
	}
	chat := state.chat
	chat.Title = cleaned
	chat.UpdatedAt = time.Now().UTC()
	if err := s.save(change{"chat", chat.ID, chat}); err != nil {
		return ChatSummary{}, err
	}
	state.chat = chat
	return state.summary(), nil
}

// SetChatPinned 加锁设置或取消会话置顶状态并持久化。
func (s *Service) SetChatPinned(chatID string, pinned bool) (ChatSummary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.chats[chatID]
	if state == nil {
		return ChatSummary{}, fail("not_found", "未找到指定聊天。")
	}
	chat := state.chat
	chat.Pinned = pinned
	if err := s.save(change{"chat", chat.ID, chat}); err != nil {
		return ChatSummary{}, err
	}
	state.chat = chat
	return state.summary(), nil
}

// SetChatArchived 加锁设置会话归档状态（归档时自动取消置顶）并持久化。
func (s *Service) SetChatArchived(chatID string, archived bool) (ChatSummary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.chats[chatID]
	if state == nil {
		return ChatSummary{}, fail("not_found", "未找到指定聊天。")
	}
	chat := state.chat
	chat.Archived = archived
	if archived {
		chat.Pinned = false
	}
	if err := s.save(change{"chat", chat.ID, chat}); err != nil {
		return ChatSummary{}, err
	}
	state.chat = chat
	return state.summary(), nil
}

// SetChatUnread 加锁设置会话未读标记并持久化。
func (s *Service) SetChatUnread(chatID string, unread bool) (ChatSummary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.chats[chatID]
	if state == nil {
		return ChatSummary{}, fail("not_found", "未找到指定聊天。")
	}
	chat := state.chat
	chat.Unread = unread
	if err := s.save(change{"chat", chat.ID, chat}); err != nil {
		return ChatSummary{}, err
	}
	state.chat = chat
	return state.summary(), nil
}

// ForkChat 从会话末尾完整复制历史并创建一个新的分支会话。
func (s *Service) ForkChat(chatID string) (ChatSummary, error) { return s.ForkAt(chatID, "", false) }

// ForkAt 加锁在指定任务轮次处分叉会话，可选逆序回滚该轮之后的工作区改动，并成对复制历史消息与图片。
func (s *Service) ForkAt(chatID, at string, rollback bool) (ChatSummary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	src := s.chats[chatID]
	if src == nil {
		return ChatSummary{}, fail("not_found", "未找到指定聊天。")
	}
	limit, err := s.checkpoint(src, at, rollback)
	if err != nil {
		return ChatSummary{}, err
	}
	now := time.Now().UTC()
	newTitle := strings.TrimSpace(src.chat.Title)
	if newTitle == "" {
		newTitle = "新聊天"
	}
	if !strings.HasSuffix(newTitle, "（分支）") {
		newTitle += "（分支）"
	}
	var projCopy *string
	if src.chat.ProjectID != nil {
		v := *src.chat.ProjectID
		projCopy = &v
	}
	forkedID := s.id("chat")
	forked := &chatState{
		chat: Chat{
			ID: forkedID, Title: newTitle, ProjectID: projCopy,
			BotModelID:   src.chat.BotModelID,
			WorkspaceDir: s.newWorkspaceDir(now, forkedID),
			CreatedAt:    now, UpdatedAt: now,
		},
		sent: make(map[string]*runState),
	}
	changes := []change{{"chat", forked.chat.ID, forked.chat}}
	newRuns := make([]*runState, 0)
	newImages := make([]storedImage, 0)

	// 按 user/assistant 成对复制历史消息并建立完整已结算 run，确保 SQLite 重启恢复一致。
	for i := 0; i < limit; i += 2 {
		uSrc := src.messages[i]
		var aSrc *Message
		if i+1 < len(src.messages) {
			aSrc = src.messages[i+1]
		}
		taskID := s.id("task")
		userMsg := &Message{
			ID: s.id("msg"), Role: uSrc.Role, Text: uSrc.Text,
			TaskID: taskID, CreatedAt: uSrc.CreatedAt, Images: []Image{},
		}
		for _, meta := range uSrc.Images {
			rawBytes, err := s.readImageBytesLocked(meta.ID)
			if err != nil || len(rawBytes) == 0 {
				continue
			}
			copiedMeta := Image{ID: s.id("img"), MediaType: meta.MediaType, SizeBytes: len(rawBytes)}
			userMsg.Images = append(userMsg.Images, copiedMeta)
			stored := storedImage{image: copiedMeta, chatID: forked.chat.ID}
			if s.db != nil {
				changes = append(changes, change{"image", copiedMeta.ID, rawBytes})
			} else {
				stored.bytes = rawBytes
			}
			newImages = append(newImages, stored)
		}
		assistantMsg := &Message{
			ID: s.id("msg"), Role: "assistant", TaskID: taskID, CreatedAt: uSrc.CreatedAt, Images: []Image{},
		}
		if aSrc != nil {
			assistantMsg.Text = aSrc.Text
			assistantMsg.CreatedAt = aSrc.CreatedAt
		}
		event := Event{TaskID: taskID, Seq: 1, At: now, Type: "task.finished", Data: statusData{Status: "completed"}}
		run := &runState{
			record: Record{
				ID: taskID, ChatID: forked.chat.ID, ProjectID: projCopy,
				UserMessageID: userMsg.ID, AssistantMessageID: assistantMsg.ID,
				Status: "completed", CreatedAt: userMsg.CreatedAt,
			},
			chat: forked, user: userMsg, assistant: assistantMsg,
			result: emptyResult(taskID), events: []Event{event}, lastSeq: 1,
			clientMessageID: fmt.Sprintf("fork-%s", taskID),
		}
		if aSrc != nil {
			if original := s.runs[aSrc.TaskID]; original != nil && original != src.active {
				assistantMsg.DurationMS = aSrc.DurationMS
				run.result.Decisions = append([]string(nil), original.result.Decisions...)
				run.result.ToolSteps = append([]ToolStep(nil), original.result.ToolSteps...)
				run.result.ContextSteps = append([]ContextStep(nil), original.result.ContextSteps...)
				assistantMsg.ToolStepCount = len(run.result.ToolSteps)
			}
		}
		forked.messages = append(forked.messages, userMsg, assistantMsg)
		forked.sent[run.clientMessageID] = run
		newRuns = append(newRuns, run)
		changes = append(changes,
			change{"message", userMsg.ID, *userMsg},
			change{"message", assistantMsg.ID, *assistantMsg},
			change{"run", taskID, storedRun{Record: run.record, ClientMessageID: run.clientMessageID, LastSeq: 1}},
			change{"result", taskID, run.result},
			change{"event", fmt.Sprintf("%s/%03d", taskID, 1%MaxEvents), event},
		)
	}

	if err := s.save(changes...); err != nil {
		return ChatSummary{}, err
	}
	s.chats[forked.chat.ID] = forked
	s.chatOrder = append(s.chatOrder, forked)
	for _, r := range newRuns {
		s.runs[r.record.ID] = r
	}
	for _, img := range newImages {
		s.images[img.image.ID] = img
		s.imageBytes += len(img.bytes)
	}
	return forked.summary(), nil
}

func (s *Service) readImageBytesLocked(imageID string) ([]byte, error) {
	stored, ok := s.images[imageID]
	if !ok {
		return nil, fail("not_found", "图片不存在")
	}
	if len(stored.bytes) > 0 {
		return append([]byte(nil), stored.bytes...), nil
	}
	if s.db != nil {
		return s.db.Read("image", imageID)
	}
	return nil, nil
}

// DeleteChat 加锁在会话空闲时级联删除其持久化聊天、任务、结果、事件、副作用记录及图片；
// 同时把引用该会话的协作归档到历史记录并保留各步骤最终摘要，避免主屏残留「会话已移除」的旧协作。
func (s *Service) DeleteChat(chatID string) (map[string]any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.chats[chatID]
	if state == nil {
		return nil, fail("not_found", "未找到指定聊天。")
	}
	if state.active != nil || state.teamID != "" {
		return nil, fail("busy", "请先停止当前运行中的任务再删除聊天。")
	}
	now := time.Now().UTC()
	archiveChanges := make([]change, 0)
	for _, team := range s.teams {
		if team.Archived || team.activeRole() != "" || !teamReferencesChat(team, chatID) {
			continue
		}
		s.archiveTeamLocked(team, now)
		archiveChanges = append(archiveChanges, change{"team", team.ID, *team})
	}
	if state.chat.ProjectID != nil && *state.chat.ProjectID != "" {
		item := DeletedChat{
			ChatID:    chatID,
			Title:     state.chat.Title,
			ProjectID: *state.chat.ProjectID,
			ModelID:   state.chat.BotModelID,
			DeletedAt: now,
		}
		s.deletedChats = append(s.deletedChats, item)
		archiveChanges = append(archiveChanges, change{"deleted_chat", chatID, item})
	}
	if state.chat.BotModelID != "" && state.chat.GroupID == "" {
		archiveChanges = append(archiveChanges, s.detachBotFromGroupsLocked(chatID, now)...)
	}
	if len(archiveChanges) > 0 {
		if err := s.save(archiveChanges...); err != nil {
			return nil, err
		}
	}
	if err := s.removeChatStateLocked(state); err != nil {
		return nil, err
	}
	return map[string]any{"deleted": true, "chatId": chatID}, nil
}

// removeChatStateLocked 在持有 s.mu 下删除指定会话的持久化记录、任务、图片与内存索引（不处理协作归档等业务副作用）。
func (s *Service) removeChatStateLocked(state *chatState) error {
	chatID := state.chat.ID
	keys := []storage.Key{{Kind: "chat", Key: chatID}}
	var collections []string
	runIDs := make([]string, 0)
	for id, run := range s.runs {
		if run.chat == state {
			runIDs = append(runIDs, id)
			collections = append(collections, EffectKind(id))
			keys = append(keys, storage.Key{Kind: "run", Key: id}, storage.Key{Kind: "result", Key: id})
			for _, ev := range run.events {
				keys = append(keys, storage.Key{Kind: "event", Key: fmt.Sprintf("%s/%03d", id, ev.Seq%MaxEvents)})
			}
		}
	}
	imageIDs := make([]string, 0)
	for _, msg := range state.messages {
		keys = append(keys, storage.Key{Kind: "message", Key: msg.ID})
		for _, img := range msg.Images {
			imageIDs = append(imageIDs, img.ID)
			keys = append(keys, storage.Key{Kind: "image", Key: img.ID})
		}
	}
	if err := s.removeRecords(keys, collections); err != nil {
		return err
	}
	delete(s.chats, chatID)
	for i, item := range s.chatOrder {
		if item == state {
			s.chatOrder = append(s.chatOrder[:i], s.chatOrder[i+1:]...)
			break
		}
	}
	for _, id := range runIDs {
		delete(s.runs, id)
	}
	for key, hidden := range s.groupChats {
		if hidden == state {
			delete(s.groupChats, key)
		}
	}
	for _, id := range imageIDs {
		if img, ok := s.images[id]; ok {
			s.imageBytes = max(0, s.imageBytes-len(img.bytes))
			delete(s.images, id)
		}
	}
	return nil
}

func (c *chatState) summary() ChatSummary {
	summary := ChatSummary{Chat: c.chat}
	if c.active != nil {
		id := c.active.record.ID
		summary.ActiveTaskID = &id
	}
	return summary
}

// Chats 加锁按游标分页返回所有非隐藏会话摘要。
func (s *Service) Chats(cursor string, limit int) (Page[ChatSummary], error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	visible := make([]*chatState, 0, len(s.chatOrder))
	for _, state := range s.chatOrder {
		if !state.chat.Hidden {
			visible = append(visible, state)
		}
	}
	return listPage(visible, cursor, limit,
		func(state *chatState) string { return state.chat.ID },
		func(state *chatState) ChatSummary { return state.summary() },
	)
}

// Messages 加锁按游标分页返回会话消息，并在单页序列化体量超过 512 KiB 时提前截断分页。
func (s *Service) Messages(chatID, cursor string, limit int) (Page[Message], error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.chats[chatID]
	if state == nil {
		return Page[Message]{}, fail("not_found", "未找到指定聊天。")
	}
	page, err := listPage(state.messages, cursor, limit,
		func(message *Message) string { return message.ID },
		func(message *Message) Message { return *message },
	)
	if err != nil {
		return Page[Message]{}, err
	}
	// 长消息占满一页时继续使用已有游标，避免一次向界面推送整段大对话。
	total := 0
	for i, message := range page.Items {
		if i > 0 && total+len(message.Text) > 512*1024 {
			next := page.Items[i-1].ID
			page.NextCursor = &next
			page.Items = page.Items[:i]
			break
		}
		bytes, err := json.Marshal(message)
		if err != nil {
			return Page[Message]{}, err
		}
		total += len(bytes)
	}
	return page, nil
}

// listPage 通用游标分页辅助函数，依据 cursor 定位下一页起点并构造 NextCursor。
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

// Image 按会话归属校验并读取指定图片的 Base64 数据。
func (s *Service) Image(chatID, imageID string) (ImageData, error) {
	s.mu.Lock()
	image, exists := s.images[imageID]
	s.mu.Unlock()
	if !exists || image.chatID != chatID {
		return ImageData{}, fail("not_found", "未找到指定图片。")
	}
	return s.imageData(image)
}

func (s *Service) imageData(image storedImage) (ImageData, error) {
	bytes := image.bytes
	if s.db != nil {
		var err error
		bytes, err = s.db.Read("image", image.image.ID)
		if err != nil || len(bytes) != image.image.SizeBytes {
			return ImageData{}, fail("storage_error", "图片资料不可读取。")
		}
	}
	return ImageData{Image: image.image, DataBase64: base64.StdEncoding.EncodeToString(bytes)}, nil
}

// SeedMock 为 mock 模式注入一条预置示例项目与已完成对话，供界面启动即刻验证回放。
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
	run.restoreActivity()
	chat.messages = []*Message{user, assistant}
	s.chats[chat.chat.ID] = chat
	s.chatOrder = append(s.chatOrder, chat)
	s.runs[record.ID] = run
}
