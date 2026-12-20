// 工作流步骤执行器：用统一 task.Runner 驱动 task_step 会话，并把 report_step 工具回调接入状态机。
package workflows

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

// RunnerExecutor 实现 StepExecutor：为每个步骤创建 sessions(kind=task_step) 行、
// 写入 thread_entries、通过 task.Runner 执行步骤提示词，并把 report_step 工具调用交回 Service。
type RunnerExecutor struct {
	baseCtx context.Context
	db      *storage.DB
	runner  task.Runner

	mu     sync.Mutex
	active map[string]context.CancelFunc

	hmu      sync.RWMutex
	onReport func(ctx context.Context, taskID string, in ReportInput) (Task, error)
	onFail   func(ctx context.Context, taskID, roundID, message string) error

	wg sync.WaitGroup
}

// NewRunnerExecutor 创建步骤执行器；baseCtx 决定后台会话生命周期，取消任务由 CancelSteps 单独控制。
func NewRunnerExecutor(baseCtx context.Context, db *storage.DB, runner task.Runner) *RunnerExecutor {
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	return &RunnerExecutor{baseCtx: baseCtx, db: db, runner: runner, active: map[string]context.CancelFunc{}}
}

// Bind 注入回报与失败回调，通常在 Service 创建后调用一次。
func (e *RunnerExecutor) Bind(
	onReport func(ctx context.Context, taskID string, in ReportInput) (Task, error),
	onFail func(ctx context.Context, taskID, roundID, message string) error,
) {
	e.hmu.Lock()
	e.onReport = onReport
	e.onFail = onFail
	e.hmu.Unlock()
}

// Wait 等待所有后台步骤会话结束，供引擎退出前收尾。
func (e *RunnerExecutor) Wait() {
	e.wg.Wait()
}

// StartStep 创建步骤会话并异步执行；立即返回会话 id，不在当前协程里等待执行完成。
func (e *RunnerExecutor) StartStep(_ context.Context, req RunStepRequest) (string, error) {
	if e == nil || e.db == nil || e.runner == nil {
		return "", errors.New("工作流步骤执行器尚未就绪")
	}
	projPath := strings.TrimSpace(req.ProjectPath)
	if projPath != "" {
		if info, err := os.Stat(projPath); err != nil || !info.IsDir() {
			return "", fmt.Errorf("项目目录不可用：%s", projPath)
		}
	}
	modelID := e.pickModel()
	if modelID == "" {
		return "", errors.New("没有可用模型，请先在设置中配置模型后再执行工作流步骤")
	}
	sessionID := newID("sess")
	now := nowISO()
	title := strings.TrimSpace(req.WorkflowName + " · " + req.StepName)
	if title == "·" || title == "" {
		title = "工作流步骤"
	}
	var nullableProject any
	if projPath != "" {
		nullableProject = projPath
	}
	err := e.db.WithSQL(func(conn *sql.DB) error {
		if _, err := conn.Exec(`INSERT INTO sessions (
			id, kind, origin, project_path, agent_id, model, effort, mode, title, status, task_id, step_id, created_at, updated_at
		) VALUES (?, 'task_step', 'task', ?, '', ?, '', 'step', ?, 'running', ?, ?, ?, ?)`,
			sessionID, nullableProject, modelID, title, req.TaskID, req.RoundID, now, now); err != nil {
			return err
		}
		return appendThreadEntry(conn, sessionID, "user", map[string]any{
			"text": req.Prompt,
			"step": req.StepID,
		})
	})
	if err != nil {
		return "", err
	}

	sctx, cancel := context.WithCancel(e.baseCtx)
	e.mu.Lock()
	e.active[sessionID] = cancel
	e.mu.Unlock()

	e.wg.Add(1)
	go func() {
		defer e.wg.Done()
		e.runStep(sctx, req, sessionID, projPath, modelID)
		e.mu.Lock()
		delete(e.active, sessionID)
		e.mu.Unlock()
		cancel()
	}()
	return sessionID, nil
}

