// Bot 主对话执行、线程记录与 start_work 工作会话调度服务。
package bots

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/agents"
	"xingzhou-agent/native/engine-go/internal/ssh"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

var (
	ErrChatNotFound     = errors.New("未找到指定的 Bot 对话")
	ErrChatBusy         = errors.New("当前对话正在运行，请等待完成或先停止")
	ErrBotPaused        = errors.New("该 Bot 已暂停，请先恢复后再对话")
	ErrGrantDenied      = errors.New("该 Bot 未获授权在目标路径执行工作")
	ErrEmptyPrompt      = errors.New("消息内容不能为空")
	ErrInvalidImages    = errors.New("图片附件不合法")
	ErrImageUnsupported = errors.New("当前模型不支持图片")
	ErrImageNotFound    = errors.New("未找到指定的图片")
)

// chatImageMeta 记录图片附件的归属与元数据，用于按 Bot/对话校验读取权限。
type chatImageMeta struct {
	BotID     string `json:"botId"`
	ChatID    string `json:"chatId"`
	MediaType string `json:"mediaType"`
	SizeBytes int    `json:"sizeBytes"`
}

// ThreadEntry 表示 thread_entries 表中的单条持久化线程记录（seq 单调递增）。
type ThreadEntry struct {
	SessionID string         `json:"sessionId"`
	Seq       int            `json:"seq"`
	Kind      string         `json:"kind"` // user | assistant | tool | work_result | system
	Payload   map[string]any `json:"payload"`
	CreatedAt string         `json:"createdAt"`
}

// SessionRecord 表示 sessions 表记录，附带可选的 Bot 展示元数据（供侧栏项目工作会话渲染）。
type SessionRecord struct {
	ID          string  `json:"id"`
	Kind        string  `json:"kind"`
	Origin      string  `json:"origin"`
	ProjectPath *string `json:"projectPath,omitempty"`
	AgentID     string  `json:"agentId"`
	Model       string  `json:"model"`
	Effort      string  `json:"effort"`
	Mode        string  `json:"mode"`
	Title       string  `json:"title"`
	Status      string  `json:"status"`
	BotID       *string `json:"botId,omitempty"`
	BotChatID   *string `json:"botChatId,omitempty"`
	BotName     string  `json:"botName,omitempty"`
	BotAvatar   *Avatar `json:"botAvatar,omitempty"`
	WorkID      string  `json:"workId,omitempty"`
	WorkStatus  string  `json:"workStatus,omitempty"`
	WorkSummary string  `json:"workSummary,omitempty"`
	CreatedAt   string  `json:"createdAt"`
	UpdatedAt   string  `json:"updatedAt"`
}

// SessionDetail 包含会话元数据与完整 thread_entries。
type SessionDetail struct {
	Session SessionRecord `json:"session"`
	Entries []ThreadEntry `json:"entries"`
	Work    *BotWork      `json:"work,omitempty"`
}

// ChatHistoryResult 为 bot.chat.history 返回结果。
type ChatHistoryResult struct {
	BotID     string        `json:"botId"`
	ChatID    string        `json:"chatId"`
	SessionID string        `json:"sessionId"`
	Running   bool          `json:"running"`
	Entries   []ThreadEntry `json:"entries"`
}

// ChatSendResult 为 bot.chat.send 返回结果。
type ChatSendResult struct {
	BotID     string      `json:"botId"`
	ChatID    string      `json:"chatId"`
	SessionID string      `json:"sessionId"`
	UserEntry ThreadEntry `json:"userEntry"`
	Status    string      `json:"status"`
}

// ChatCancelResult 为 bot.chat.cancel 返回结果。
type ChatCancelResult struct {
	BotID     string `json:"botId"`
	ChatID    string `json:"chatId"`
	Cancelled bool   `json:"cancelled"`
}

type activeChatRun struct {
	cancel context.CancelFunc
	opts   RoutineRunOptions
}

// ChatService 管理 Bot 主对话线程读写、流式执行、取消以及 start_work 派发。
type ChatService struct {
	ctx         context.Context
	db          *storage.DB
	store       *Store
	runner      task.Runner
	sshStore    *ssh.Store
	mu          sync.Mutex
	active      map[string]*activeChatRun // chatID -> active run
	pending     map[string]*pendingApproval
	interactive bool
	onEvent     func(task.Event)
	wg          sync.WaitGroup
}

type pendingApproval struct {
	decision chan bool
}

// NewChatService 创建绑定 SQLite 与 Runner 的 Bot 对话服务。
func NewChatService(ctx context.Context, db *storage.DB, store *Store, runner task.Runner) *ChatService {
	if ctx == nil {
		ctx = context.Background()
	}
	return &ChatService{
		ctx:     ctx,
		db:      db,
		store:   store,
		runner:  runner,
		active:  make(map[string]*activeChatRun),
		pending: make(map[string]*pendingApproval),
	}
}

// EnableInteractiveApproval 开启交互式审批等待：升级的审批会挂起当前工具调用，等待前端回复允许或拒绝。
func (s *ChatService) EnableInteractiveApproval() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.interactive = true
}

// ResolveApproval 返回指定挂起审批的决策；重复或未知 ID 返回 ErrApprovalNotFound。
func (s *ChatService) ResolveApproval(approvalID string, allow bool) error {
	s.mu.Lock()
	pending := s.pending[approvalID]
	if pending != nil {
		delete(s.pending, approvalID)
	}
	s.mu.Unlock()
	if pending == nil {
		return ErrApprovalNotFound
	}
	select {
	case pending.decision <- allow:
	default:
	}
	return nil
}

// SetEventSink 注册实时事件回调（通常由 IPC Server 接入，以流式推送至前端）。
func (s *ChatService) SetEventSink(fn func(task.Event)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.onEvent = fn
}

// Wait 等待所有正在进行的 Bot 对话与工作会话协程退出。
func (s *ChatService) Wait() {
	s.wg.Wait()
}

func (s *ChatService) emit(taskID, evType string, data any) {
	s.mu.Lock()
	sink := s.onEvent
	s.mu.Unlock()
	if sink == nil {
		return
	}
	sink(task.Event{
		TaskID: taskID,
		Seq:    0,
		At:     time.Now().UTC(),
		Type:   evType,
		Data:   data,
	})
}

