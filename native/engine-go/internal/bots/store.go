// Bot 领域模型与 SQLite CRUD 存储：管理 Bot、BotChat、BotWork 与 BotMemory，校验 handle 与长度约束。
package bots

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/agents"
	"xingzhou-agent/native/engine-go/internal/storage"
)

// HandlePattern 约束 @handle 格式：小写字母或数字开头，长度 1–32。
var HandlePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

const (
	MaxNameRunes   = 60
	MaxRoleMDRunes = 20000
)

var (
	ErrNotFound       = errors.New("未找到指定的 Bot")
	ErrInvalidHandle  = errors.New("handle 必须以小写字母或数字开头，仅含小写字母、数字、下划线或短横线，长度 1–32")
	ErrHandleConflict = errors.New("该 @handle 已被其他 Bot 使用")
	ErrInvalidName    = errors.New("名称不能为空且不超过 60 字")
	ErrRoleMDTooLong  = errors.New("ROLE.md 不能超过 20000 字符")
	ErrInvalidMemory  = errors.New("记忆内容不能为空")
)

// Grant 表示单个资源授权项；本地级别 read|write|commands|full，SSH 级别 read|exec。
type Grant struct {
	Kind       string `json:"kind"` // project | folder | computer | ssh | mcp_tool
	Target     string `json:"target"`
	Label      string `json:"label,omitempty"`
	Level      string `json:"level"` // read | write | commands | full | exec
	Production bool   `json:"production,omitempty"`
}

// Limits 为可选运行时限额，null 表示不限。
type Limits struct {
	MaxConcurrent       *int `json:"maxConcurrent"`
	MaxDaily            *int `json:"maxDaily"`
	TimeLimitMinutes    *int `json:"timeLimitMinutes"`
	MaxUnattendedRounds *int `json:"maxUnattendedRounds"`
}

// Collab 控制 Bot 间协作与交接策略。
type Collab struct {
	AcceptHandoffs bool     `json:"acceptHandoffs"`
	Private        bool     `json:"private"`
	Exceptions     []string `json:"exceptions"`
}

// Avatar 描述 Bot 头像（preset / monogram / upload）。
type Avatar struct {
	Kind     string `json:"kind"` // preset | monogram | upload
	PresetID string `json:"presetId,omitempty"`
	Color    string `json:"color,omitempty"`
	Text     string `json:"text,omitempty"`
	DataURL  string `json:"dataUrl,omitempty"`
}

// Bot 为最终版统一 Bot 记录（不区分 API 与 CLI，统一通过 agentId/model 选择后端）。
type Bot struct {
	ID                 string  `json:"id"`
	Handle             string  `json:"handle"`
	Name               string  `json:"name"`
	Description        string  `json:"description"`
	Avatar             Avatar  `json:"avatar"`
	AgentID            string  `json:"agentId"`
	Model              string  `json:"model"`
	Effort             string  `json:"effort"`
	RoleMD             string  `json:"roleMd"`
	Grants             []Grant `json:"grants"`
	Limits             Limits  `json:"limits"`
	ChatLevel          string  `json:"chatLevel"`
	Collab             Collab  `json:"collab"`
	Paused             bool    `json:"paused"`
	MainSessionID      string  `json:"mainSessionId"`
	DefaultChatID      string  `json:"defaultChatId"`
	ShowWorkInProjects bool    `json:"showWorkInProjects"`
	CreatedAt          string  `json:"createdAt"`
	UpdatedAt          string  `json:"updatedAt"`
}

