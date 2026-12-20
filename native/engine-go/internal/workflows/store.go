// 工作流与任务存储：本阶段提供 Workflow 与 Task 表的 CRUD 接口，YAML 执行引擎在下一阶段接入。
package workflows

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"xingzhou-agent/native/engine-go/internal/storage"
)

// ErrInvalidName 表示工作流名称为空。
var ErrInvalidName = errors.New("工作流名称不能为空")

// Workflow 描述一条可复用工作流定义。
type Workflow struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	YAML         string `json:"yaml"`
	Hash         string `json:"hash"`
	ApprovedHash string `json:"approvedHash"`
	Enabled      bool   `json:"enabled"`
	Source       string `json:"source"`
	CreatedAt    string `json:"createdAt"`
	UpdatedAt    string `json:"updatedAt"`
}

// Task 描述由工作流触发的单个项目任务记录。
type Task struct {
	ID                   string  `json:"id"`
	WorkflowID           string  `json:"workflowId"`
	WorkflowHash         string  `json:"workflowHash"`
	ProjectPath          *string `json:"projectPath,omitempty"`
	Title                string  `json:"title"`
	Text                 string  `json:"text"`
	Status               string  `json:"status"`
	WorkflowSnapshotJSON string  `json:"workflowSnapshotJson"`
	PinsJSON             string  `json:"pinsJson"`
	PermissionJSON       string  `json:"permissionJson"`
	WorktreeJSON         *string `json:"worktreeJson,omitempty"`
	StateJSON            string  `json:"stateJson"`
	CreatedAt            string  `json:"createdAt"`
	UpdatedAt            string  `json:"updatedAt"`
}

// Store 提供工作流与任务的 SQLite CRUD。
type Store struct{ db *storage.DB }

// NewStore 创建绑定 SQLite 的工作流存储。
func NewStore(db *storage.DB) *Store { return &Store{db: db} }

func newID(prefix string) string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("%s_%s", prefix, hex.EncodeToString(b[:]))
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func nowISO() string { return time.Now().UTC().Format(time.RFC3339) }

// List 返回全部工作流定义。
func (s *Store) List() ([]Workflow, error) {
	if s == nil || s.db == nil {
		return []Workflow{}, nil
	}
	var out []Workflow
	err := s.db.WithSQL(func(conn *sql.DB) error {
		rows, err := conn.Query(`SELECT id, name, yaml, hash, approved_hash, enabled, source, created_at, updated_at
			FROM workflows ORDER BY updated_at DESC`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var w Workflow
			var en int
			if err := rows.Scan(&w.ID, &w.Name, &w.YAML, &w.Hash, &w.ApprovedHash, &en, &w.Source, &w.CreatedAt, &w.UpdatedAt); err != nil {
				return err
			}
			w.Enabled = en != 0
			out = append(out, w)
		}
		return rows.Err()
	})
	if out == nil {
		out = []Workflow{}
	}
	return out, err
}

// Create 新增工作流定义。
func (s *Store) Create(name, yaml, source string) (Workflow, error) {
	if s == nil || s.db == nil {
		return Workflow{}, errors.New("存储尚未就绪")
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return Workflow{}, ErrInvalidName
	}
	if source == "" {
		source = "local"
	}
	now := nowISO()
	w := Workflow{
		ID: newID("wf"), Name: name, YAML: yaml, Hash: sha256Hex(yaml),
		Enabled: true, Source: source, CreatedAt: now, UpdatedAt: now,
	}
	err := s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`INSERT INTO workflows (id, name, yaml, hash, approved_hash, enabled, source, created_at, updated_at)
			VALUES (?, ?, ?, ?, '', 1, ?, ?, ?)`, w.ID, w.Name, w.YAML, w.Hash, w.Source, now, now)
		return err
	})
	return w, err
}

// Update 更新工作流内容或启停状态；yaml 传 nil 表示不改动内容，传空字符串表示清空。
func (s *Store) Update(id, name string, yaml *string, enabled *bool) (Workflow, error) {
	if s == nil || s.db == nil {
		return Workflow{}, errors.New("存储尚未就绪")
	}
	var w Workflow
	err := s.db.WithSQL(func(conn *sql.DB) error {
		var en int
		if err := conn.QueryRow(`SELECT id, name, yaml, hash, approved_hash, enabled, source, created_at, updated_at
			FROM workflows WHERE id=?`, id).
			Scan(&w.ID, &w.Name, &w.YAML, &w.Hash, &w.ApprovedHash, &en, &w.Source, &w.CreatedAt, &w.UpdatedAt); err != nil {
			return err
		}
		w.Enabled = en != 0
		if strings.TrimSpace(name) != "" {
			w.Name = strings.TrimSpace(name)
		}
		if yaml != nil {
			w.YAML = *yaml
			w.Hash = sha256Hex(*yaml)
		}
		if enabled != nil {
			w.Enabled = *enabled
		}
		w.UpdatedAt = nowISO()
		enVal := 0
		if w.Enabled {
			enVal = 1
		}
		_, err := conn.Exec(`UPDATE workflows SET name=?, yaml=?, hash=?, enabled=?, updated_at=? WHERE id=?`,
			w.Name, w.YAML, w.Hash, enVal, w.UpdatedAt, w.ID)
		return err
	})
	return w, err
}

// Delete 删除指定工作流。
func (s *Store) Delete(id string) error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`DELETE FROM workflows WHERE id=?`, id)
		return err
	})
}

// ListTasks 按可选项目路径返回工作流任务记录。
func (s *Store) ListTasks(projectPath string) ([]Task, error) {
	if s == nil || s.db == nil {
		return []Task{}, nil
	}
	var out []Task
	err := s.db.WithSQL(func(conn *sql.DB) error {
		var rows *sql.Rows
		var err error
		const columns = `id, workflow_id, workflow_hash, project_path, title, text, status,
			workflow_snapshot_json, pins_json, permission_json, worktree_json, state_json, created_at, updated_at`
		if projectPath != "" {
			rows, err = conn.Query(`SELECT `+columns+`
				FROM workflow_tasks WHERE project_path=? ORDER BY updated_at DESC`, projectPath)
		} else {
			rows, err = conn.Query(`SELECT ` + columns + `
				FROM workflow_tasks ORDER BY updated_at DESC`)
		}
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var t Task
			if err := rows.Scan(&t.ID, &t.WorkflowID, &t.WorkflowHash, &t.ProjectPath, &t.Title, &t.Text, &t.Status,
				&t.WorkflowSnapshotJSON, &t.PinsJSON, &t.PermissionJSON, &t.WorktreeJSON, &t.StateJSON, &t.CreatedAt, &t.UpdatedAt); err != nil {
				return err
			}
			out = append(out, t)
		}
		return rows.Err()
	})
	if out == nil {
		out = []Task{}
	}
	return out, err
}