// resolveChat 定位目标 Bot 及对应 BotChat；chatID 为空时默认使用 DefaultChatID。
func (s *ChatService) resolveChat(botID, chatID string) (Bot, BotChat, error) {
	if s == nil || s.store == nil || s.db == nil {
		return Bot{}, BotChat{}, errors.New("Bot 服务尚未就绪")
	}
	bot, err := s.store.Get(botID)
	if err != nil {
		return Bot{}, BotChat{}, err
	}
	if strings.TrimSpace(chatID) == "" {
		chatID = bot.DefaultChatID
	}
	var chat BotChat
	err = s.db.WithSQL(func(conn *sql.DB) error {
		var arch int
		err := conn.QueryRow(`SELECT id, bot_id, kind, session_id, title, archived, level, model, created_at, updated_at
			FROM bot_chats WHERE id=? AND bot_id=?`, chatID, bot.ID).
			Scan(&chat.ID, &chat.BotID, &chat.Kind, &chat.SessionID, &chat.Title, &arch, &chat.Level, &chat.Model, &chat.CreatedAt, &chat.UpdatedAt)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrChatNotFound
		}
		chat.Archived = arch != 0
		return err
	})
	if err != nil {
		return Bot{}, BotChat{}, err
	}
	return bot, chat, nil
}

// AppendEntry 向指定 session_id 原子追加一条 seq 单调递增的 thread_entries 记录。
func (s *ChatService) AppendEntry(sessionID, kind string, payload map[string]any) (ThreadEntry, error) {
	if s == nil || s.db == nil {
		return ThreadEntry{}, errors.New("存储尚未就绪")
	}
	if payload == nil {
		payload = map[string]any{}
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return ThreadEntry{}, err
	}
	now := nowISO()
	entry := ThreadEntry{
		SessionID: sessionID,
		Kind:      kind,
		Payload:   payload,
		CreatedAt: now,
	}
	err = s.db.WithSQL(func(conn *sql.DB) error {
		tx, err := conn.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		var maxSeq int
		if err := tx.QueryRow(`SELECT COALESCE(MAX(seq), 0) FROM thread_entries WHERE session_id=?`, sessionID).Scan(&maxSeq); err != nil {
			return err
		}
		entry.Seq = maxSeq + 1
		if _, err := tx.Exec(`INSERT INTO thread_entries (session_id, seq, kind, payload_json, created_at)
			VALUES (?, ?, ?, ?, ?)`, sessionID, entry.Seq, entry.Kind, string(raw), now); err != nil {
			return err
		}
		_, _ = tx.Exec(`UPDATE sessions SET updated_at=? WHERE id=?`, now, sessionID)
		return tx.Commit()
	})
	return entry, err
}

// ListEntries 按 seq 升序读取指定会话中 seq > afterSeq 的所有线程条目。
func (s *ChatService) ListEntries(sessionID string, afterSeq int) ([]ThreadEntry, error) {
	if s == nil || s.db == nil {
		return []ThreadEntry{}, nil
	}
	var out []ThreadEntry
	err := s.db.WithSQL(func(conn *sql.DB) error {
		rows, err := conn.Query(`SELECT session_id, seq, kind, payload_json, created_at
			FROM thread_entries WHERE session_id=? AND seq>? ORDER BY seq ASC`, sessionID, afterSeq)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var e ThreadEntry
			var raw string
			if err := rows.Scan(&e.SessionID, &e.Seq, &e.Kind, &raw, &e.CreatedAt); err != nil {
				return err
			}
			_ = json.Unmarshal([]byte(raw), &e.Payload)
			if e.Payload == nil {
				e.Payload = map[string]any{}
			}
			out = append(out, e)
		}
		return rows.Err()
	})
	if out == nil {
		out = []ThreadEntry{}
	}
	return out, err
}

// History 读取 Bot 指定对话的线程历史与当前运行状态，支持 afterSeq 增量拉取。
func (s *ChatService) History(botID, chatID string, afterSeq int) (ChatHistoryResult, error) {
	bot, chat, err := s.resolveChat(botID, chatID)
	if err != nil {
		return ChatHistoryResult{}, err
	}
	entries, err := s.ListEntries(chat.SessionID, afterSeq)
	if err != nil {
		return ChatHistoryResult{}, err
	}
	s.mu.Lock()
	running := s.active[chat.ID] != nil
	s.mu.Unlock()
	return ChatHistoryResult{
		BotID:     bot.ID,
		ChatID:    chat.ID,
		SessionID: chat.SessionID,
		Running:   running,
		Entries:   entries,
	}, nil
}

// pickModel 返回 Bot 指定的模型；为空时交给执行器按 Agent 目录选择默认模型（native 取首个内置模型、CLI 取该引擎首项）。
func (s *ChatService) pickModel(bot Bot) string {
	return strings.TrimSpace(bot.Model)
}

// chatAgentID 按本次实际使用的模型推导执行通道：CLI 模型走对应本地 CLI 引擎，Gemini 走独立通道，
// 其余内置模型（含本机部署的本地模型）走 native；模型为空时沿用 Bot 默认 Agent。
func chatAgentID(botAgentID, modelID string) string {
	modelID = strings.TrimSpace(modelID)
	if modelID == "" {
		return botAgentID
	}
	if modelID == "gemini" || modelID == agents.GeminiID {
		return agents.GeminiID
	}
	if rest, ok := strings.CutPrefix(modelID, agents.CLIPrefix); ok {
		if idx := strings.Index(rest, ":"); idx > 0 {
			return agents.CLIPrefix + rest[:idx]
		}
		return botAgentID
	}
	return agents.NativeID
}

// chatModelOverride 读取单个 Bot 对话单独切换过的模型；未设置或查询失败时返回空字符串。
func (s *ChatService) chatModelOverride(botID, chatID string) string {
	if s == nil || s.db == nil || strings.TrimSpace(botID) == "" || strings.TrimSpace(chatID) == "" {
		return ""
	}
	var model string
	_ = s.db.WithSQL(func(conn *sql.DB) error {
		return conn.QueryRow(`SELECT model FROM bot_chats WHERE id=? AND bot_id=?`, chatID, botID).Scan(&model)
	})
	return strings.TrimSpace(model)
}

func (s *ChatService) updateSessionStatus(sessionID, status string) {
	if s == nil || s.db == nil {
		return
	}
	now := nowISO()
	_ = s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`UPDATE sessions SET status=?, updated_at=? WHERE id=?`, status, now, sessionID)
		return err
	})
}

func (s *ChatService) touchChat(chatID string) {
	if s == nil || s.db == nil {
		return
	}
	now := nowISO()
	_ = s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`UPDATE bot_chats SET updated_at=? WHERE id=?`, now, chatID)
		return err
	})
}