// BotChat 表示 Bot 下的单个对话线程（main / user / channel）。
type BotChat struct {
	ID        string `json:"id"`
	BotID     string `json:"botId"`
	Kind      string `json:"kind"`
	SessionID string `json:"sessionId"`
	Title     string `json:"title"`
	Archived  bool   `json:"archived"`
	Level     string `json:"level"`
	Model     string `json:"model,omitempty"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

// BotWork 表示 Bot 派发到项目的工作会话记录。
type BotWork struct {
	ID           string  `json:"id"`
	BotID        string  `json:"botId"`
	ChatID       string  `json:"chatId"`
	Title        string  `json:"title"`
	Prompt       string  `json:"prompt"`
	ProjectPath  *string `json:"projectPath,omitempty"`
	SessionID    string  `json:"sessionId"`
	Visibility   string  `json:"visibility"`
	Level        string  `json:"level"`
	Worktree     bool    `json:"worktree"`
	Status       string  `json:"status"`
	ParentWorkID *string `json:"parentWorkId,omitempty"`
	Summary      string  `json:"summary"`
	CreatedAt    string  `json:"createdAt"`
	UpdatedAt    string  `json:"updatedAt"`
}

// BotMemory 为 Bot 持久记忆（global 或 project 作用域）。
type BotMemory struct {
	ID          string  `json:"id"`
	BotID       string  `json:"botId"`
	Scope       string  `json:"scope"`
	ProjectPath *string `json:"projectPath,omitempty"`
	Kind        string  `json:"kind"` // preference | correction | fact
	Text        string  `json:"text"`
	Source      string  `json:"source"`
	CreatedAt   string  `json:"createdAt"`
}

// CreateInput 新建 Bot 参数。
type CreateInput struct {
	Handle             string  `json:"handle"`
	Name               string  `json:"name"`
	Avatar             Avatar  `json:"avatar"`
	AgentID            string  `json:"agentId"`
	Model              string  `json:"model"`
	Effort             string  `json:"effort"`
	RoleMD             string  `json:"roleMd"`
	Grants             []Grant `json:"grants"`
	ChatLevel          string  `json:"chatLevel"`
	ShowWorkInProjects *bool   `json:"showWorkInProjects"`
}

// UpdateInput 更新 Bot 参数（指针字段为可选局部更新）。
type UpdateInput struct {
	ID                 string   `json:"id"`
	Handle             *string  `json:"handle,omitempty"`
	Name               *string  `json:"name,omitempty"`
	Description        *string  `json:"description,omitempty"`
	Avatar             *Avatar  `json:"avatar,omitempty"`
	AgentID            *string  `json:"agentId,omitempty"`
	Model              *string  `json:"model,omitempty"`
	Effort             *string  `json:"effort,omitempty"`
	RoleMD             *string  `json:"roleMd,omitempty"`
	Grants             *[]Grant `json:"grants,omitempty"`
	Limits             *Limits  `json:"limits,omitempty"`
	ChatLevel          *string  `json:"chatLevel,omitempty"`
	Collab             *Collab  `json:"collab,omitempty"`
	Paused             *bool    `json:"paused,omitempty"`
	ShowWorkInProjects *bool    `json:"showWorkInProjects,omitempty"`
}

// Store 基于 SQLite v2 关系表提供 Bot 领域 CRUD。
type Store struct {
	db *storage.DB
}

// NewStore 创建绑定 SQLite 的 Bot 存储实例。
func NewStore(db *storage.DB) *Store { return &Store{db: db} }

func newID(prefix string) string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("%s_%s", prefix, hex.EncodeToString(b[:]))
}

func nowISO() string { return time.Now().UTC().Format(time.RFC3339) }

// FirstLineDescription 取 ROLE.md 首行非空文本（去掉 Markdown 标题前缀）作为默认简介。
func FirstLineDescription(roleMD string) string {
	for _, line := range strings.Split(roleMD, "\n") {
		trimmed := strings.TrimSpace(strings.TrimLeft(strings.TrimSpace(line), "#"))
		if trimmed != "" {
			if utf8.RuneCountInString(trimmed) > 160 {
				runes := []rune(trimmed)
				return string(runes[:160])
			}
			return trimmed
		}
	}
	return ""
}

func defaultCollab(c Collab) Collab {
	if c.Exceptions == nil {
		c.Exceptions = []string{}
	}
	return c
}

func marshalOr(v any, fallback string) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return fallback
	}
	return string(raw)
}

func isUniqueConstraint(err error) bool {
	return err != nil && strings.Contains(strings.ToLower(err.Error()), "unique")
}

func validateNameHandleRole(name, handle, roleMD string) error {
	name = strings.TrimSpace(name)
	if name == "" || utf8.RuneCountInString(name) > MaxNameRunes {
		return ErrInvalidName
	}
	if !HandlePattern.MatchString(handle) {
		return ErrInvalidHandle
	}
	if utf8.RuneCountInString(roleMD) > MaxRoleMDRunes {
		return ErrRoleMDTooLong
	}
	return nil
}

// List 返回全部 Bot（按创建时间升序）。
func (s *Store) List() ([]Bot, error) {
	if s == nil || s.db == nil {
		return []Bot{}, nil
	}
	var out []Bot
	err := s.db.WithSQL(func(conn *sql.DB) error {
		rows, err := conn.Query(`SELECT id, handle, name, description, avatar_json, agent_id, model, effort,
			role_md, grants_json, limits_json, chat_level, collab_json, paused,
			main_session_id, default_chat_id, show_work_in_projects, created_at, updated_at
			FROM bots ORDER BY created_at ASC`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			b, err := scanBot(rows)
			if err != nil {
				return err
			}
			out = append(out, b)
		}
		return rows.Err()
	})
	if out == nil {
		out = []Bot{}
	}
	return out, err
}

// Get 按 ID 读取单个 Bot。
func (s *Store) Get(id string) (Bot, error) {
	if s == nil || s.db == nil {
		return Bot{}, ErrNotFound
	}
	var b Bot
	err := s.db.WithSQL(func(conn *sql.DB) error {
		row := conn.QueryRow(`SELECT id, handle, name, description, avatar_json, agent_id, model, effort,
			role_md, grants_json, limits_json, chat_level, collab_json, paused,
			main_session_id, default_chat_id, show_work_in_projects, created_at, updated_at
			FROM bots WHERE id = ?`, id)
		var err error
		b, err = scanBot(row)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		return err
	})
	return b, err
}

type scanner interface{ Scan(dest ...any) error }

func scanBot(sc scanner) (Bot, error) {
	var b Bot
	var avatarJSON, grantsJSON, limitsJSON, collabJSON string
	var paused, showWork int
	if err := sc.Scan(
		&b.ID, &b.Handle, &b.Name, &b.Description, &avatarJSON, &b.AgentID, &b.Model, &b.Effort,
		&b.RoleMD, &grantsJSON, &limitsJSON, &b.ChatLevel, &collabJSON, &paused,
		&b.MainSessionID, &b.DefaultChatID, &showWork, &b.CreatedAt, &b.UpdatedAt,
	); err != nil {
		return Bot{}, err
	}
	_ = json.Unmarshal([]byte(avatarJSON), &b.Avatar)
	_ = json.Unmarshal([]byte(grantsJSON), &b.Grants)
	if b.Grants == nil {
		b.Grants = []Grant{}
	}
	_ = json.Unmarshal([]byte(limitsJSON), &b.Limits)
	_ = json.Unmarshal([]byte(collabJSON), &b.Collab)
	b.Collab = defaultCollab(b.Collab)
	b.Paused = paused != 0
	b.ShowWorkInProjects = showWork != 0
	return b, nil
}

// Create 校验并创建 Bot 及其默认 main BotChat 与主 Session。
func (s *Store) Create(in CreateInput) (Bot, error) {
	if s == nil || s.db == nil {
		return Bot{}, errors.New("存储尚未就绪")
	}
	in.Name = strings.TrimSpace(in.Name)
	in.Handle = strings.TrimSpace(strings.ToLower(in.Handle))
	if err := validateNameHandleRole(in.Name, in.Handle, in.RoleMD); err != nil {
		return Bot{}, err
	}
	if in.Grants == nil {
		in.Grants = []Grant{}
	}
	if in.ChatLevel == "" {
		in.ChatLevel = "read"
	}
	if in.Avatar.Kind == "" {
		in.Avatar.Kind = "preset"
		if in.Avatar.PresetID == "" {
			in.Avatar.PresetID = "captain"
		}
	}
	showWork := true
	if in.ShowWorkInProjects != nil {
		showWork = *in.ShowWorkInProjects
	}
	now := nowISO()
	bot := Bot{
		ID:                 newID("bot"),
		Handle:             in.Handle,
		Name:               in.Name,
		Description:        FirstLineDescription(in.RoleMD),
		Avatar:             in.Avatar,
		AgentID:            agents.NormalizeID(in.AgentID, in.Model),
		Model:              strings.TrimSpace(in.Model),
		Effort:             strings.TrimSpace(in.Effort),
		RoleMD:             in.RoleMD,
		Grants:             in.Grants,
		Limits:             Limits{},
		ChatLevel:          in.ChatLevel,
		Collab:             Collab{AcceptHandoffs: true, Private: false, Exceptions: []string{}},
		Paused:             false,
		MainSessionID:      newID("sess"),
		DefaultChatID:      newID("bchat"),
		ShowWorkInProjects: showWork,
		CreatedAt:          now,
		UpdatedAt:          now,
	}
	showWorkInt := 0
	if bot.ShowWorkInProjects {
		showWorkInt = 1
	}
	err := s.db.WithSQL(func(conn *sql.DB) error {
		tx, err := conn.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if _, err := tx.Exec(`INSERT INTO sessions (
			id, kind, origin, agent_id, model, effort, mode, title, status, bot_id, bot_chat_id, created_at, updated_at
		) VALUES (?, 'bot_main', 'bot_main', ?, ?, ?, 'chat', ?, 'idle', ?, ?, ?, ?)`,
			bot.MainSessionID, bot.AgentID, bot.Model, bot.Effort, bot.Name+" · 主对话",
			bot.ID, bot.DefaultChatID, now, now); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO bots (
			id, handle, name, description, avatar_json, agent_id, model, effort, role_md,
			grants_json, limits_json, chat_level, collab_json, paused,
			main_session_id, default_chat_id, show_work_in_projects, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
			bot.ID, bot.Handle, bot.Name, bot.Description, marshalOr(bot.Avatar, "{}"),
			bot.AgentID, bot.Model, bot.Effort, bot.RoleMD,
			marshalOr(bot.Grants, "[]"), marshalOr(bot.Limits, "{}"), bot.ChatLevel, marshalOr(bot.Collab, "{}"),
			bot.MainSessionID, bot.DefaultChatID, showWorkInt, now, now); err != nil {
			if isUniqueConstraint(err) {
				return ErrHandleConflict
			}
			return err
		}
		if _, err := tx.Exec(`INSERT INTO bot_chats (
			id, bot_id, kind, session_id, title, archived, level, created_at, updated_at
		) VALUES (?, ?, 'main', ?, '主对话', 0, ?, ?, ?)`,
			bot.DefaultChatID, bot.ID, bot.MainSessionID, bot.ChatLevel, now, now); err != nil {
			return err
		}
		return tx.Commit()
	})
	if err != nil {
		return Bot{}, err
	}
	return bot, nil
}

// Update 局部更新 Bot 属性并返回最新记录。
func (s *Store) Update(in UpdateInput) (Bot, error) {
	b, err := s.Get(in.ID)
	if err != nil {
		return Bot{}, err
	}
	oldAgent, oldModel := b.AgentID, b.Model
	oldChatLevel := b.ChatLevel
	if in.Name != nil {
		b.Name = strings.TrimSpace(*in.Name)
	}
	if in.Handle != nil {
		b.Handle = strings.TrimSpace(strings.ToLower(*in.Handle))
	}
	if in.RoleMD != nil {
		b.RoleMD = *in.RoleMD
		if in.Description == nil {
			b.Description = FirstLineDescription(b.RoleMD)
		}
	}
	if in.Description != nil {
		b.Description = strings.TrimSpace(*in.Description)
	}
	if err := validateNameHandleRole(b.Name, b.Handle, b.RoleMD); err != nil {
		return Bot{}, err
	}
	if in.Avatar != nil {
		b.Avatar = *in.Avatar
	}
	if in.AgentID != nil {
		b.AgentID = strings.TrimSpace(*in.AgentID)
	}
	if in.Model != nil {
		b.Model = strings.TrimSpace(*in.Model)
	}
	if in.Effort != nil {
		b.Effort = strings.TrimSpace(*in.Effort)
	}
	if in.Grants != nil {
		b.Grants = *in.Grants
		if b.Grants == nil {
			b.Grants = []Grant{}
		}
	}
	if in.Limits != nil {
		b.Limits = *in.Limits
	}
	if in.ChatLevel != nil {
		b.ChatLevel = *in.ChatLevel
	}
	if in.Collab != nil {
		b.Collab = defaultCollab(*in.Collab)
	}
	if in.Paused != nil {
		b.Paused = *in.Paused
	}
	if in.ShowWorkInProjects != nil {
		b.ShowWorkInProjects = *in.ShowWorkInProjects
	}
	b.AgentID = agents.NormalizeID(b.AgentID, b.Model)
	b.UpdatedAt = nowISO()
	pausedInt, showWorkInt := 0, 0
	if b.Paused {
		pausedInt = 1
	}
	if b.ShowWorkInProjects {
		showWorkInt = 1
	}
	agentChanged := b.AgentID != oldAgent || b.Model != oldModel
	err = s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`UPDATE bots SET handle=?, name=?, description=?, avatar_json=?, agent_id=?, model=?, effort=?,
			role_md=?, grants_json=?, limits_json=?, chat_level=?, collab_json=?, paused=?,
			show_work_in_projects=?, updated_at=? WHERE id=?`,
			b.Handle, b.Name, b.Description, marshalOr(b.Avatar, "{}"), b.AgentID, b.Model, b.Effort,
			b.RoleMD, marshalOr(b.Grants, "[]"), marshalOr(b.Limits, "{}"), b.ChatLevel, marshalOr(b.Collab, "{}"),
			pausedInt, showWorkInt, b.UpdatedAt, b.ID)
		if isUniqueConstraint(err) {
			return ErrHandleConflict
		}
		if err != nil {
			return err
		}
		if agentChanged {
			// 切换 Agent/模型后旧的外部线程标识不再有效，清空并同步 Bot 会话元数据，下一次发送会重新建连。
			if _, err := conn.Exec(`UPDATE sessions SET agent_id=?, model=?, external_session_id='', external_agent_id='', updated_at=?
				WHERE bot_id=? AND kind IN ('bot_main','bot_work')`, b.AgentID, b.Model, b.UpdatedAt, b.ID); err != nil {
				return err
			}
		}
		if oldChatLevel != b.ChatLevel {
			// 默认对话权限变更后同步该 Bot 已有对话，避免旧对话仍按创建时的只读级别运行。
			if _, err := conn.Exec(`UPDATE bot_chats SET level=?, updated_at=? WHERE bot_id=?`, b.ChatLevel, b.UpdatedAt, b.ID); err != nil {
				return err
			}
		}
		return nil
	})
	return b, err
}

// SetAvatar 仅更新 Bot 头像（用于创建后头像上传失败时的幂等重试）。
func (s *Store) SetAvatar(id string, avatar Avatar) (Bot, error) {
	return s.Update(UpdateInput{ID: id, Avatar: &avatar})
}

// Delete 删除 Bot：工作会话保留为普通项目会话（清除 bot_id 绑定），主对话会话归档，
// 并清理 Bot 的对话、工作账本与记忆记录。
func (s *Store) Delete(id string) error {
	if s == nil || s.db == nil {
		return ErrNotFound
	}
	now := nowISO()
	return s.db.WithSQL(func(conn *sql.DB) error {
		tx, err := conn.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if _, err := tx.Exec(`UPDATE sessions SET kind='direct', bot_id=NULL, bot_chat_id=NULL WHERE bot_id=? AND kind='bot_work'`, id); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE sessions SET archived_at=? WHERE bot_id=? AND kind='bot_main' AND archived_at IS NULL`, now, id); err != nil {
			return err
		}
		if _, err := tx.Exec(`DELETE FROM bot_chats WHERE bot_id=?`, id); err != nil {
			return err
		}
		if _, err := tx.Exec(`DELETE FROM bot_work WHERE bot_id=?`, id); err != nil {
			return err
		}
		if _, err := tx.Exec(`DELETE FROM bot_memory WHERE bot_id=?`, id); err != nil {
			return err
		}
		res, err := tx.Exec(`DELETE FROM bots WHERE id=?`, id)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrNotFound
		}
		return tx.Commit()
	})
}

