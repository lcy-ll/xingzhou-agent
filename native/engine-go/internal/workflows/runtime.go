// 工作流任务编排服务：把纯状态机与持久化、步骤会话执行器串起来。
package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

// StartOptions 是启动工作流任务时由调用方提供的参数。
type StartOptions struct {
	ProjectPath    string
	Title          string
	Text           string
	PinsJSON       string
	PermissionJSON string
	WorktreeJSON   *string
	// 本次执行的熔断覆盖（0 表示沿用工作流定义）。
	MaxRounds          int
	MaxDurationMinutes int
}

// RunStepRequest 描述启动一个步骤会话所需的信息。
type RunStepRequest struct {
	TaskID       string
	TaskTitle    string
	TaskText     string
	ProjectPath  string
	WorkflowName string
	RoundID      string
	StepID       string
	StepName     string
	Attempt      int
	Prompt       string
	// FallbackOutcome 在步骤只定义了一个 outcome 且不要求文档时非空：
	// 若步骤会话正常结束却没有调用 report_step，执行器可用它自动回报，避免任务卡住。
	FallbackOutcome string
	// PlanOnly 与 RequireApproval 来自任务的 permissionJson 配置，传给步骤会话执行器。
	PlanOnly        bool
	RequireApproval bool
	// 步骤级配置：来自节点 pin 或定义里的 agent/model/effort/permission/model_hint。
	AgentID        string
	ModelID        string
	Effort         string
	ModelHint      string
	PermissionMode string
	// SessionModel 是发起会话选的模型（步骤默认智能体跟随发起会话时使用）。
	SessionModel string
	// Auto 为 true 时由执行器按 model_hint 自动挑选模型。
	Auto bool
}

// taskPermission 描述任务级权限配置（workflow_tasks.permission_json）。
type taskPermission struct {
	PlanOnly        bool   `json:"planOnly"`
	RequireApproval bool   `json:"requireApproval"`
	Mode            string `json:"mode,omitempty"`
	SessionModel    string `json:"sessionModel,omitempty"`
	Auto            bool   `json:"auto,omitempty"`
}

// stepPin 是蓝图节点上的单独配置（workflow_tasks.pins_json），按步骤 id 索引。
type stepPin struct {
	AgentID    string `json:"agentId,omitempty"`
	ModelID    string `json:"modelId,omitempty"`
	Effort     string `json:"effort,omitempty"`
	Permission string `json:"permission,omitempty"`
}

// parseStepPins 解析 pins_json：支持按步骤 id 索引的对象；空值或旧版数组返回空表。
func parseStepPins(raw string) map[string]stepPin {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "[]" || raw == "{}" {
		return map[string]stepPin{}
	}
	var pins map[string]stepPin
	if err := json.Unmarshal([]byte(raw), &pins); err != nil {
		return map[string]stepPin{}
	}
	return pins
}

// effectivePermission 合并节点 pin、步骤定义与任务级权限，返回最终模式与旧版兼容开关。
func effectivePermission(perm taskPermission, pin stepPin, step *Step) (mode string, planOnly, requireApproval bool) {
	mode = strings.TrimSpace(pin.Permission)
	if mode == "" && step != nil {
		mode = strings.TrimSpace(step.Permission)
	}
	if mode == "" {
		mode = strings.TrimSpace(perm.Mode)
	}
	planOnly, requireApproval = perm.PlanOnly, perm.RequireApproval
	switch mode {
	case PermissionRead:
		planOnly, requireApproval = true, true
	case PermissionWorkspace:
		planOnly, requireApproval = false, true
	case PermissionAutoReview:
		planOnly, requireApproval = false, true
	case PermissionFull:
		planOnly, requireApproval = false, false
	}
	return mode, planOnly, requireApproval
}

// StepExecutor 由运行时实现：为步骤创建 task_step 会话并异步执行 Prompt。
// StartStep 必须尽快返回会话 id，不能同步回调 Service 的 ReportStep / FailRound。
type StepExecutor interface {
	StartStep(ctx context.Context, req RunStepRequest) (sessionID string, err error)
	CancelSteps(ctx context.Context, sessionIDs []string) error
}

// Service 串行化工作流任务的状态变更，保证状态机、持久化与步骤会话启动一致。
type Service struct {
	store    *Store
	executor StepExecutor
	mu       sync.Mutex
	now      func() time.Time
}

// NewService 创建工作流编排服务；executor 为 nil 时步骤轮次不会被拉起（仅适合只读/测试）。
func NewService(store *Store, executor StepExecutor) *Service {
	return &Service{store: store, executor: executor, now: time.Now}
}

// SetClock 注入时钟，供测试使用。
func (s *Service) SetClock(fn func() time.Time) {
	if fn != nil {
		s.now = fn
	}
}