// Send 向 Bot 指定对话追加用户消息并启动异步流式执行（同一对话同时仅允许 1 个活跃运行）。
// images 为可选图片附件（每张含 MediaType 与 Base64），最多 4 张、单张不超过 3 MiB，仅视觉模型可用。
// SetChatModel 设置单个 Bot 对话后续消息使用的模型；空字符串表示恢复跟随 Bot 默认模型。
func (s *ChatService) SetChatModel(botID, chatID, modelID string) (BotChat, error) {
	bot, chat, err := s.resolveChat(botID, chatID)
	if err != nil {
		return BotChat{}, err
	}
	modelID = strings.TrimSpace(modelID)
	now := nowISO()
	sessionModel := modelID
	if sessionModel == "" {
		sessionModel = strings.TrimSpace(bot.Model)
	}
	sessionAgent := chatAgentID(bot.AgentID, modelID)
	if modelID == "" {
		sessionAgent = bot.AgentID
	}
	err = s.db.WithSQL(func(conn *sql.DB) error {
		tx, err := conn.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if _, err := tx.Exec(`UPDATE bot_chats SET model=?, updated_at=? WHERE id=? AND bot_id=?`, modelID, now, chat.ID, bot.ID); err != nil {
			return err
		}
		// 切换到另一执行通道（如从本地 CLI 切到内置本地模型）时重置外部 CLI 会话绑定，避免复用错误通道的会话。
		if _, err := tx.Exec(`UPDATE sessions SET
			external_session_id = CASE WHEN agent_id = ? THEN external_session_id ELSE '' END,
			external_agent_id = CASE WHEN agent_id = ? THEN external_agent_id ELSE '' END,
			agent_id = ?, model = ?, updated_at = ? WHERE id = ?`,
			sessionAgent, sessionAgent, sessionAgent, sessionModel, now, chat.SessionID); err != nil {
			return err
		}
		return tx.Commit()
	})
	if err != nil {
		return BotChat{}, err
	}
	chat.Model = modelID
	chat.UpdatedAt = now
	return chat, nil
}

func (s *ChatService) Send(botID, chatID, text string, images ...task.ImageInput) (ChatSendResult, error) {
	text = strings.TrimSpace(text)
	if text == "" && len(images) == 0 {
		return ChatSendResult{}, ErrEmptyPrompt
	}
	if s.runner == nil {
		return ChatSendResult{}, errors.New("当前引擎未启用模型执行")
	}
	bot, chat, err := s.resolveChat(botID, chatID)
	if err != nil {
		return ChatSendResult{}, err
	}
	if bot.Paused {
		return ChatSendResult{}, ErrBotPaused
	}
	metas, blobs, err := decodeChatImages(images)
	if err != nil {
		return ChatSendResult{}, err
	}
	chatModel := strings.TrimSpace(chat.Model)
	if chatModel == "" {
		chatModel = strings.TrimSpace(bot.Model)
	}
	if len(metas) > 0 && !s.modelSupportsImageID(chatAgentID(bot.AgentID, chatModel), chatModel) {
		return ChatSendResult{}, fmt.Errorf("%w：请为该 Bot 选择支持视觉的模型，或去掉图片只发送文字", ErrImageUnsupported)
	}

	s.mu.Lock()
	if s.active[chat.ID] != nil {
		s.mu.Unlock()
		return ChatSendResult{}, ErrChatBusy
	}
	runCtx, cancel := context.WithCancel(s.ctx)
	s.active[chat.ID] = &activeChatRun{cancel: cancel}
	s.mu.Unlock()

	payload := map[string]any{"text": text}
	if len(metas) > 0 {
		// 图片正文单独落库（kind=bot_image），线程条目只记录归属元数据，避免历史条目膨胀。
		stored, storeErr := s.storeChatImages(bot.ID, chat.ID, metas, blobs)
		if storeErr != nil {
			cancel()
			s.mu.Lock()
			delete(s.active, chat.ID)
			s.mu.Unlock()
			return ChatSendResult{}, storeErr
		}
		metas = stored
		payload["images"] = stored
	}
	userEntry, err := s.AppendEntry(chat.SessionID, "user", payload)
	if err != nil {
		cancel()
		s.mu.Lock()
		delete(s.active, chat.ID)
		s.mu.Unlock()
		s.discardChatImages(metas)
		return ChatSendResult{}, err
	}
	s.touchChat(chat.ID)
	s.updateSessionStatus(chat.SessionID, "running")

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		s.executeChat(runCtx, bot, chat)
	}()

	return ChatSendResult{
		BotID:     bot.ID,
		ChatID:    chat.ID,
		SessionID: chat.SessionID,
		UserEntry: userEntry,
		Status:    "running",
	}, nil
}

// decodeChatImages 校验并解码图片附件（PNG/JPEG/WebP/GIF，最多 4 张、单张不超过 3 MiB）。
func decodeChatImages(inputs []task.ImageInput) ([]task.Image, [][]byte, error) {
	if len(inputs) == 0 {
		return nil, nil, nil
	}
	if len(inputs) > task.MaxImages {
		return nil, nil, fmt.Errorf("%w：一条消息最多发送 %d 张图片", ErrInvalidImages, task.MaxImages)
	}
	metas := make([]task.Image, 0, len(inputs))
	blobs := make([][]byte, 0, len(inputs))
	for _, input := range inputs {
		switch input.MediaType {
		case "image/png", "image/jpeg", "image/webp", "image/gif":
		default:
			return nil, nil, fmt.Errorf("%w：仅支持 PNG、JPEG、WebP 和 GIF 图片", ErrInvalidImages)
		}
		if len(input.DataBase64) > base64.StdEncoding.EncodedLen(task.MaxImageBytes) {
			return nil, nil, fmt.Errorf("%w：单张图片最多 3 MiB", ErrInvalidImages)
		}
		data, err := base64.StdEncoding.Strict().DecodeString(input.DataBase64)
		if err != nil || len(data) == 0 || http.DetectContentType(data) != input.MediaType {
			return nil, nil, fmt.Errorf("%w：图片内容与类型不符或编码无效", ErrInvalidImages)
		}
		if len(data) > task.MaxImageBytes {
			return nil, nil, fmt.Errorf("%w：单张图片最多 3 MiB", ErrInvalidImages)
		}
		metas = append(metas, task.Image{MediaType: input.MediaType, SizeBytes: len(data)})
		blobs = append(blobs, data)
	}
	return metas, blobs, nil
}

// storeChatImages 保存图片正文与归属元数据，返回带 ID 的图片元数据（供线程条目记录）。
func (s *ChatService) storeChatImages(botID, chatID string, metas []task.Image, blobs [][]byte) ([]task.Image, error) {
	if s.db == nil || len(metas) != len(blobs) {
		return nil, errors.New("存储尚未就绪")
	}
	out := make([]task.Image, 0, len(metas))
	entries := make([]storage.Entry, 0, len(metas)*2)
	for i, meta := range metas {
		meta.ID = newID("bimg")
		metaJSON, err := json.Marshal(chatImageMeta{BotID: botID, ChatID: chatID, MediaType: meta.MediaType, SizeBytes: meta.SizeBytes})
		if err != nil {
			return nil, err
		}
		out = append(out, meta)
		entries = append(entries,
			storage.Entry{Kind: "bot_image", Key: meta.ID, Value: blobs[i]},
			storage.Entry{Kind: "bot_image_meta", Key: meta.ID, Value: metaJSON},
		)
	}
	if err := s.db.Save(entries...); err != nil {
		return nil, err
	}
	return out, nil
}

