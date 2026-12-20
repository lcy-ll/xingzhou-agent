// 工作流任务持久化扩展：定义审批、任务快照创建、状态保存与读取。
package workflows

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

var (
	// ErrWorkflowNotFound 表示找不到指定工作流。
	ErrWorkflowNotFound = errors.New("未找到指定工作流")
	// ErrWorkflowNotApproved 表示工作流当前 YAML 尚未被用户批准（或批准后又被修改）。
	ErrWorkflowNotApproved = errors.New("工作流尚未批准当前定义；请先确认保存的 YAML")
	// ErrTaskNotFound 表示找不到指定工作流任务。
	ErrTaskNotFound = errors.New("未找到指定工作流任务")
	// ErrTaskStateInvalid 表示任务状态 JSON 无法解析。
	ErrTaskStateInvalid = errors.New("工作流任务状态不合法")
)

// TaskCreate 描述启动一次工作流任务所需的持久化字段。
type TaskCreate struct {
	WorkflowID     string
	Definition     *Definition
	ProjectPath    string
	Title          string
	Text           string
	PinsJSON       string
	PermissionJSON string
	WorktreeJSON   *string
	State          *TaskState
	Now            time.Time
}

// Get 返回指定工作流定义。
func (s *Store) Get(id string) (Workflow, error) {
	if s == nil || s.db == nil {
		return Workflow{}, errors.New("存储尚未就绪")
	}
	var w Workflow
	err := s.db.WithSQL(func(conn *sql.DB) error {
		var en int
		err := conn.QueryRow(`SELECT id, name, yaml, hash, approved_hash, enabled, source, created_at, updated_at
			FROM workflows WHERE id=?`, id).
			Scan(&w.ID, &w.Name, &w.YAML, &w.Hash, &w.ApprovedHash, &en, &w.Source, &w.CreatedAt, &w.UpdatedAt)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrWorkflowNotFound
		}
		if err != nil {
			return err
		}
		w.Enabled = en != 0
		return nil
	})
	return w, err
}

// Approve 记录用户批准当前 YAML 的 hash；修改 YAML 后 hash 变化，需要重新批准。
func (s *Store) Approve(id string) (Workflow, error) {
	if s == nil || s.db == nil {
		return Workflow{}, errors.New("存储尚未就绪")
	}
	var w Workflow
	err := s.db.WithSQL(func(conn *sql.DB) error {
		var en int
		err := conn.QueryRow(`SELECT id, name, yaml, hash, approved_hash, enabled, source, created_at, updated_at
			FROM workflows WHERE id=?`, id).
			Scan(&w.ID, &w.Name, &w.YAML, &w.Hash, &w.ApprovedHash, &en, &w.Source, &w.CreatedAt, &w.UpdatedAt)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrWorkflowNotFound
		}
		if err != nil {
			return err
		}
		w.Enabled = en != 0
		now := nowISO()
		if _, err := conn.Exec(`UPDATE workflows SET approved_hash=?, updated_at=? WHERE id=?`, w.Hash, now, id); err != nil {
			return err
		}
		w.ApprovedHash = w.Hash
		w.UpdatedAt = now
		return nil
	})
	return w, err
}

// EnsureApproved 校验工作流存在、已启用且当前 hash 已获批准，并返回可启动的定义。
func (s *Store) EnsureApproved(id string) (Workflow, *Definition, error) {
	w, err := s.Get(id)
	if err != nil {
		return Workflow{}, nil, err
	}
	if !w.Enabled {
		return Workflow{}, nil, fmt.Errorf("%w：工作流已停用", ErrWorkflowNotApproved)
	}
	if w.ApprovedHash == "" || w.ApprovedHash != w.Hash {
		return Workflow{}, nil, ErrWorkflowNotApproved
	}
	def, err := ParseDefinition(w.YAML)
	if err != nil {
		return Workflow{}, nil, err
	}
	return w, &def, nil
}

