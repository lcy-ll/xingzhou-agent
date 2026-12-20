// Bot 对话管理与私有工作区文件访问：重命名/归档/删除对话，以及列出/读取 Bot 私有工作区文件。
package bots

import (
	"database/sql"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

var (
	ErrMainChatLocked  = errors.New("主对话不能归档或删除")
	ErrInvalidChatName = errors.New("对话名称不能为空且不超过 80 字")
	ErrBotFileInvalid  = errors.New("文件路径无效或受保护")
	ErrBotFileNotFound = errors.New("未找到指定的文件")
)

// RenameChat 重命名指定对话并同步会话标题，返回更新后的对话记录。
func (s *ChatService) RenameChat(botID, chatID, title string) (BotChat, error) {
	bot, chat, err := s.resolveChat(botID, chatID)
	if err != nil {
		return BotChat{}, err
	}
	title = strings.TrimSpace(title)
	if title == "" || utf8.RuneCountInString(title) > 80 {
		return BotChat{}, ErrInvalidChatName
	}
	now := nowISO()
	err = s.db.WithSQL(func(conn *sql.DB) error {
		tx, err := conn.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if _, err := tx.Exec(`UPDATE bot_chats SET title=?, updated_at=? WHERE id=? AND bot_id=?`, title, now, chat.ID, bot.ID); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE sessions SET title=?, updated_at=? WHERE id=? AND bot_id=?`, title, now, chat.SessionID, bot.ID); err != nil {
			return err
		}
		return tx.Commit()
	})
	if err != nil {
		return BotChat{}, err
	}
	chat.Title = title
	chat.UpdatedAt = now
	return chat, nil
}

// SetChatArchived 归档或恢复指定对话；主对话始终保留在侧栏，不允许归档。
func (s *ChatService) SetChatArchived(botID, chatID string, archived bool) (BotChat, error) {
	bot, chat, err := s.resolveChat(botID, chatID)
	if err != nil {
		return BotChat{}, err
	}
	if archived && chat.Kind == "main" {
		return BotChat{}, ErrMainChatLocked
	}
	now := nowISO()
	arch := 0
	if archived {
		arch = 1
	}
	if err := s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`UPDATE bot_chats SET archived=?, updated_at=? WHERE id=? AND bot_id=?`, arch, now, chat.ID, bot.ID)
		return err
	}); err != nil {
		return BotChat{}, err
	}
	chat.Archived = archived
	chat.UpdatedAt = now
	return chat, nil
}

// DeleteChat 删除非主对话：取消运行中的生成，清理线程记录、会话与图片附件。
func (s *ChatService) DeleteChat(botID, chatID string) error {
	bot, chat, err := s.resolveChat(botID, chatID)
	if err != nil {
		return err
	}
	if chat.Kind == "main" {
		return ErrMainChatLocked
	}
	// 先取消正在运行的对话，避免删除后仍持续写入线程记录。
	s.mu.Lock()
	active := s.active[chat.ID]
	s.mu.Unlock()
	if active != nil {
		active.cancel()
	}
	// 删除前收集该会话的图片附件 ID，用于清理 state 中的孤儿二进制记录。
	if s.db != nil {
		entries, _ := s.ListEntries(chat.SessionID, 0)
		keys := make([]storage.Key, 0)
		for _, e := range entries {
			if e.Kind != "user" {
				continue
			}
			for _, meta := range payloadImageMetas(e.Payload["images"]) {
				keys = append(keys, storage.Key{Kind: "bot_image", Key: meta.ID}, storage.Key{Kind: "bot_image_meta", Key: meta.ID})
			}
		}
		if len(keys) > 0 {
			_ = s.db.Delete(keys...)
		}
	}
	return s.db.WithSQL(func(conn *sql.DB) error {
		tx, err := conn.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if _, err := tx.Exec(`DELETE FROM thread_entries WHERE session_id=?`, chat.SessionID); err != nil {
			return err
		}
		if _, err := tx.Exec(`DELETE FROM sessions WHERE id=? AND bot_id=?`, chat.SessionID, bot.ID); err != nil {
			return err
		}
		res, err := tx.Exec(`DELETE FROM bot_chats WHERE id=? AND bot_id=?`, chat.ID, bot.ID)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrChatNotFound
		}
		return tx.Commit()
	})
}

// workspaceRoot 返回指定 Bot 私有工作区根目录与身份键；目录不存在时 exists=false。
func (s *ChatService) workspaceRoot(botID string) (root, key string, exists bool, err error) {
	if s == nil || s.store == nil || s.db == nil {
		return "", "", false, errors.New("Bot 服务尚未就绪")
	}
	if _, err := s.store.Get(botID); err != nil {
		return "", "", false, err
	}
	root = filepath.Join(s.db.ProfileDir(), "bot-workspaces", botID)
	if _, statErr := os.Stat(root); statErr != nil {
		if errors.Is(statErr, fs.ErrNotExist) {
			return root, "", false, nil
		}
		return "", "", false, statErr
	}
	root, key, err = workspace.Resolve(root)
	if err != nil {
		return "", "", false, err
	}
	return root, key, true, nil
}

// ListWorkspaceFiles 列出 Bot 私有工作区指定相对目录下的可见文件与子目录。
func (s *ChatService) ListWorkspaceFiles(botID, dir string) ([]workspace.DirEntry, error) {
	root, key, exists, err := s.workspaceRoot(botID)
	if err != nil {
		return nil, err
	}
	if !exists {
		return []workspace.DirEntry{}, nil
	}
	rel := strings.Trim(strings.TrimSpace(dir), "/")
	if rel == "" || rel == "." {
		return listWorkspaceRoot(root)
	}
	if err := workspace.ValidateRelative(rel); err != nil {
		return nil, ErrBotFileInvalid
	}
	entries, err := workspace.List(root, key, rel)
	if err != nil {
		return nil, err
	}
	if entries == nil {
		entries = []workspace.DirEntry{}
	}
	return entries, nil
}

// ReadWorkspaceFile 读取 Bot 私有工作区内指定相对路径的 UTF-8 文本文件（上限 256 KiB）。
func (s *ChatService) ReadWorkspaceFile(botID, rel string) (string, error) {
	root, key, exists, err := s.workspaceRoot(botID)
	if err != nil {
		return "", err
	}
	if !exists {
		return "", ErrBotFileNotFound
	}
	rel = strings.Trim(strings.TrimSpace(rel), "/")
	if rel == "" {
		return "", ErrBotFileInvalid
	}
	if err := workspace.ValidateRelative(rel); err != nil {
		return "", ErrBotFileInvalid
	}
	content, err := workspace.Read(root, key, rel)
	if errors.Is(err, fs.ErrNotExist) {
		return "", ErrBotFileNotFound
	}
	return content, err
}

// listWorkspaceRoot 安全列出私有工作区根目录（过滤受保护名称与符号链接，目录优先排序）。
func listWorkspaceRoot(root string) ([]workspace.DirEntry, error) {
	entries, err := os.ReadDir(root)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return []workspace.DirEntry{}, nil
		}
		return nil, err
	}
	out := make([]workspace.DirEntry, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if err := workspace.ValidateRelative(name); err != nil {
			continue
		}
		if entry.Type()&os.ModeSymlink != 0 {
			continue
		}
		kind := "file"
		if entry.IsDir() {
			kind = "directory"
		}
		out = append(out, workspace.DirEntry{Name: name, Kind: kind})
	}
	// 目录优先，其次按名称升序。
	sort.Slice(out, func(i, j int) bool {
		if out[i].Kind != out[j].Kind {
			return out[i].Kind == "directory"
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}