// discardChatImages 在条目写入失败时清理刚保存的图片记录，避免留下孤儿数据。
func (s *ChatService) discardChatImages(metas []task.Image) {
	if s == nil || s.db == nil || len(metas) == 0 {
		return
	}
	keys := make([]storage.Key, 0, len(metas)*2)
	for _, meta := range metas {
		if meta.ID == "" {
			continue
		}
		keys = append(keys,
			storage.Key{Kind: "bot_image", Key: meta.ID},
			storage.Key{Kind: "bot_image_meta", Key: meta.ID},
		)
	}
	if len(keys) > 0 {
		_ = s.db.Delete(keys...)
	}
}

// Image 按 Bot/对话归属校验并读取指定图片附件的 Base64 数据。
func (s *ChatService) Image(botID, chatID, imageID string) (task.ImageData, error) {
	if s == nil || s.db == nil {
		return task.ImageData{}, ErrImageNotFound
	}
	bot, chat, err := s.resolveChat(botID, chatID)
	if err != nil {
		return task.ImageData{}, err
	}
	raw, err := s.db.Read("bot_image_meta", imageID)
	if err != nil || len(raw) == 0 {
		return task.ImageData{}, ErrImageNotFound
	}
	var meta chatImageMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return task.ImageData{}, ErrImageNotFound
	}
	if meta.BotID != bot.ID || meta.ChatID != chat.ID {
		return task.ImageData{}, ErrImageNotFound
	}
	data, err := s.db.Read("bot_image", imageID)
	if err != nil || len(data) != meta.SizeBytes {
		return task.ImageData{}, errors.New("图片资料不可读取")
	}
	return task.ImageData{
		Image:      task.Image{ID: imageID, MediaType: meta.MediaType, SizeBytes: meta.SizeBytes},
		DataBase64: base64.StdEncoding.EncodeToString(data),
	}, nil
}

// payloadImageMetas 解析线程条目 payload 中保存的图片元数据（兼容内存 []task.Image 与 JSON 回读的 []any）。
func payloadImageMetas(raw any) []task.Image {
	if raw == nil {
		return nil
	}
	bytes, err := json.Marshal(raw)
	if err != nil {
		return nil
	}
	var metas []task.Image
	if err := json.Unmarshal(bytes, &metas); err != nil {
		return nil
	}
	out := make([]task.Image, 0, len(metas))
	for _, meta := range metas {
		if meta.ID != "" && meta.MediaType != "" && meta.SizeBytes > 0 {
			out = append(out, meta)
		}
	}
	return out
}

// modelSupportsImage 判断 Bot 当前实际使用的模型是否支持图像输入；CLI 与 Gemini Dock 不支持附件图片。
func (s *ChatService) modelSupportsImage(bot Bot) bool {
	return s.modelSupportsImageID(bot.AgentID, bot.Model)
}

func (s *ChatService) modelSupportsImageID(agentID, modelID string) bool {
	if s == nil || s.runner == nil {
		return false
	}
	modelID = strings.TrimSpace(modelID)
	models := s.runner.Models()
	// 按实际生效的模型判断：对话可能切到与 Bot 默认 Agent 不同通道的模型（如 CLI Bot 切到内置视觉模型）。
	if modelID != "" {
		for _, m := range models {
			if m.ID == modelID {
				if m.CLIEngineID != "" || m.GeminiDock {
					return false
				}
				return m.SupportsImage
			}
		}
	}
	if _, ok := agents.CLIEngineID(agents.NormalizeID(agentID, modelID)); ok {
		return false
	}
	if modelID == "" {
		// 与执行器一致：未指定模型时取首个内置（非 CLI、非独立 Gemini）模型。
		for _, m := range models {
			if m.CLIEngineID == "" && !m.GeminiDock {
				return m.SupportsImage
			}
		}
	}
	return false
}

// Cancel 取消 Bot 指定对话当前正在进行的流式生成。
func (s *ChatService) Cancel(botID, chatID string) (ChatCancelResult, error) {
	bot, chat, err := s.resolveChat(botID, chatID)
	if err != nil {
		return ChatCancelResult{}, err
	}
	s.mu.Lock()
	active := s.active[chat.ID]
	s.mu.Unlock()
	if active == nil {
		return ChatCancelResult{BotID: bot.ID, ChatID: chat.ID, Cancelled: false}, nil
	}
	active.cancel()
	return ChatCancelResult{BotID: bot.ID, ChatID: chat.ID, Cancelled: true}, nil
}

// buildTurns 读取线程条目并转换为传给模型执行器的轮次；withImages 为真时加载用户图片附件正文。
// 纯图片消息会补文字占位，使非视觉模型或 CLI 仍能感知用户曾发送图片。
func (s *ChatService) buildTurns(sessionID string, withImages bool) []task.Turn {
	entries, _ := s.ListEntries(sessionID, 0)
	turns := make([]task.Turn, 0, len(entries))
	for _, e := range entries {
		switch e.Kind {
		case "user":
			text, _ := e.Payload["text"].(string)
			text = strings.TrimSpace(text)
			metas := payloadImageMetas(e.Payload["images"])
			images := make([]task.ImageData, 0, len(metas))
			if withImages && s.db != nil {
				for _, meta := range metas {
					data, err := s.db.Read("bot_image", meta.ID)
					if err != nil || len(data) == 0 {
						continue
					}
					images = append(images, task.ImageData{Image: meta, DataBase64: base64.StdEncoding.EncodeToString(data)})
				}
			}
			if text == "" && len(metas) > 0 {
				text = fmt.Sprintf("（用户发送了 %d 张图片，请结合图片内容回复。）", len(metas))
			}
			if text != "" || len(images) > 0 {
				turns = append(turns, task.Turn{Role: "user", Text: text, Images: images})
			}
		case "assistant":
			if t, _ := e.Payload["text"].(string); strings.TrimSpace(t) != "" {
				turns = append(turns, task.Turn{Role: "assistant", Text: t})
			}
		case "work_result":
			title, _ := e.Payload["title"].(string)
			status, _ := e.Payload["status"].(string)
			summary, _ := e.Payload["summary"].(string)
			if summary != "" {
				turns = append(turns, task.Turn{
					Role: "assistant",
					Text: fmt.Sprintf("[工作会话完成 · %s（%s）]\n%s", title, status, summary),
				})
			}
		}
	}
	return turns
}