// CancelSteps 取消仍在运行的步骤会话上下文。
func (e *RunnerExecutor) CancelSteps(_ context.Context, sessionIDs []string) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, id := range sessionIDs {
		if cancel, ok := e.active[id]; ok {
			cancel()
		}
	}
	return nil
}

func (e *RunnerExecutor) runStep(ctx context.Context, req RunStepRequest, sessionID, projPath, modelID string) {
	proj := &task.Project{ID: newID("wfproj"), Path: projPath}
	if projPath != "" {
		proj.Name = filepath.Base(projPath)
		if wr, ok := e.runner.(task.WorkspaceRunner); ok {
			if canonical, key, err := wr.ResolveProject(projPath); err == nil {
				proj.Path = canonical
				proj.DirectoryKey = key
			}
		}
	} else {
		proj = nil
	}

	var reportedMu sync.Mutex
	reported := false
	markReported := func() {
		reportedMu.Lock()
		reported = true
		reportedMu.Unlock()
	}
	isReported := func() bool {
		reportedMu.Lock()
		defer reportedMu.Unlock()
		return reported
	}

	e.hmu.RLock()
	onReport := e.onReport
	onFail := e.onFail
	e.hmu.RUnlock()

	input := task.RunInput{
		ID:              newID("wfrun"),
		Scenario:        "reply",
		SessionID:       sessionID,
		ModelID:         modelID,
		PlanOnly:        req.PlanOnly,
		RequireApproval: req.RequireApproval,
		Project:         proj,
		Turns:           []task.Turn{{Role: "user", Text: req.Prompt}},
		OnReportStep: func(rctx context.Context, r task.ReportStepRequest) (task.ReportStepResult, error) {
			if onReport == nil {
				return task.ReportStepResult{}, errors.New("工作流回报通道尚未就绪")
			}
			updated, err := onReport(rctx, req.TaskID, ReportInput{
				RoundID:      req.RoundID,
				SessionID:    sessionID,
				Outcome:      r.Outcome,
				Note:         r.Note,
				DocumentRef:  r.DocumentRef,
				Deliverables: r.Deliverables,
			})
			if err != nil {
				return task.ReportStepResult{}, err
			}
			markReported()
			return task.ReportStepResult{Accepted: true, TaskStatus: updated.Status}, nil
		},
	}

	if req.RequireApproval {
		// 工作流步骤暂不弹交互审批卡：显式要求审批的任务默认拒绝需要审批的操作。
		input.Approve = func(context.Context, task.ApprovalRequest) (bool, error) { return false, nil }
	}

	var buf strings.Builder
	runErr := e.runner.Run(ctx, input, func(u task.Update) {
		if u.Text != "" {
			buf.WriteString(u.Text)
		}
		if u.ToolName != "" && (u.ToolStatus == "completed" || u.ToolStatus == "failed") {
			e.appendEntry(sessionID, "tool", map[string]any{
				"name":   u.ToolName,
				"status": u.ToolStatus,
				"detail": u.ToolDetail,
				"output": truncateStepText(u.ToolOutput, 1200),
			})
		}
	})
	text := strings.TrimSpace(buf.String())
	if text != "" {
		e.appendEntry(sessionID, "assistant", map[string]any{"text": text})
	}

	sessionStatus := "idle"
	switch {
	case ctx.Err() != nil:
		if text == "" {
			e.appendEntry(sessionID, "system", map[string]any{"text": "步骤会话已取消", "cancelled": true})
		}
	case runErr != nil && !isReported():
		msg := stepErrorMessage(runErr)
		e.appendEntry(sessionID, "system", map[string]any{"text": msg, "error": true})
		sessionStatus = "failed"
		if onFail != nil {
			if failErr := onFail(context.Background(), req.TaskID, req.RoundID, msg); failErr != nil {
				e.appendEntry(sessionID, "system", map[string]any{"text": "记录步骤失败状态出错：" + failErr.Error(), "error": true})
			}
		}
	case runErr != nil && isReported():
		e.appendEntry(sessionID, "system", map[string]any{"text": "回报后会话结束带错误：" + stepErrorMessage(runErr)})
	case !isReported():
		e.handleUnreported(req, sessionID, text, onReport, onFail, &sessionStatus)
	}

	e.touchSession(sessionID, sessionStatus)
}