// ListChats 返回指定 Bot 下的全部对话线程。
func (s *Store) ListChats(botID string) ([]BotChat, error) {
	if s == nil || s.db == nil {
		return []BotChat{}, nil
	}
	var out []BotChat
	err := s.db.WithSQL(func(conn *sql.DB) error {
		rows, err := conn.Query(`SELECT id, bot_id, kind, session_id, title, archived, level, model, created_at, updated_at
			FROM bot_chats WHERE bot_id=? ORDER BY CASE WHEN kind='main' THEN 0 ELSE 1 END, updated_at DESC`, botID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var c BotChat
			var arch int
			if err := rows.Scan(&c.ID, &c.BotID, &c.Kind, &c.SessionID, &c.Title, &arch, &c.Level, &c.Model, &c.CreatedAt, &c.UpdatedAt); err != nil {
				return err
			}
			c.Archived = arch != 0
			out = append(out, c)
		}
		return rows.Err()
	})
	if out == nil {
		out = []BotChat{}
	}
	return out, err
}

// CreateChat 为指定 Bot 新增一条用户对话线程（BotChat）。
func (s *Store) CreateChat(botID, title string) (BotChat, error) {
	b, err := s.Get(botID)
	if err != nil {
		return BotChat{}, err
	}
	title = strings.TrimSpace(title)
	if title == "" {
		title = "新对话"
	}
	now := nowISO()
	c := BotChat{
		ID: newID("bchat"), BotID: b.ID, Kind: "user", SessionID: newID("sess"),
		Title: title, Level: b.ChatLevel, CreatedAt: now, UpdatedAt: now,
	}
	err = s.db.WithSQL(func(conn *sql.DB) error {
		tx, err := conn.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if _, err := tx.Exec(`INSERT INTO sessions (
			id, kind, origin, agent_id, model, effort, mode, title, status, bot_id, bot_chat_id, created_at, updated_at
		) VALUES (?, 'bot_main', 'user', ?, ?, ?, 'chat', ?, 'idle', ?, ?, ?, ?)`,
			c.SessionID, b.AgentID, b.Model, b.Effort, c.Title, b.ID, c.ID, now, now); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO bot_chats (
			id, bot_id, kind, session_id, title, archived, level, created_at, updated_at
		) VALUES (?, ?, 'user', ?, ?, 0, ?, ?, ?)`,
			c.ID, c.BotID, c.SessionID, c.Title, c.Level, now, now); err != nil {
			return err
		}
		return tx.Commit()
	})
	return c, err
}

// ListWork 返回指定 Bot 的工作会话列表。
func (s *Store) ListWork(botID string) ([]BotWork, error) {
	if s == nil || s.db == nil {
		return []BotWork{}, nil
	}
	var out []BotWork
	err := s.db.WithSQL(func(conn *sql.DB) error {
		rows, err := conn.Query(`SELECT id, bot_id, chat_id, title, prompt, project_path, session_id,
			visibility, level, worktree, status, parent_work_id, summary, created_at, updated_at
			FROM bot_work WHERE bot_id=? ORDER BY updated_at DESC`, botID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var w BotWork
			var wt int
			if err := rows.Scan(&w.ID, &w.BotID, &w.ChatID, &w.Title, &w.Prompt, &w.ProjectPath, &w.SessionID,
				&w.Visibility, &w.Level, &wt, &w.Status, &w.ParentWorkID, &w.Summary, &w.CreatedAt, &w.UpdatedAt); err != nil {
				return err
			}
			w.Worktree = wt != 0
			out = append(out, w)
		}
		return rows.Err()
	})
	if out == nil {
		out = []BotWork{}
	}
	return out, err
}

// ListMemory 返回指定 Bot 的记忆列表。
func (s *Store) ListMemory(botID string) ([]BotMemory, error) {
	if s == nil || s.db == nil {
		return []BotMemory{}, nil
	}
	var out []BotMemory
	err := s.db.WithSQL(func(conn *sql.DB) error {
		rows, err := conn.Query(`SELECT id, bot_id, scope, project_path, kind, text, source, created_at
			FROM bot_memory WHERE bot_id=? ORDER BY created_at DESC`, botID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var m BotMemory
			if err := rows.Scan(&m.ID, &m.BotID, &m.Scope, &m.ProjectPath, &m.Kind, &m.Text, &m.Source, &m.CreatedAt); err != nil {
				return err
			}
			out = append(out, m)
		}
		return rows.Err()
	})
	if out == nil {
		out = []BotMemory{}
	}
	return out, err
}

// AddMemory 新增一条 Bot 记忆。
func (s *Store) AddMemory(botID, scope string, projectPath *string, kind, text, source string) (BotMemory, error) {
	if s == nil || s.db == nil {
		return BotMemory{}, errors.New("存储尚未就绪")
	}
	text = strings.TrimSpace(text)
	if text == "" {
		return BotMemory{}, ErrInvalidMemory
	}
	if scope != "project" {
		scope = "global"
	}
	if kind != "preference" && kind != "correction" && kind != "work_summary" {
		kind = "fact"
	}
	if source == "" {
		source = "user"
	}
	m := BotMemory{
		ID: newID("bmem"), BotID: botID, Scope: scope, ProjectPath: projectPath,
		Kind: kind, Text: text, Source: source, CreatedAt: nowISO(),
	}
	err := s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`INSERT INTO bot_memory (id, bot_id, scope, project_path, kind, text, source, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, m.ID, m.BotID, m.Scope, m.ProjectPath, m.Kind, m.Text, m.Source, m.CreatedAt)
		return err
	})
	return m, err
}

// DeleteMemory 删除指定记忆条目。
func (s *Store) DeleteMemory(id string) error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`DELETE FROM bot_memory WHERE id=?`, id)
		return err
	})
}