func (s *ChatService) executeChat(ctx context.Context, bot Bot, chat BotChat) {
	defer func() {
		s.mu.Lock()
		delete(s.active, chat.ID)
		s.mu.Unlock()
		s.updateSessionStatus(chat.SessionID, "idle")
	}()

	// 定时任务触发时可对本次运行收窄权限、覆盖智能体/模型、绑定项目并限制时长。
	s.mu.Lock()
	opts := RoutineRunOptions{}
	if run := s.active[chat.ID]; run != nil {
		opts = run.opts
	}
	s.mu.Unlock()

	taskKey := "bot:" + bot.ID

	wsPath := filepath.Join(s.db.ProfileDir(), "bot-workspaces", bot.ID, chat.ID)
	approvalProject := ""
	if opts.ProjectNone {
		// 「无项目」任务不进入任何项目或 Bot 默认工作区，单独落到空白临时空间。
		wsPath = filepath.Join(s.db.ProfileDir(), "routine-scratch", bot.ID, chat.ID)
	} else if project := strings.TrimSpace(opts.ProjectPath); project != "" {
		wsPath = project
		approvalProject = project
	}
	if agentID := strings.TrimSpace(opts.AgentID); agentID != "" {
		bot.AgentID = agentID
		if strings.TrimSpace(opts.ModelID) == "" {
			// 覆盖 Agent 后清空原模型，由执行器按新 Agent 选择默认模型。
			bot.Model = ""
		}
	}
	modelID := s.pickModel(bot)
	// 单个对话单独切换过模型时优先使用该对话的模型；定时任务等显式覆盖仍拥有最高优先级。
	if override := strings.TrimSpace(chat.Model); override != "" {
		modelID = override
	}
	if override := strings.TrimSpace(opts.ModelID); override != "" {
		modelID = override
	}
	// 对话单独切换过模型时按实际模型选择执行通道：本地 CLI Bot 的对话可切到本机内置模型，下一条消息改由内置模型循环执行。
	runAgentID := chatAgentID(bot.AgentID, modelID)
	effort := bot.Effort
	if override := strings.TrimSpace(opts.Effort); override != "" {
		effort = override
	}
	// 历史轮次在当前模型支持视觉时附带用户图片；非视觉模型或 CLI 只保留文字占位。
	turns := s.buildTurns(chat.SessionID, s.modelSupportsImageID(runAgentID, modelID))
	// 对话权限以 Bot 的默认对话权限为准：旧对话创建时快照的 level 不覆盖已放开的权限。
	planOnly := bot.ChatLevel == "read" || opts.PlanOnly
	approver := s.BuildApprover(bot, chat.SessionID, chat.ID, approvalProject, planOnly)
	if opts.DenyCommands {
		base := approver
		approver = func(ctx context.Context, req task.ApprovalRequest) (bool, error) {
			category := strings.ToLower(strings.TrimSpace(req.Category))
			tool := strings.ToLower(strings.TrimSpace(req.Tool))
			if category == "command" || tool == "run_command" || category == "ssh_exec" || strings.HasPrefix(tool, "ssh_") {
				return false, fmt.Errorf("%w：定时任务权限为「编辑项目」，不允许执行命令", ErrApprovalNeeded)
			}
			return base(ctx, req)
		}
	}
	// 定时任务的额外可读文件夹：读取工作区外但位于这些目录内的文件时直接放行，不再逐次询问。
	if len(opts.ExtraReadDirs) > 0 {
		base := approver
		extraDirs := append([]string(nil), opts.ExtraReadDirs...)
		approver = func(ctx context.Context, req task.ApprovalRequest) (bool, error) {
			if strings.EqualFold(strings.TrimSpace(req.Category), "local_read") {
				target := strings.TrimSpace(req.Target)
				if target != "" {
					for _, dir := range extraDirs {
						if routinePathInside(target, dir) {
							_, _ = s.AppendEntry(chat.SessionID, "system", map[string]any{
								"autoApproved": true,
								"tool":         req.Tool,
								"action":       req.Action,
								"target":       req.Target,
								"text":         fmt.Sprintf("已按定时任务额外可读文件夹自动批准（%s）：%s", req.Tool, dir),
							})
							return true, nil
						}
					}
				}
			}
			return base(ctx, req)
		}
	}
	// 定时任务开启「无人值守操作浏览器」后，自动批准页面读取与打开/点击/输入等常规操作；
	// 脚本 eval 仍需人工确认，避免无人值守时执行任意页面脚本。
	if opts.UnattendedBrowser {
		base := approver
		approver = func(ctx context.Context, req task.ApprovalRequest) (bool, error) {
			if unattendedBrowserAllowed(req) {
				_, _ = s.AppendEntry(chat.SessionID, "system", map[string]any{
					"autoApproved": true,
					"tool":         req.Tool,
					"action":       req.Action,
					"target":       req.Target,
					"text":         fmt.Sprintf("已按定时任务「无人值守操作浏览器」自动批准（%s）：%s", req.Tool, req.Action),
				})
				return true, nil
			}
			return base(ctx, req)
		}
	}
	input := task.RunInput{
		ID:                 newID("brun"),
		BotID:              bot.ID,
		BotChatID:          chat.ID,
		BotName:            bot.Name,
		AgentID:            runAgentID,
		SessionID:          chat.SessionID,
		RoleMD:             s.BuildRoleWithMemory(bot, ""),
		Scenario:           "reply",
		ModelID:            modelID,
		ReasoningEffort:    effort,
		PlanOnly:           planOnly,
		RequireApproval:    true,
		WorkspacePath:      wsPath,
		DisableSubSessions: opts.DisableSubSessions,
		NetworkDisabled:    opts.NetworkDisabled,
		Turns:              turns,
		Approve:            approver,
		SSHTool:            s.BuildSSHTool(bot, chat.SessionID, approver, planOnly),
		OnStartWork: func(wCtx context.Context, req task.StartWorkRequest) (task.StartWorkResult, error) {
			return s.StartWork(wCtx, bot.ID, chat.ID, req, nil)
		},
		OnHandoffToBot: func(hCtx context.Context, req task.HandoffRequest) (task.HandoffResult, error) {
			return s.HandoffToBot(hCtx, bot, chat.ID, nil, req)
		},
	}

	var buf strings.Builder
	err := s.runner.Run(ctx, input, func(u task.Update) {
		switch {
		case u.Text != "":
			buf.WriteString(u.Text)
			s.emit(taskKey, "bot.chat.delta", map[string]any{
				"botId":     bot.ID,
				"chatId":    chat.ID,
				"sessionId": chat.SessionID,
				"text":      u.Text,
			})
		case u.ToolName != "":
			s.emit(taskKey, "bot.chat.tool", map[string]any{
				"botId":     bot.ID,
				"chatId":    chat.ID,
				"sessionId": chat.SessionID,
				"name":      u.ToolName,
				"status":    u.ToolStatus,
				"detail":    u.ToolDetail,
				"output":    u.ToolOutput,
			})
			if u.ToolStatus == "completed" || u.ToolStatus == "failed" {
				_, _ = s.AppendEntry(chat.SessionID, "tool", map[string]any{
					"name":   u.ToolName,
					"status": u.ToolStatus,
					"detail": u.ToolDetail,
					"output": truncateRunes(u.ToolOutput, 1200),
				})
			}
		}
	})

	s.touchChat(chat.ID)
	switch {
	case ctx.Err() != nil:
		var saved *ThreadEntry
		if partial := strings.TrimSpace(buf.String()); partial != "" {
			if e, aErr := s.AppendEntry(chat.SessionID, "assistant", map[string]any{
				"text":      partial,
				"partial":   true,
				"cancelled": true,
			}); aErr == nil {
				saved = &e
			}
		}
		s.emit(taskKey, "bot.chat.done", map[string]any{
			"botId":     bot.ID,
			"chatId":    chat.ID,
			"sessionId": chat.SessionID,
			"status":    "cancelled",
			"entry":     saved,
		})
	case err != nil:
		msg := err.Error()
		var pe *task.Error
		if errors.As(err, &pe) && pe.Message != "" {
			msg = pe.Message
		}
		if partial := strings.TrimSpace(buf.String()); partial != "" {
			_, _ = s.AppendEntry(chat.SessionID, "assistant", map[string]any{
				"text":    partial,
				"partial": true,
			})
		}
		sysEntry, _ := s.AppendEntry(chat.SessionID, "system", map[string]any{
			"error": msg,
			"text":  msg,
		})
		s.emit(taskKey, "bot.chat.error", map[string]any{
			"botId":     bot.ID,
			"chatId":    chat.ID,
			"sessionId": chat.SessionID,
			"error":     msg,
			"entry":     sysEntry,
		})
	default:
		text := strings.TrimSpace(buf.String())
		var saved *ThreadEntry
		if text != "" {
			if e, aErr := s.AppendEntry(chat.SessionID, "assistant", map[string]any{
				"text": text,
			}); aErr == nil {
				saved = &e
			}
		}
		s.emit(taskKey, "bot.chat.done", map[string]any{
			"botId":     bot.ID,
			"chatId":    chat.ID,
			"sessionId": chat.SessionID,
			"status":    "completed",
			"entry":     saved,
		})
	}
}

