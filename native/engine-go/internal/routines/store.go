// 例行任务存储：管理 SQLite routines 表 CRUD。
package routines

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"xingzhou-agent/native/engine-go/internal/storage"
)

// ErrInvalidName 表示例行任务名称为空。
var ErrInvalidName = errors.New("例行任务名称不能为空")

// ErrEmptyPrompt 表示例行任务没有填写执行指令。
var ErrEmptyPrompt = errors.New("执行指令不能为空")

// Routine 描述一条定时/例行执行配置。
type Routine struct {
	ID        string         `json:"id"`
	Name      string         `json:"name"`
	Schedule  string         `json:"schedule"`
	Target    map[string]any `json:"target"`
	Prompt    string         `json:"prompt"`
	Enabled   bool           `json:"enabled"`
	CreatedAt string         `json:"createdAt"`
	UpdatedAt string         `json:"updatedAt"`
}

// Store 提供例行任务的 SQLite CRUD。
type Store struct{ db *storage.DB }

// NewStore 创建绑定 SQLite 的例行任务存储。
func NewStore(db *storage.DB) *Store { return &Store{db: db} }

func newID() string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("rtn_%s", hex.EncodeToString(b[:]))
}

func nowISO() string { return time.Now().UTC().Format(time.RFC3339) }

// List 返回全部例行任务。
func (s *Store) List() ([]Routine, error) {
	if s == nil || s.db == nil {
		return []Routine{}, nil
	}
	var out []Routine
	err := s.db.WithSQL(func(conn *sql.DB) error {
		rows, err := conn.Query(`SELECT id, name, schedule, target_json, prompt, enabled, created_at, updated_at
			FROM routines ORDER BY updated_at DESC`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var r Routine
			var targetJ string
			var en int
			if err := rows.Scan(&r.ID, &r.Name, &r.Schedule, &targetJ, &r.Prompt, &en, &r.CreatedAt, &r.UpdatedAt); err != nil {
				return err
			}
			_ = json.Unmarshal([]byte(targetJ), &r.Target)
			if r.Target == nil {
				r.Target = map[string]any{}
			}
			r.Enabled = en != 0
			out = append(out, r)
		}
		return rows.Err()
	})
	if out == nil {
		out = []Routine{}
	}
	return out, err
}

// Get 读取单条例行任务。
func (s *Store) Get(id string) (Routine, error) {
	if s == nil || s.db == nil {
		return Routine{}, errors.New("存储尚未就绪")
	}
	var r Routine
	err := s.db.WithSQL(func(conn *sql.DB) error {
		var targetJ string
		var en int
		err := conn.QueryRow(`SELECT id, name, schedule, target_json, prompt, enabled, created_at, updated_at
			FROM routines WHERE id=?`, id).
			Scan(&r.ID, &r.Name, &r.Schedule, &targetJ, &r.Prompt, &en, &r.CreatedAt, &r.UpdatedAt)
		if errors.Is(err, sql.ErrNoRows) {
			return sql.ErrNoRows
		}
		if err != nil {
			return err
		}
		_ = json.Unmarshal([]byte(targetJ), &r.Target)
		if r.Target == nil {
			r.Target = map[string]any{}
		}
		r.Enabled = en != 0
		return nil
	})
	return r, err
}

// Upsert 新增或更新一条例行任务。
func (s *Store) Upsert(r Routine) (Routine, error) {
	if s == nil || s.db == nil {
		return Routine{}, errors.New("存储尚未就绪")
	}
	r.Name = strings.TrimSpace(r.Name)
	if r.Name == "" {
		return Routine{}, ErrInvalidName
	}
	r.Prompt = strings.TrimSpace(r.Prompt)
	if r.Prompt == "" {
		return Routine{}, ErrEmptyPrompt
	}
	sched, err := NormalizeSchedule(r.Schedule)
	if err != nil {
		return Routine{}, err
	}
	r.Schedule = sched
	if r.Target == nil {
		r.Target = map[string]any{}
	}
	opts, optErr := NormalizeOptions(ParseOptions(r.Target))
	if optErr != nil {
		return Routine{}, optErr
	}
	WriteOptions(r.Target, opts)
	rawTarget, _ := json.Marshal(r.Target)
	now := nowISO()
	if r.ID == "" {
		r.ID = newID()
	}
	if r.CreatedAt == "" {
		r.CreatedAt = now
	}
	r.UpdatedAt = now
	en := 0
	if r.Enabled {
		en = 1
	}
	err = s.db.WithSQL(func(conn *sql.DB) error {
		if _, err := conn.Exec(`INSERT INTO routines (id, name, schedule, target_json, prompt, enabled, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				name=excluded.name, schedule=excluded.schedule, target_json=excluded.target_json,
				prompt=excluded.prompt, enabled=excluded.enabled, updated_at=excluded.updated_at`,
			r.ID, r.Name, r.Schedule, string(rawTarget), r.Prompt, en, r.CreatedAt, r.UpdatedAt); err != nil {
			return err
		}
		// 冲突更新不覆盖既有 created_at，回读真实值，避免前端拿到空时间戳。
		return conn.QueryRow(`SELECT created_at FROM routines WHERE id=?`, r.ID).Scan(&r.CreatedAt)
	})
	return r, err
}

// Delete 删除指定例行任务。
func (s *Store) Delete(id string) error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`DELETE FROM routines WHERE id=?`, id)
		return err
	})
}
