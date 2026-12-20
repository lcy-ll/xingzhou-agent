// 项目元数据存储：扩展既有 task.Project，维护图标、分组、置顶、归档、脚本、默认工作树与排序偏好。
package projects

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"xingzhou-agent/native/engine-go/internal/storage"
)

// Script 描述项目页可一键执行的常用脚本。
type Script struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Command string `json:"command"`
}

// Meta 为 SQLite projects 表对应的扩展项目元数据。
type Meta struct {
	Path            string            `json:"path"`
	Name            string            `json:"name"`
	Icon            map[string]any    `json:"icon"`
	Folders         []string          `json:"folders"`
	GroupID         string            `json:"groupId"`
	PinnedAt        *string           `json:"pinnedAt,omitempty"`
	ArchivedAt      *string           `json:"archivedAt,omitempty"`
	Scripts         []Script          `json:"scripts"`
	WorktreeDefault bool              `json:"worktreeDefault"`
	SessionSort     string            `json:"sessionSort"`
	Settings        map[string]any    `json:"settings"`
}

// Store 提供项目扩展元数据的 SQLite CRUD。
type Store struct{ db *storage.DB }

// NewStore 创建绑定 SQLite 的项目元数据存储。
func NewStore(db *storage.DB) *Store { return &Store{db: db} }

func marshalJSON(v any, fallback string) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return fallback
	}
	return string(raw)
}

// List 返回全部项目扩展元数据。
func (s *Store) List() ([]Meta, error) {
	if s == nil || s.db == nil {
		return []Meta{}, nil
	}
	var out []Meta
	err := s.db.WithSQL(func(conn *sql.DB) error {
		rows, err := conn.Query(`SELECT path, name, icon_json, folders_json, group_id, pinned_at, archived_at,
			scripts_json, worktree_default, session_sort, settings_json FROM projects ORDER BY
			CASE WHEN pinned_at IS NOT NULL AND pinned_at != '' THEN 0 ELSE 1 END,
			pinned_at DESC, name ASC`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var m Meta
			var iconJ, foldersJ, scriptsJ, settingsJ string
			var wt int
			if err := rows.Scan(&m.Path, &m.Name, &iconJ, &foldersJ, &m.GroupID, &m.PinnedAt, &m.ArchivedAt,
				&scriptsJ, &wt, &m.SessionSort, &settingsJ); err != nil {
				return err
			}
			_ = json.Unmarshal([]byte(iconJ), &m.Icon)
			_ = json.Unmarshal([]byte(foldersJ), &m.Folders)
			_ = json.Unmarshal([]byte(scriptsJ), &m.Scripts)
			_ = json.Unmarshal([]byte(settingsJ), &m.Settings)
			if m.Icon == nil {
				m.Icon = map[string]any{}
			}
			if m.Folders == nil {
				m.Folders = []string{}
			}
			if m.Scripts == nil {
				m.Scripts = []Script{}
			}
			if m.Settings == nil {
				m.Settings = map[string]any{}
			}
			m.WorktreeDefault = wt != 0
			out = append(out, m)
		}
		return rows.Err()
	})
	if out == nil {
		out = []Meta{}
	}
	return out, err
}

// Upsert 新增或更新项目扩展元数据。
func (s *Store) Upsert(m Meta) (Meta, error) {
	if s == nil || s.db == nil {
		return Meta{}, errors.New("存储尚未就绪")
	}
	m.Path = strings.TrimSpace(m.Path)
	if m.Path == "" {
		return Meta{}, errors.New("项目路径不能为空")
	}
	if m.Icon == nil {
		m.Icon = map[string]any{}
	}
	if m.Folders == nil {
		m.Folders = []string{}
	}
	if m.Scripts == nil {
		m.Scripts = []Script{}
	}
	if m.Settings == nil {
		m.Settings = map[string]any{}
	}
	if m.SessionSort == "" {
		m.SessionSort = "updated_desc"
	}
	wt := 0
	if m.WorktreeDefault {
		wt = 1
	}
	err := s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`INSERT INTO projects (
			path, name, icon_json, folders_json, group_id, pinned_at, archived_at,
			scripts_json, worktree_default, session_sort, settings_json
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(path) DO UPDATE SET
			name=excluded.name, icon_json=excluded.icon_json, folders_json=excluded.folders_json,
			group_id=excluded.group_id, pinned_at=excluded.pinned_at, archived_at=excluded.archived_at,
			scripts_json=excluded.scripts_json, worktree_default=excluded.worktree_default,
			session_sort=excluded.session_sort, settings_json=excluded.settings_json`,
			m.Path, m.Name, marshalJSON(m.Icon, "{}"), marshalJSON(m.Folders, "[]"),
			m.GroupID, m.PinnedAt, m.ArchivedAt, marshalJSON(m.Scripts, "[]"),
			wt, m.SessionSort, marshalJSON(m.Settings, "{}"))
		return err
	})
	return m, err
}

// NowISO 返回 UTC RFC3339 时间戳字符串。
func NowISO() string { return time.Now().UTC().Format(time.RFC3339) }