func grantRank(level string) int {
	switch strings.ToLower(strings.TrimSpace(level)) {
	case "write":
		return 1
	case "commands":
		return 2
	case "full":
		return 3
	default:
		return 0
	}
}

func resolveRealPath(p string) (string, error) {
	p = strings.TrimSpace(p)
	if p == "" {
		return "", errors.New("项目路径不能为空")
	}
	if strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			p = filepath.Join(home, p[2:])
		}
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	if real, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(real), nil
	}
	return filepath.Clean(abs), nil
}

// routinePathInside 判断 target 是否位于 dir 之内（含自身），用于定时任务额外可读文件夹自动放行。
func routinePathInside(target, dir string) bool {
	target = strings.TrimSpace(target)
	dir = strings.TrimSpace(dir)
	if target == "" || dir == "" {
		return false
	}
	absTarget, err := filepath.Abs(target)
	if err != nil {
		return false
	}
	absDir, err := filepath.Abs(dir)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(absDir, absTarget)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

// CheckWorkGrant 校验 Bot 的 grants 是否允许在 projectPath 启动工作会话（必须为 write/commands/full）。
func CheckWorkGrant(bot Bot, projectPath string) (canonicalPath string, matchedLevel string, err error) {
	canon, err := resolveRealPath(projectPath)
	if err != nil {
		return "", "", fmt.Errorf("%w: %v", ErrGrantDenied, err)
	}
	bestRank := 0
	bestLevel := ""
	for _, g := range bot.Grants {
		rank := grantRank(g.Level)
		if rank == 0 {
			continue
		}
		matched := false
		switch strings.ToLower(strings.TrimSpace(g.Kind)) {
		case "computer":
			t := strings.ToLower(strings.TrimSpace(g.Target))
			if t == "" || t == "local" || t == "*" {
				matched = true
			}
		case "project":
			if gCanon, gErr := resolveRealPath(g.Target); gErr == nil {
				if canon == gCanon || strings.HasPrefix(canon, gCanon+string(filepath.Separator)) {
					matched = true
				}
			}
		case "folder":
			if gCanon, gErr := resolveRealPath(g.Target); gErr == nil {
				if canon == gCanon || strings.HasPrefix(canon, gCanon+string(filepath.Separator)) {
					matched = true
				}
			}
		}
		if matched && rank > bestRank {
			bestRank = rank
			bestLevel = strings.ToLower(strings.TrimSpace(g.Level))
		}
	}
	if bestRank == 0 {
		return "", "", fmt.Errorf("%w：路径 %s 未命中任何 write/commands/full 授权", ErrGrantDenied, canon)
	}
	return canon, bestLevel, nil
}

// StartWork 校验权限后创建 bot_work + sessions(kind='bot_work') 并在后台执行工作会话，完成后回写摘要。
func (s *ChatService) StartWork(
	_ context.Context,
	botID, chatID string,
	req task.StartWorkRequest,
	onComplete func(BotWork),
) (task.StartWorkResult, error) {
	if s == nil || s.store == nil || s.db == nil || s.runner == nil {
		return task.StartWorkResult{}, errors.New("Bot 工作服务尚未就绪")
	}
	bot, err := s.store.Get(botID)
	if err != nil {
		return task.StartWorkResult{}, err
	}
	if bot.Paused {
		return task.StartWorkResult{}, ErrBotPaused
	}
	req.Title = strings.TrimSpace(req.Title)
	req.Prompt = strings.TrimSpace(req.Prompt)
	if req.Prompt == "" {
		return task.StartWorkResult{}, errors.New("start_work 缺少 prompt")
	}
	if req.Title == "" {
		req.Title = truncateRunes(req.Prompt, 36)
	}
	if err := s.CheckWorkLimits(bot); err != nil {
		return task.StartWorkResult{}, err
	}
	canonPath, level, err := CheckWorkGrant(bot, req.ProjectPath)
	if err != nil {
		return task.StartWorkResult{}, err
	}
	visibility := strings.TrimSpace(req.Visibility)
	if visibility != "private" {
		visibility = "project"
	}
	now := nowISO()
	workID := newID("bwork")
	sessionID := newID("sess")
	modelID := s.pickModel(bot)
	if override := s.chatModelOverride(bot.ID, chatID); override != "" {
		modelID = override
	}
	// 工作会话跟随所在对话的实际模型与执行通道。
	runAgentID := chatAgentID(bot.AgentID, modelID)
	runBot := bot
	runBot.AgentID = runAgentID
	wtInt := 0
	if req.Worktree {
		wtInt = 1
	}

	err = s.db.WithSQL(func(conn *sql.DB) error {
		tx, err := conn.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if _, err := tx.Exec(`INSERT INTO sessions (
			id, kind, origin, project_path, agent_id, model, effort, mode, title, status, bot_id, bot_chat_id, created_at, updated_at
		) VALUES (?, 'bot_work', 'bot_work', ?, ?, ?, ?, 'work', ?, 'running', ?, ?, ?, ?)`,
			sessionID, canonPath, runAgentID, modelID, bot.Effort, req.Title, bot.ID, chatID, now, now); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO bot_work (
			id, bot_id, chat_id, title, prompt, project_path, session_id, visibility, level, worktree, status, summary, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', '', ?, ?)`,
			workID, bot.ID, chatID, req.Title, req.Prompt, canonPath, sessionID, visibility, level, wtInt, now, now); err != nil {
			return err
		}
		return tx.Commit()
	})
	if err != nil {
		return task.StartWorkResult{}, err
	}

	_, _ = s.AppendEntry(sessionID, "user", map[string]any{
		"title":       req.Title,
		"text":        req.Prompt,
		"projectPath": canonPath,
	})

	work := BotWork{
		ID:          workID,
		BotID:       bot.ID,
		ChatID:      chatID,
		Title:       req.Title,
		Prompt:      req.Prompt,
		ProjectPath: &canonPath,
		SessionID:   sessionID,
		Visibility:  visibility,
		Level:       level,
		Worktree:    req.Worktree,
		Status:      "running",
		CreatedAt:   now,
		UpdatedAt:   now,
	}
	s.emit("bot:"+bot.ID, "bot.work.updated", work)

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		s.executeWork(runBot, work, modelID, onComplete)
	}()

	return task.StartWorkResult{
		WorkID:    workID,
		SessionID: sessionID,
		Status:    "running",
	}, nil
}