type runContext struct {
	task  Task
	def   *Definition
	state *TaskState
	now   time.Time
}

func (s *Service) load(taskID string) (*runContext, error) {
	if s == nil || s.store == nil {
		return nil, errors.New("工作流服务尚未就绪")
	}
	task, err := s.store.GetTask(taskID)
	if err != nil {
		return nil, err
	}
	def, err := ParseDefinitionJSON(task.WorkflowSnapshotJSON)
	if err != nil {
		return nil, err
	}
	state, err := ParseTaskState(task)
	if err != nil {
		return nil, err
	}
	return &runContext{task: task, def: def, state: state, now: s.now()}, nil
}

// StartTask 启动一个已批准的工作流任务，并立即拉起入口步骤的会话。
func (s *Service) StartTask(ctx context.Context, workflowID string, opts StartOptions) (Task, error) {
	if s == nil || s.store == nil {
		return Task{}, errors.New("工作流服务尚未就绪")
	}
	wf, def, err := s.store.EnsureApproved(workflowID)
	if err != nil {
		return Task{}, err
	}
	if opts.MaxRounds > 0 {
		next := opts.MaxRounds
		if next > MaxMaxRounds {
			next = MaxMaxRounds
		}
		def.Limits.MaxRounds = next
	}
	if opts.MaxDurationMinutes > 0 {
		next := opts.MaxDurationMinutes
		if next > MaxMaxMinutes {
			next = MaxMaxMinutes
		}
		def.Limits.MaxDurationMinutes = next
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	state, err := StartTask(def, now)
	if err != nil {
		return Task{}, err
	}
	task, err := s.store.CreateTask(TaskCreate{
		WorkflowID:     wf.ID,
		Definition:     def,
		ProjectPath:    opts.ProjectPath,
		Title:          opts.Title,
		Text:           opts.Text,
		PinsJSON:       opts.PinsJSON,
		PermissionJSON: opts.PermissionJSON,
		WorktreeJSON:   opts.WorktreeJSON,
		State:          state,
		Now:            now,
	})
	if err != nil {
		return Task{}, err
	}
	rc := &runContext{task: task, def: def, state: state, now: now}
	if err := s.drive(ctx, rc); err != nil {
		return Task{}, err
	}
	return s.save(rc)
}

// ReportStep 处理步骤会话的 report_step 回报并推进任务。
func (s *Service) ReportStep(ctx context.Context, taskID string, in ReportInput) (Task, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rc, err := s.load(taskID)
	if err != nil {
		return Task{}, err
	}
	if err := Report(rc.state, rc.def, in, rc.now); err != nil {
		return Task{}, err
	}
	if err := s.drive(ctx, rc); err != nil {
		return Task{}, err
	}
	return s.save(rc)
}

// ResolveGate 处理用户对人工步骤或协作步骤的操作并推进任务。
func (s *Service) ResolveGate(ctx context.Context, taskID string, in GateInput) (Task, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rc, err := s.load(taskID)
	if err != nil {
		return Task{}, err
	}
	if err := ResolveGate(rc.state, rc.def, in, rc.now); err != nil {
		return Task{}, err
	}
	if err := s.drive(ctx, rc); err != nil {
		return Task{}, err
	}
	return s.save(rc)
}

// FailStepRound 标记步骤会话执行失败并继续尝试后续步骤。
func (s *Service) FailStepRound(ctx context.Context, taskID, roundID, message string) (Task, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rc, err := s.load(taskID)
	if err != nil {
		return Task{}, err
	}
	if err := FailRound(rc.state, rc.def, roundID, message, rc.now); err != nil {
		return Task{}, err
	}
	if err := s.drive(ctx, rc); err != nil {
		return Task{}, err
	}
	return s.save(rc)
}

// ResumeTask 为暂停中的任务调高轮次/时长限额后继续执行等待队列中的步骤。
func (s *Service) ResumeTask(ctx context.Context, taskID string, extendRounds, extendMinutes int) (Task, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rc, err := s.load(taskID)
	if err != nil {
		return Task{}, err
	}
	if rc.state.Status != TaskStatusPaused {
		return rc.task, nil
	}
	changed := false
	if extendRounds > 0 {
		next := rc.def.Limits.MaxRounds + extendRounds
		if next > MaxMaxRounds {
			next = MaxMaxRounds
		}
		if next != rc.def.Limits.MaxRounds {
			rc.def.Limits.MaxRounds = next
			changed = true
		}
	}
	if extendMinutes > 0 {
		next := rc.def.Limits.MaxDurationMinutes + extendMinutes
		if next > MaxMaxMinutes {
			next = MaxMaxMinutes
		}
		if next != rc.def.Limits.MaxDurationMinutes {
			rc.def.Limits.MaxDurationMinutes = next
			changed = true
		}
	}
	if changed {
		updated, uErr := s.store.UpdateTaskDefinition(taskID, rc.def)
		if uErr != nil {
			return Task{}, uErr
		}
		rc.task = updated
	}
	if err := ResumeTask(rc.state, rc.def, rc.now); err != nil {
		return Task{}, err
	}
	if err := s.drive(ctx, rc); err != nil {
		return Task{}, err
	}
	return s.save(rc)
}

// CancelTask 取消任务并中止所有仍在执行的步骤会话。
func (s *Service) CancelTask(ctx context.Context, taskID string) (Task, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rc, err := s.load(taskID)
	if err != nil {
		return Task{}, err
	}
	var sessionIDs []string
	for i := range rc.state.Rounds {
		r := &rc.state.Rounds[i]
		if (r.Status == RoundRunning || r.Status == RoundNeedsYou) && r.SessionID != "" {
			sessionIDs = append(sessionIDs, r.SessionID)
		}
	}
	CancelTask(rc.state, rc.now)
	if s.executor != nil && len(sessionIDs) > 0 {
		_ = s.executor.CancelSteps(ctx, sessionIDs)
	}
	return s.save(rc)
}

// drive 拉起所有尚未绑定会话的 running 轮次，并在启动失败时按执行失败处理，直到没有新轮次可启动。
func (s *Service) drive(ctx context.Context, rc *runContext) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if s.executor != nil {
		var perm taskPermission
		if strings.TrimSpace(rc.task.PermissionJSON) != "" {
			_ = json.Unmarshal([]byte(rc.task.PermissionJSON), &perm)
		}
		pins := parseStepPins(rc.task.PinsJSON)
		for round := 0; round < 1000; round++ {
			var pending []Round
			for _, r := range rc.state.Rounds {
				if r.Status == RoundRunning && r.SessionID == "" {
					pending = append(pending, r)
				}
			}
			if len(pending) == 0 {
				break
			}
			for _, r := range pending {
				step := rc.def.StepByID(r.StepID)
				if step == nil {
					if err := FailRound(rc.state, rc.def, r.ID, "步骤定义缺失", rc.now); err != nil {
						return err
					}
					continue
				}
				prompt := BuildStepPrompt(StepPromptInput{
					Definition: rc.def,
					State:      rc.state,
					Round:      &r,
					TaskTitle:  rc.task.Title,
					TaskText:   rc.task.Text,
					Project:    ptrValue(rc.task.ProjectPath),
					Worktree:   ptrValue(rc.task.WorktreeJSON),
				})
				fallback := ""
				if len(step.Outcomes) == 1 && step.HandIn != HandInDocument {
					fallback = step.Outcomes[0].Name
				}
				pin := pins[step.ID]
				mode, planOnly, requireApproval := effectivePermission(perm, pin, step)
				req := RunStepRequest{
					TaskID:          rc.task.ID,
					TaskTitle:       rc.task.Title,
					TaskText:        rc.task.Text,
					ProjectPath:     ptrValue(rc.task.ProjectPath),
					WorkflowName:    rc.def.Name,
					RoundID:         r.ID,
					StepID:          step.ID,
					StepName:        step.Name,
					Attempt:         r.Attempt,
					Prompt:          prompt,
					FallbackOutcome: fallback,
					PlanOnly:        planOnly,
					RequireApproval: requireApproval,
					AgentID:         firstNonEmpty(pin.AgentID, step.Agent),
					ModelID:         firstNonEmpty(pin.ModelID, step.Model),
					Effort:          firstNonEmpty(pin.Effort, step.Effort),
					ModelHint:       step.ModelHint,
					PermissionMode:  mode,
					SessionModel:    perm.SessionModel,
					Auto:            perm.Auto,
				}
				sessionID, err := s.executor.StartStep(ctx, req)
				if err == nil && strings.TrimSpace(sessionID) == "" {
					err = fmt.Errorf("步骤会话启动失败：执行器未返回会话 id")
				}
				if err != nil {
					if failErr := FailRound(rc.state, rc.def, r.ID, err.Error(), rc.now); failErr != nil {
						return failErr
					}
					continue
				}
				if attachErr := AttachSession(rc.state, r.ID, sessionID); attachErr != nil {
					return attachErr
				}
			}
		}
	}
	return nil
}

func (s *Service) save(rc *runContext) (Task, error) {
	task, err := s.store.SaveTaskState(rc.task.ID, rc.state)
	if err != nil {
		return Task{}, err
	}
	rc.task = task
	return task, nil
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func ptrValue(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}
