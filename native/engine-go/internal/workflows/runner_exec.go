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
	"time"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/settings"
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

	limitMu      sync.Mutex
	runningSteps int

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
	modelID, agentID := e.resolveStepModel(req)
	if modelID == "" {
		return "", errors.New("没有可用模型，请先在设置中配置模型后再执行工作流步骤")
	}
	effort := strings.TrimSpace(req.Effort)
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
		) VALUES (?, 'task_step', 'task', ?, ?, ?, ?, 'step', ?, 'running', ?, ?, ?, ?)`,
			sessionID, nullableProject, agentID, modelID, effort, title, req.TaskID, req.RoundID, now, now); err != nil {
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
		if !e.acquireStepSlot(sctx) {
			e.touchSession(sessionID, "failed")
			e.mu.Lock()
			delete(e.active, sessionID)
			e.mu.Unlock()
			cancel()
			return
		}
		defer e.releaseStepSlot()
		e.runStep(sctx, req, sessionID, projPath, modelID, agentID)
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

func (e *RunnerExecutor) runStep(ctx context.Context, req RunStepRequest, sessionID, projPath, modelID, agentID string) {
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
		AgentID:         agentID,
		ModelID:         modelID,
		ReasoningEffort: strings.TrimSpace(req.Effort),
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
		// 工作流步骤不弹交互审批卡：按权限模式使用确定性的自动放行/拒绝策略。
		input.Approve = workflowApprover(req.PermissionMode, projPath)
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

// workflowPrefs 读取工作流全局设置；读取失败时使用默认值，保证调度不中断。
func (e *RunnerExecutor) workflowPrefs() settings.WorkflowPrefs {
	if e == nil || e.db == nil {
		return settings.DefaultWorkflowPrefs()
	}
	store, err := settings.New(e.db)
	if err != nil {
		return settings.DefaultWorkflowPrefs()
	}
	prefs, err := store.Workflow()
	if err != nil {
		return settings.DefaultWorkflowPrefs()
	}
	return prefs
}

// acquireStepSlot 等待全局同时进行的步骤数低于设置上限；上下文取消时返回 false。
func (e *RunnerExecutor) acquireStepSlot(ctx context.Context) bool {
	limit := e.workflowPrefs().MaxWorkingSteps
	if limit <= 0 {
		limit = settings.DefaultWorkflowPrefs().MaxWorkingSteps
	}
	for {
		e.limitMu.Lock()
		if e.runningSteps < limit {
			e.runningSteps++
			e.limitMu.Unlock()
			return true
		}
		e.limitMu.Unlock()
		select {
		case <-ctx.Done():
			return false
		case <-time.After(50 * time.Millisecond):
		}
	}
}

func (e *RunnerExecutor) releaseStepSlot() {
	e.limitMu.Lock()
	if e.runningSteps > 0 {
		e.runningSteps--
	}
	e.limitMu.Unlock()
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

// pickAutoModel 在不指定固定模型时，优先按 model_hint 关键词挑选内置模型，否则取首个内置模型。
func (e *RunnerExecutor) pickAutoModel(hint string) string {
	models := e.models()
	var native []task.Model
	for _, m := range models {
		if strings.TrimSpace(m.ID) == "" {
			continue
		}
		if m.CLIEngineID == "" && !m.GeminiDock {
			native = append(native, m)
		}
	}
	if len(native) == 0 {
		for _, m := range models {
			if id := strings.TrimSpace(m.ID); id != "" {
				return id
			}
		}
		return ""
	}
	h := strings.ToLower(strings.TrimSpace(hint))
	if h != "" {
		var fastWords, strongWords []string
		if strings.Contains(h, "fast") || strings.Contains(h, "快") || strings.Contains(h, "轻") {
			fastWords = []string{"mini", "flash", "haiku", "lite", "small", "fast"}
		}
		if strings.Contains(h, "strong") || strings.Contains(h, "强") || strings.Contains(h, "复杂") {
			strongWords = []string{"opus", "pro", "max", "strong", "r1", "ultra"}
		}
		for _, words := range [][]string{fastWords, strongWords} {
			if len(words) == 0 {
				continue
			}
			for _, m := range native {
				if hasModelToken(m, words...) {
					return m.ID
				}
			}
		}
	}
	return strings.TrimSpace(native[0].ID)
}

// hasModelToken 按分隔符切分模型 id 与名称后匹配词元，避免提供商标识（如 prov）误命中 pro 等关键字。
func hasModelToken(m task.Model, words ...string) bool {
	fields := strings.FieldsFunc(strings.ToLower(m.ID+" "+m.Name), func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r >= 0x4e00 && r <= 0x9fff)
	})
	for _, field := range fields {
		for _, word := range words {
			if field == word {
				return true
			}
		}
	}
	return false
}

func (e *RunnerExecutor) models() []task.Model {
	if e == nil || e.runner == nil {
		return nil
	}
	return e.runner.Models()
}

// resolveStepModel 按 pin/步骤定义 > Auto 提示 > 发起会话模型 > 可用列表首项的优先级确定模型与 Agent。
func (e *RunnerExecutor) resolveStepModel(req RunStepRequest) (modelID, agentID string) {
	prefs := e.workflowPrefs()
	modelID = strings.TrimSpace(req.ModelID)
	agentID = strings.TrimSpace(req.AgentID)
	if modelID == "" && req.Auto {
		modelID = pickFromCustomTiers(e.models(), prefs.CustomModels, req.ModelHint)
		if modelID == "" && len(prefs.AutoPool) > 0 {
			valid := map[string]bool{}
			for _, m := range e.models() {
				valid[strings.TrimSpace(m.ID)] = true
			}
			for _, id := range prefs.AutoPool {
				if valid[strings.TrimSpace(id)] {
					modelID = strings.TrimSpace(id)
					break
				}
			}
		}
		if modelID == "" {
			modelID = e.pickAutoModel(req.ModelHint)
		}
	}
	if modelID == "" && prefs.DefaultStepMode == "pinned" && strings.TrimSpace(prefs.DefaultStepModel) != "" {
		modelID = strings.TrimSpace(prefs.DefaultStepModel)
	}
	if modelID == "" {
		modelID = strings.TrimSpace(req.SessionModel)
	}
	if modelID == "" {
		modelID = e.pickModel()
	}
	if agentID == "" {
		agentID = defaultAgentForModel(modelID)
	}
	return modelID, agentID
}

// pickFromCustomTiers 按用户为模型标注的档位匹配 Auto 提示词。
func pickFromCustomTiers(models []task.Model, custom []settings.CustomModelTier, hint string) string {
	h := strings.ToLower(strings.TrimSpace(hint))
	want := ""
	switch {
	case strings.Contains(h, "fast") || strings.Contains(h, "快") || strings.Contains(h, "轻"):
		want = "fast"
	case strings.Contains(h, "strong") || strings.Contains(h, "强") || strings.Contains(h, "复杂"):
		want = "strong"
	}
	if want == "" {
		return ""
	}
	valid := map[string]bool{}
	for _, m := range models {
		valid[strings.TrimSpace(m.ID)] = true
	}
	for _, item := range custom {
		if item.Tier == want && valid[strings.TrimSpace(item.Model)] {
			return strings.TrimSpace(item.Model)
		}
	}
	return ""
}

// defaultAgentForModel 在未显式指定 Agent 时根据模型标识推断执行 Agent：cli:<引擎>:<模型> / gemini-app / native。
func defaultAgentForModel(modelID string) string {
	modelID = strings.TrimSpace(modelID)
	switch {
	case modelID == "":
		return ""
	case strings.HasPrefix(modelID, "cli:"):
		rest := strings.TrimPrefix(modelID, "cli:")
		if idx := strings.Index(rest, ":"); idx > 0 {
			return "cli:" + rest[:idx]
		}
		return "cli:" + rest
	case modelID == "gemini-app":
		return "gemini-app"
	default:
		return "native"
	}
}

// workflowApprover 返回工作流步骤的非交互审批策略：
// workspace 放行项目内读写、拒绝命令；auto_review 额外放行安全命令，危险操作与项目外访问一律拒绝。
func workflowApprover(mode, projectPath string) func(context.Context, task.ApprovalRequest) (bool, error) {
	mode = strings.TrimSpace(mode)
	projectPath = strings.TrimSpace(projectPath)
	return func(_ context.Context, req task.ApprovalRequest) (bool, error) {
		switch mode {
		case PermissionRead:
			return false, nil
		case PermissionWorkspace:
			if req.Category == "write_file" {
				return withinProject(req.Target, projectPath), nil
			}
			return false, nil
		case PermissionAutoReview:
			switch req.Category {
			case "write_file":
				return withinProject(req.Target, projectPath), nil
			case "run_command":
				return isSafeAutoReviewCommand(req.Target), nil
			default:
				return false, nil
			}
		default:
			return false, nil
		}
	}
}

// withinProject 判断目标路径是否位于当前项目目录内；无关项目路径（如批量补丁列表）保守拒绝。
func withinProject(target, projectPath string) bool {
	if projectPath == "" {
		return false
	}
	target = strings.TrimSpace(target)
	if target == "" || strings.ContainsAny(target, ",，;；") {
		return false
	}
	root := filepath.Clean(projectPath)
	path := filepath.Clean(target)
	if !filepath.IsAbs(path) {
		path = filepath.Join(root, path)
	}
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return false
	}
	return rel == "." || (!strings.HasPrefix(rel, ".."+string(filepath.Separator)) && rel != "..")
}

// isSafeAutoReviewCommand 按命令白名单与危险片段黑名单判断是否允许自动审查放行。
func isSafeAutoReviewCommand(line string) bool {
	line = strings.TrimSpace(line)
	if line == "" {
		return false
	}
	lower := strings.ToLower(line)
	for _, bad := range []string{"sudo ", "rm ", "rmdir ", "chmod ", "chown ", "mkfs", "dd ", "shutdown", "reboot", "kill ", "pkill", "curl", "wget", "| sh", "| bash", "|sh", "|bash", "push --force", "push -f", "reset --hard", "clean -fd", "> /", ">>/", "$(", "`", ";", "&&", "||", "|", ">", "<", "&"} {
		if strings.Contains(lower, bad) {
			return false
		}
	}
	fields := strings.Fields(line)
	if len(fields) == 0 {
		return false
	}
	switch fields[0] {
	case "git":
		if len(fields) < 2 {
			return false
		}
		switch fields[1] {
		case "status", "diff", "log", "show", "branch", "add", "commit", "checkout", "switch", "stash", "rev-parse":
			return true
		}
		return false
	case "go", "cargo":
		if len(fields) < 2 {
			return false
		}
		switch fields[1] {
		case "test", "build", "vet", "run", "list", "version", "check", "fmt":
			return true
		}
		return false
	case "npm", "pnpm", "yarn", "bun":
		if len(fields) < 2 {
			return false
		}
		switch fields[1] {
		case "test", "run", "build", "lint", "exec", "install", "add", "ci":
			return true
		}
		return false
	case "ls", "cat", "head", "tail", "wc", "pwd", "echo", "rg", "grep", "find", "make", "node", "python", "python3", "tsc", "eslint", "pytest", "swift", "xcodebuild":
		return true
	}
	return false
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