func (s *ChatService) executeWork(bot Bot, work BotWork, modelID string, onComplete func(BotWork)) {
	projPath := ""
	if work.ProjectPath != nil {
		projPath = *work.ProjectPath
	}
	proj := &task.Project{
		ID:   newID("wproj"),
		Name: filepath.Base(projPath),
		Path: projPath,
	}
	if wr, ok := s.runner.(task.WorkspaceRunner); ok && projPath != "" {
		if canonical, key, err := wr.ResolveProject(projPath); err == nil {
			proj.Path = canonical
			proj.DirectoryKey = key
		}
	}

	workCtx := s.ctx
	var cancelTimeout context.CancelFunc
	if timeout := WorkTimeout(bot); timeout > 0 {
		workCtx, cancelTimeout = context.WithTimeout(s.ctx, timeout)
		defer cancelTimeout()
	}
	approver := s.BuildApprover(bot, work.SessionID, work.ChatID, projPath, false)
	input := task.RunInput{
		ID:              newID("bworkrun"),
		BotID:           bot.ID,
		BotChatID:       work.ChatID,
		BotName:         bot.Name,
		AgentID:         bot.AgentID,
		SessionID:       work.SessionID,
		RoleMD:          s.BuildRoleWithMemory(bot, projPath),
		Scenario:        "reply",
		ModelID:         modelID,
		ReasoningEffort: bot.Effort,
		PlanOnly:        false,
		RequireApproval: true,
		Project:         proj,
		Turns:           []task.Turn{{Role: "user", Text: work.Prompt}},
		Approve:         approver,
		SSHTool:         s.BuildSSHTool(bot, work.SessionID, approver, false),
		OnHandoffToBot: func(hCtx context.Context, req task.HandoffRequest) (task.HandoffResult, error) {
			return s.HandoffToBot(hCtx, bot, work.ChatID, nil, req)
		},
	}

	var buf strings.Builder
	err := s.runner.Run(workCtx, input, func(u task.Update) {
		switch {
		case u.Text != "":
			buf.WriteString(u.Text)
		case u.ToolName != "":
			if u.ToolStatus == "completed" || u.ToolStatus == "failed" {
				_, _ = s.AppendEntry(work.SessionID, "tool", map[string]any{
					"name":   u.ToolName,
					"status": u.ToolStatus,
					"detail": u.ToolDetail,
					"output": truncateRunes(u.ToolOutput, 1200),
				})
			}
		}
	})

	finalStatus := "done"
	sessStatus := "idle"
	summary := strings.TrimSpace(buf.String())
	if s.ctx.Err() != nil {
		finalStatus = "cancelled"
		if summary == "" {
			summary = "工作会话已取消。"
		}
	} else if errors.Is(workCtx.Err(), context.DeadlineExceeded) {
		finalStatus = "failed"
		sessStatus = "failed"
		timeoutMsg := fmt.Sprintf("工作会话超过单次时长上限（%d 分钟），已自动取消。", *bot.Limits.TimeLimitMinutes)
		if summary != "" {
			summary = summary + "\n\n" + timeoutMsg
		} else {
			summary = timeoutMsg
		}
	} else if err != nil {
		finalStatus = "failed"
		sessStatus = "failed"
		msg := err.Error()
		var pe *task.Error
		if errors.As(err, &pe) && pe.Message != "" {
			msg = pe.Message
		}
		if summary != "" {
			summary = summary + "\n\n错误：" + msg
		} else {
			summary = "执行失败：" + msg
		}
	} else if summary == "" {
		summary = "工作会话已完成（无文本输出）。"
	}

	_, _ = s.AppendEntry(work.SessionID, "assistant", map[string]any{
		"text":   summary,
		"status": finalStatus,
	})

	shortSummary := truncateRunes(summary, 600)
	now := nowISO()
	work.Status = finalStatus
	work.Summary = shortSummary
	work.UpdatedAt = now
	_ = s.db.WithSQL(func(conn *sql.DB) error {
		_, _ = conn.Exec(`UPDATE bot_work SET status=?, summary=?, updated_at=? WHERE id=?`,
			work.Status, work.Summary, now, work.ID)
		_, _ = conn.Exec(`UPDATE sessions SET status=?, updated_at=? WHERE id=?`,
			sessStatus, now, work.SessionID)
		return nil
	})

	s.RecordAutoWorkMemory(bot, work)
	s.emit("bot:"+bot.ID, "bot.work.updated", work)

	if onComplete != nil {
		onComplete(work)
		return
	}
	if work.ChatID != "" {
		if _, chat, cErr := s.resolveChat(bot.ID, work.ChatID); cErr == nil {
			entry, aErr := s.AppendEntry(chat.SessionID, "work_result", map[string]any{
				"workId":      work.ID,
				"sessionId":   work.SessionID,
				"title":       work.Title,
				"projectPath": projPath,
				"status":      work.Status,
				"summary":     work.Summary,
			})
			if aErr == nil {
				s.emit("bot:"+bot.ID, "bot.chat.work_result", map[string]any{
					"botId":     bot.ID,
					"chatId":    chat.ID,
					"sessionId": chat.SessionID,
					"entry":     entry,
					"work":      work,
				})
			}
		}
	}
}