// handleUnreported 处理步骤会话正常结束但未调用 report_step 的情况：单 outcome 步骤自动回报，其余标记失败。
func (e *RunnerExecutor) handleUnreported(
	req RunStepRequest,
	sessionID, text string,
	onReport func(ctx context.Context, taskID string, in ReportInput) (Task, error),
	onFail func(ctx context.Context, taskID, roundID, message string) error,
	sessionStatus *string,
) {
	fallback := strings.TrimSpace(req.FallbackOutcome)
	if fallback == "" || onReport == nil {
		msg := "步骤会话结束时没有调用 report_step 提交结果"
		e.appendEntry(sessionID, "system", map[string]any{"text": msg, "error": true})
		*sessionStatus = "failed"
		if onFail != nil {
			_ = onFail(context.Background(), req.TaskID, req.RoundID, msg)
		}
		return
	}
	if _, err := onReport(context.Background(), req.TaskID, ReportInput{
		RoundID:   req.RoundID,
		SessionID: sessionID,
		Outcome:   fallback,
		Note:      text,
	}); err != nil {
		msg := "步骤未调用 report_step，自动回报也失败：" + err.Error()
		e.appendEntry(sessionID, "system", map[string]any{"text": msg, "error": true})
		*sessionStatus = "failed"
		if onFail != nil {
			_ = onFail(context.Background(), req.TaskID, req.RoundID, msg)
		}
		return
	}
	e.appendEntry(sessionID, "system", map[string]any{
		"text":    fmt.Sprintf("步骤未调用 report_step，已按唯一 outcome「%s」自动回报", fallback),
		"auto":    true,
		"outcome": fallback,
	})
}

// pickModel 选择步骤会话使用的模型：沿用与 Bot 相同的约定，取执行器当前可用模型列表中的第一个。
func (e *RunnerExecutor) pickModel() string {
	if e == nil || e.runner == nil {
		return ""
	}
	models := e.runner.Models()
	if len(models) == 0 {
		return ""
	}
	return strings.TrimSpace(models[0].ID)
}

func stepErrorMessage(err error) string {
	if err == nil {
		return ""
	}
	var pe *task.Error
	if errors.As(err, &pe) && pe.Message != "" {
		return pe.Message
	}
	return err.Error()
}

func (e *RunnerExecutor) touchSession(sessionID, status string) {
	now := nowISO()
	_ = e.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`UPDATE sessions SET status=?, updated_at=? WHERE id=?`, status, now, sessionID)
		return err
	})
}

func (e *RunnerExecutor) appendEntry(sessionID, kind string, payload map[string]any) {
	_ = e.db.WithSQL(func(conn *sql.DB) error {
		return appendThreadEntry(conn, sessionID, kind, payload)
	})
}

// appendThreadEntry 在单个连接回调内分配下一个 seq 并写入 thread_entries。
func appendThreadEntry(conn *sql.DB, sessionID, kind string, payload map[string]any) error {
	if payload == nil {
		payload = map[string]any{}
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	var next int
	if err := conn.QueryRow(`SELECT COALESCE(MAX(seq), 0) + 1 FROM thread_entries WHERE session_id=?`, sessionID).Scan(&next); err != nil {
		return err
	}
	_, err = conn.Exec(`INSERT INTO thread_entries (session_id, seq, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`,
		sessionID, next, kind, string(raw), nowISO())
	return err
}

func truncateStepText(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	return string(runes[:maxRunes]) + "…"
}