// CreateTask 把定义快照、初始状态和元数据写入 workflow_tasks。
func (s *Store) CreateTask(in TaskCreate) (Task, error) {
	if s == nil || s.db == nil {
		return Task{}, errors.New("存储尚未就绪")
	}
	if in.Definition == nil || in.State == nil {
		return Task{}, fmt.Errorf("%w：缺少定义或初始状态", ErrTaskStateInvalid)
	}
	now := in.Now
	if now.IsZero() {
		now = time.Now()
	}
	ts := now.UTC().Format(time.RFC3339)
	snapshot, err := json.Marshal(in.Definition)
	if err != nil {
		return Task{}, err
	}
	stateJSON, err := json.Marshal(in.State)
	if err != nil {
		return Task{}, err
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = in.Definition.Name
	}
	pins := in.PinsJSON
	if strings.TrimSpace(pins) == "" {
		pins = "[]"
	}
	perm := in.PermissionJSON
	if strings.TrimSpace(perm) == "" {
		perm = "{}"
	}
	t := Task{
		ID:                   newID("wt"),
		WorkflowID:           in.WorkflowID,
		WorkflowHash:         sha256Hex(string(snapshot)),
		Title:                title,
		Text:                 in.Text,
		Status:               in.State.Status,
		WorkflowSnapshotJSON: string(snapshot),
		PinsJSON:             pins,
		PermissionJSON:       perm,
		WorktreeJSON:         in.WorktreeJSON,
		StateJSON:            string(stateJSON),
		CreatedAt:            ts,
		UpdatedAt:            ts,
	}
	if strings.TrimSpace(in.ProjectPath) != "" {
		pp := in.ProjectPath
		t.ProjectPath = &pp
	}
	err = s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`INSERT INTO workflow_tasks (id, workflow_id, workflow_snapshot_json, workflow_hash, project_path,
			title, text, status, pins_json, permission_json, worktree_json, state_json, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			t.ID, t.WorkflowID, t.WorkflowSnapshotJSON, t.WorkflowHash, t.ProjectPath,
			t.Title, t.Text, t.Status, t.PinsJSON, t.PermissionJSON, t.WorktreeJSON, t.StateJSON, t.CreatedAt, t.UpdatedAt)
		return err
	})
	if err != nil {
		return Task{}, err
	}
	return t, nil
}

// GetTask 读取单个工作流任务记录。
func (s *Store) GetTask(id string) (Task, error) {
	if s == nil || s.db == nil {
		return Task{}, errors.New("存储尚未就绪")
	}
	var t Task
	err := s.db.WithSQL(func(conn *sql.DB) error {
		err := conn.QueryRow(`SELECT id, workflow_id, workflow_hash, project_path, title, text, status,
			workflow_snapshot_json, pins_json, permission_json, worktree_json, state_json, created_at, updated_at
			FROM workflow_tasks WHERE id=?`, id).
			Scan(&t.ID, &t.WorkflowID, &t.WorkflowHash, &t.ProjectPath, &t.Title, &t.Text, &t.Status,
				&t.WorkflowSnapshotJSON, &t.PinsJSON, &t.PermissionJSON, &t.WorktreeJSON, &t.StateJSON, &t.CreatedAt, &t.UpdatedAt)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrTaskNotFound
		}
		return err
	})
	return t, err
}

// SaveTaskState 覆写任务状态与顶层 status 字段，返回落库后的记录。
func (s *Store) SaveTaskState(id string, state *TaskState) (Task, error) {
	if s == nil || s.db == nil {
		return Task{}, errors.New("存储尚未就绪")
	}
	if state == nil {
		return Task{}, ErrTaskStateInvalid
	}
	raw, err := json.Marshal(state)
	if err != nil {
		return Task{}, err
	}
	updated := nowISO()
	err = s.db.WithSQL(func(conn *sql.DB) error {
		res, err := conn.Exec(`UPDATE workflow_tasks SET state_json=?, status=?, updated_at=? WHERE id=?`,
			string(raw), state.Status, updated, id)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrTaskNotFound
		}
		return nil
	})
	if err != nil {
		return Task{}, err
	}
	return s.GetTask(id)
}

// UpdateTaskDefinition 更新任务保存的工作流定义快照（例如恢复暂停任务前调高限额）。
func (s *Store) UpdateTaskDefinition(id string, def *Definition) (Task, error) {
	if s == nil || s.db == nil {
		return Task{}, errors.New("存储尚未就绪")
	}
	if def == nil {
		return Task{}, fmt.Errorf("%w：缺少工作流定义", ErrTaskStateInvalid)
	}
	snapshot, err := json.Marshal(def)
	if err != nil {
		return Task{}, err
	}
	hash := sha256Hex(string(snapshot))
	updated := nowISO()
	err = s.db.WithSQL(func(conn *sql.DB) error {
		res, err := conn.Exec(`UPDATE workflow_tasks SET workflow_snapshot_json=?, workflow_hash=?, updated_at=? WHERE id=?`,
			string(snapshot), hash, updated, id)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrTaskNotFound
		}
		return nil
	})
	if err != nil {
		return Task{}, err
	}
	return s.GetTask(id)
}

// DeleteTask 删除一条工作流任务记录。
func (s *Store) DeleteTask(id string) error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`DELETE FROM workflow_tasks WHERE id=?`, id)
		return err
	})
}

// ParseDefinitionJSON 从任务快照解析工作流定义。
func ParseDefinitionJSON(raw string) (*Definition, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, invalidf("工作流快照为空")
	}
	var def Definition
	if err := json.Unmarshal([]byte(raw), &def); err != nil {
		return nil, invalidf("工作流快照解析失败：%v", err)
	}
	if err := NormalizeDefinition(&def); err != nil {
		return nil, err
	}
	return &def, nil
}

// ParseTaskState 从任务记录解析运行状态。
func ParseTaskState(t Task) (*TaskState, error) {
	if strings.TrimSpace(t.StateJSON) == "" || strings.TrimSpace(t.StateJSON) == "{}" {
		return &TaskState{Arrows: map[string]int{}}, nil
	}
	var st TaskState
	if err := json.Unmarshal([]byte(t.StateJSON), &st); err != nil {
		return nil, fmt.Errorf("%w：%v", ErrTaskStateInvalid, err)
	}
	if st.Arrows == nil {
		st.Arrows = map[string]int{}
	}
	return &st, nil
}