// ListSessions 查询 sessions 表（支持按 kind、projectPath 过滤），并关联 Bot 头像与名称。
func (s *ChatService) ListSessions(kind, projectPath string) ([]SessionRecord, error) {
	if s == nil || s.db == nil {
		return []SessionRecord{}, nil
	}
	var out []SessionRecord
	err := s.db.WithSQL(func(conn *sql.DB) error {
		query := `SELECT s.id, s.kind, s.origin, s.project_path, s.agent_id, s.model, s.effort,
			s.mode, s.title, s.status, s.bot_id, s.bot_chat_id, s.created_at, s.updated_at,
			COALESCE(b.name, ''), COALESCE(b.avatar_json, ''),
			COALESCE(w.id, ''), COALESCE(w.status, ''), COALESCE(w.summary, '')
			FROM sessions s
			LEFT JOIN bots b ON b.id = s.bot_id
			LEFT JOIN bot_work w ON w.session_id = s.id
			WHERE s.archived_at IS NULL`
		var args []any
		if strings.TrimSpace(kind) != "" {
			query += ` AND s.kind = ?`
			args = append(args, strings.TrimSpace(kind))
		} else {
			// 未指定类型时默认排除工作流步骤内部会话，避免混入普通/ Bot 会话列表。
			query += ` AND s.kind <> 'task_step'`
		}
		if strings.TrimSpace(projectPath) != "" {
			canon, cErr := resolveRealPath(projectPath)
			if cErr == nil {
				query += ` AND (s.project_path = ? OR s.project_path = ?)`
				args = append(args, strings.TrimSpace(projectPath), canon)
			} else {
				query += ` AND s.project_path = ?`
				args = append(args, strings.TrimSpace(projectPath))
			}
		}
		query += ` ORDER BY s.updated_at DESC LIMIT 200`
		rows, err := conn.Query(query, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var r SessionRecord
			var avatarJSON string
			if err := rows.Scan(
				&r.ID, &r.Kind, &r.Origin, &r.ProjectPath, &r.AgentID, &r.Model, &r.Effort,
				&r.Mode, &r.Title, &r.Status, &r.BotID, &r.BotChatID, &r.CreatedAt, &r.UpdatedAt,
				&r.BotName, &avatarJSON, &r.WorkID, &r.WorkStatus, &r.WorkSummary,
			); err != nil {
				return err
			}
			if avatarJSON != "" && avatarJSON != "{}" {
				var av Avatar
				if json.Unmarshal([]byte(avatarJSON), &av) == nil && av.Kind != "" {
					r.BotAvatar = &av
				}
			}
			out = append(out, r)
		}
		return rows.Err()
	})
	if out == nil {
		out = []SessionRecord{}
	}
	return out, err
}

// GetSession 返回指定会话的元数据、完整 thread_entries 及关联的 BotWork（若存在）。
func (s *ChatService) GetSession(id string) (SessionDetail, error) {
	if s == nil || s.db == nil {
		return SessionDetail{}, ErrNotFound
	}
	var rec SessionRecord
	var avatarJSON string
	err := s.db.WithSQL(func(conn *sql.DB) error {
		err := conn.QueryRow(`SELECT s.id, s.kind, s.origin, s.project_path, s.agent_id, s.model, s.effort,
			s.mode, s.title, s.status, s.bot_id, s.bot_chat_id, s.created_at, s.updated_at,
			COALESCE(b.name, ''), COALESCE(b.avatar_json, ''),
			COALESCE(w.id, ''), COALESCE(w.status, ''), COALESCE(w.summary, '')
			FROM sessions s
			LEFT JOIN bots b ON b.id = s.bot_id
			LEFT JOIN bot_work w ON w.session_id = s.id
			WHERE s.id = ?`, id).
			Scan(
				&rec.ID, &rec.Kind, &rec.Origin, &rec.ProjectPath, &rec.AgentID, &rec.Model, &rec.Effort,
				&rec.Mode, &rec.Title, &rec.Status, &rec.BotID, &rec.BotChatID, &rec.CreatedAt, &rec.UpdatedAt,
				&rec.BotName, &avatarJSON, &rec.WorkID, &rec.WorkStatus, &rec.WorkSummary,
			)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		return err
	})
	if err != nil {
		return SessionDetail{}, err
	}
	if avatarJSON != "" && avatarJSON != "{}" {
		var av Avatar
		if json.Unmarshal([]byte(avatarJSON), &av) == nil && av.Kind != "" {
			rec.BotAvatar = &av
		}
	}
	entries, err := s.ListEntries(rec.ID, 0)
	if err != nil {
		return SessionDetail{}, err
	}
	var work *BotWork
	if rec.WorkID != "" {
		_ = s.db.WithSQL(func(conn *sql.DB) error {
			var w BotWork
			var wt int
			err := conn.QueryRow(`SELECT id, bot_id, chat_id, title, prompt, project_path, session_id,
				visibility, level, worktree, status, parent_work_id, summary, created_at, updated_at
				FROM bot_work WHERE id=?`, rec.WorkID).
				Scan(&w.ID, &w.BotID, &w.ChatID, &w.Title, &w.Prompt, &w.ProjectPath, &w.SessionID,
					&w.Visibility, &w.Level, &wt, &w.Status, &w.ParentWorkID, &w.Summary, &w.CreatedAt, &w.UpdatedAt)
			if err == nil {
				w.Worktree = wt != 0
				work = &w
			}
			return nil
		})
	}
	return SessionDetail{Session: rec, Entries: entries, Work: work}, nil
}

// LookupBot 实现 task.BotLookup，按 "bot:<id>" 或原始 Bot ID 查询新版 Bot 信息并绑定群聊 start_work 回调。
func (s *ChatService) LookupBot(id string) (*task.BotProfile, bool) {
	if s == nil || s.store == nil {
		return nil, false
	}
	rawID := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(id), "bot:"))
	if rawID == "" {
		return nil, false
	}
	bot, err := s.store.Get(rawID)
	if err != nil {
		return nil, false
	}
	modelID := s.pickModel(bot)
	avatar := bot.Avatar
	return &task.BotProfile{
		ID:      bot.ID,
		Handle:  bot.Handle,
		Name:    bot.Name,
		ModelID: modelID,
		Effort:  bot.Effort,
		RoleMD:  bot.RoleMD,
		Avatar:  avatar,
		Paused:  bot.Paused,
		StartWork: func(ctx context.Context, req task.StartWorkRequest, onDone func(title, status, summary string)) (task.StartWorkResult, error) {
			var cb func(BotWork)
			if onDone != nil {
				cb = func(w BotWork) {
					onDone(w.Title, w.Status, w.Summary)
				}
			}
			return s.StartWork(ctx, bot.ID, "", req, cb)
		},
	}, true
}

func truncateRunes(s string, maxLen int) string {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) <= maxLen {
		return s
	}
	r := []rune(s)
	return string(r[:maxLen]) + "…"
}
