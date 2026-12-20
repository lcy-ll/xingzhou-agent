package workflows

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/settings"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

type fakeStepRunner struct {
	mu  sync.Mutex
	run func(ctx context.Context, input task.RunInput, emit func(task.Update)) error
}

func (f *fakeStepRunner) Models() []task.Model {
	return []task.Model{{ID: "test-model", Name: "Test Model"}}
}
func (f *fakeStepRunner) Validate(string, *string) error { return nil }
func (f *fakeStepRunner) Run(ctx context.Context, in task.RunInput, emit func(task.Update)) error {
	return f.run(ctx, in, emit)
}

func openTestEnv(t *testing.T) (*storage.DB, *Store) {
	t.Helper()
	db, err := storage.Open(t.TempDir() + "/profile")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db, NewStore(db)
}

func threadEntries(t *testing.T, db *storage.DB, sessionID string) []map[string]any {
	t.Helper()
	var out []map[string]any
	err := db.WithSQL(func(conn *sql.DB) error {
		rows, err := conn.Query(`SELECT kind, payload_json FROM thread_entries WHERE session_id=? ORDER BY seq`, sessionID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var kind, payload string
			if err := rows.Scan(&kind, &payload); err != nil {
				return err
			}
			out = append(out, map[string]any{"kind": kind, "payload": payload})
		}
		return rows.Err()
	})
	if err != nil {
		t.Fatalf("读取 thread_entries 失败: %v", err)
	}
	return out
}

func sessionStatus(t *testing.T, db *storage.DB, sessionID string) string {
	t.Helper()
	status := ""
	err := db.WithSQL(func(conn *sql.DB) error {
		return conn.QueryRow(`SELECT status FROM sessions WHERE id=?`, sessionID).Scan(&status)
	})
	if err != nil {
		t.Fatalf("读取会话状态失败: %v", err)
	}
	return status
}

func waitTaskStatus(t *testing.T, store *Store, taskID string, want string, timeout time.Duration) Task {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		item, err := store.GetTask(taskID)
		if err != nil {
			t.Fatalf("读取任务失败: %v", err)
		}
		if item.Status == want {
			return item
		}
		if time.Now().After(deadline) {
			t.Fatalf("等待状态 %s 超时，当前 %s: %s", want, item.Status, item.StateJSON)
		}
		time.Sleep(15 * time.Millisecond)
	}
}

const execLinearYAML = `name: 执行线性
steps:
  - id: a
    prompt: 先做 A
    outcomes:
      - name: ok
        to: b
  - id: b
    prompt: 再做 B
    outcomes:
      - name: ok
        to: end
`

func TestRunnerExecutorRunsLinearWithReportStep(t *testing.T) {
	db, store := openTestEnv(t)
	exec := NewRunnerExecutor(context.Background(), db, &fakeStepRunner{
		run: func(ctx context.Context, in task.RunInput, emit func(task.Update)) error {
			prompt := in.Turns[0].Text
			emit(task.Update{Text: "完成步骤输出"})
			if strings.Contains(prompt, "步骤「b」") {
				_, err := in.OnReportStep(ctx, task.ReportStepRequest{Outcome: "ok", Note: "B 完成"})
				return err
			}
			res, err := in.OnReportStep(ctx, task.ReportStepRequest{Outcome: "ok", Note: "A 完成"})
			if err != nil {
				return err
			}
			if !res.Accepted {
				return errors.New("report_step 未被接受")
			}
			return nil
		},
	})
	svc := NewService(store, exec)
	exec.Bind(
		func(rctx context.Context, taskID string, in ReportInput) (Task, error) {
			return svc.ReportStep(rctx, taskID, in)
		},
		func(rctx context.Context, taskID, roundID, message string) error {
			_, err := svc.FailStepRound(rctx, taskID, roundID, message)
			return err
		},
	)
	wf := approvedWorkflow(t, store, execLinearYAML)
	started, err := svc.StartTask(context.Background(), wf.ID, StartOptions{Title: "线性执行"})
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	exec.Wait()
	done := waitTaskStatus(t, store, started.ID, TaskStatusDone, 2*time.Second)
	state, err := ParseTaskState(done)
	if err != nil {
		t.Fatalf("状态解析失败: %v", err)
	}
	if len(state.Rounds) != 2 || state.Rounds[0].Status != RoundDone || state.Rounds[1].Outcome != "ok" {
		t.Fatalf("轮次状态异常: %+v", state.Rounds)
	}
	if state.Rounds[0].SessionID == "" || state.Rounds[1].SessionID == "" || state.Rounds[0].SessionID == state.Rounds[1].SessionID {
		t.Fatalf("两步应有独立会话 id: %+v", state.Rounds)
	}
	for _, r := range state.Rounds {
		if got := sessionStatus(t, db, r.SessionID); got != "idle" {
			t.Fatalf("会话 %s 结束状态应为 idle，实际 %s", r.SessionID, got)
		}
		entries := threadEntries(t, db, r.SessionID)
		if len(entries) < 2 {
			t.Fatalf("会话 %s 应至少有 user 与 assistant 记录: %+v", r.SessionID, entries)
		}
		if entries[0]["kind"] != "user" || entries[len(entries)-1]["kind"] != "assistant" {
			t.Fatalf("会话 %s 条目顺序异常: %+v", r.SessionID, entries)
		}
	}
}

func TestRunnerExecutorAutoFallbackSingleOutcome(t *testing.T) {
	db, store := openTestEnv(t)
	exec := NewRunnerExecutor(context.Background(), db, &fakeStepRunner{
		run: func(_ context.Context, _ task.RunInput, emit func(task.Update)) error {
			emit(task.Update{Text: "做完了但没有调用工具"})
			return nil
		},
	})
	svc := NewService(store, exec)
	exec.Bind(
		func(rctx context.Context, taskID string, in ReportInput) (Task, error) {
			return svc.ReportStep(rctx, taskID, in)
		},
		func(rctx context.Context, taskID, roundID, message string) error {
			_, err := svc.FailStepRound(rctx, taskID, roundID, message)
			return err
		},
	)
	wf := approvedWorkflow(t, store, execLinearYAML)
	started, err := svc.StartTask(context.Background(), wf.ID, StartOptions{Title: "自动回报"})
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	exec.Wait()
	done := waitTaskStatus(t, store, started.ID, TaskStatusDone, 2*time.Second)
	state, _ := ParseTaskState(done)
	if len(state.Rounds) != 2 {
		t.Fatalf("两步都应自动回报完成: %+v", state.Rounds)
	}
	if state.Rounds[0].Note != "做完了但没有调用工具" || state.Rounds[0].Outcome != "ok" {
		t.Fatalf("自动回报应带最终文本与唯一 outcome: %+v", state.Rounds[0])
	}
	found := false
	for _, e := range threadEntries(t, db, state.Rounds[0].SessionID) {
		if e["kind"] == "system" && strings.Contains(e["payload"].(string), "自动回报") {
			found = true
		}
	}
	if !found {
		t.Fatalf("应记录自动回报说明条目")
	}
}

func TestRunnerExecutorRunnerErrorMarksFailed(t *testing.T) {
	db, store := openTestEnv(t)
	exec := NewRunnerExecutor(context.Background(), db, &fakeStepRunner{
		run: func(_ context.Context, _ task.RunInput, _ func(task.Update)) error {
			return errors.New("模型调用失败")
		},
	})
	svc := NewService(store, exec)
	exec.Bind(
		func(rctx context.Context, taskID string, in ReportInput) (Task, error) {
			return svc.ReportStep(rctx, taskID, in)
		},
		func(rctx context.Context, taskID, roundID, message string) error {
			_, err := svc.FailStepRound(rctx, taskID, roundID, message)
			return err
		},
	)
	wf := approvedWorkflow(t, store, execLinearYAML)
	started, err := svc.StartTask(context.Background(), wf.ID, StartOptions{Title: "失败"})
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	exec.Wait()
	done := waitTaskStatus(t, store, started.ID, TaskStatusFailed, 2*time.Second)
	state, _ := ParseTaskState(done)
	if len(state.Rounds) != 1 || state.Rounds[0].Status != RoundError || !strings.Contains(state.Rounds[0].Error, "模型调用失败") {
		t.Fatalf("失败轮次异常: %+v", state.Rounds)
	}
	if got := sessionStatus(t, db, state.Rounds[0].SessionID); got != "failed" {
		t.Fatalf("会话状态应为 failed，实际 %s", got)
	}
}

func TestRunnerExecutorCancelStopsRunningStep(t *testing.T) {
	db, store := openTestEnv(t)
	startedCh := make(chan struct{})
	exec := NewRunnerExecutor(context.Background(), db, &fakeStepRunner{
		run: func(ctx context.Context, _ task.RunInput, _ func(task.Update)) error {
			close(startedCh)
			<-ctx.Done()
			return ctx.Err()
		},
	})
	svc := NewService(store, exec)
	exec.Bind(
		func(rctx context.Context, taskID string, in ReportInput) (Task, error) {
			return svc.ReportStep(rctx, taskID, in)
		},
		func(rctx context.Context, taskID, roundID, message string) error {
			_, err := svc.FailStepRound(rctx, taskID, roundID, message)
			return err
		},
	)
	wf := approvedWorkflow(t, store, execLinearYAML)
	started, err := svc.StartTask(context.Background(), wf.ID, StartOptions{Title: "取消"})
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	select {
	case <-startedCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("步骤会话未启动")
	}
	cancelled, err := svc.CancelTask(context.Background(), started.ID)
	if err != nil {
		t.Fatalf("取消失败: %v", err)
	}
	if cancelled.Status != TaskStatusCancelled {
		t.Fatalf("取消后状态应为 cancelled: %s", cancelled.Status)
	}
	exec.Wait()
	state, _ := ParseTaskState(cancelled)
	if got := sessionStatus(t, db, state.Rounds[0].SessionID); got != "idle" {
		t.Fatalf("取消后会话状态应为 idle，实际 %s", got)
	}
}

func TestRunnerExecutorUsesDefaultModelAndPermissions(t *testing.T) {
	db, store := openTestEnv(t)
	var captured task.RunInput
	exec := NewRunnerExecutor(context.Background(), db, &fakeStepRunner{
		run: func(ctx context.Context, in task.RunInput, emit func(task.Update)) error {
			captured = in
			emit(task.Update{Text: "ok"})
			_, err := in.OnReportStep(ctx, task.ReportStepRequest{Outcome: "ok", Note: "done"})
			return err
		},
	})
	svc := NewService(store, exec)
	exec.Bind(
		func(rctx context.Context, taskID string, in ReportInput) (Task, error) {
			return svc.ReportStep(rctx, taskID, in)
		},
		func(rctx context.Context, taskID, roundID, message string) error {
			_, err := svc.FailStepRound(rctx, taskID, roundID, message)
			return err
		},
	)
	wf := approvedWorkflow(t, store, `name: 单步
steps:
  - id: solo
    outcomes:
      - name: ok
        to: end
`)
	started, err := svc.StartTask(context.Background(), wf.ID, StartOptions{
		Title: "模型与权限", ProjectPath: t.TempDir(), PermissionJSON: `{"planOnly":true,"requireApproval":true}`,
	})
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	exec.Wait()
	done := waitTaskStatus(t, store, started.ID, TaskStatusDone, 2*time.Second)
	if captured.ModelID != "test-model" {
		t.Fatalf("步骤应使用默认模型 test-model，实际 %q", captured.ModelID)
	}
	if !captured.PlanOnly || !captured.RequireApproval || captured.Approve == nil {
		t.Fatalf("任务权限配置未传入步骤输入: planOnly=%v requireApproval=%v approveNil=%v", captured.PlanOnly, captured.RequireApproval, captured.Approve == nil)
	}
	if ok, _ := captured.Approve(context.Background(), task.ApprovalRequest{Tool: "run_command"}); ok {
		t.Fatalf("无交互审批时 RequireApproval 默认应拒绝")
	}
	state, _ := ParseTaskState(done)
	var model string
	if err := db.WithSQL(func(conn *sql.DB) error {
		return conn.QueryRow(`SELECT model FROM sessions WHERE id=?`, state.Rounds[0].SessionID).Scan(&model)
	}); err != nil {
		t.Fatalf("读取会话模型失败: %v", err)
	}
	if model != "test-model" {
		t.Fatalf("sessions.model 应写为 test-model，实际 %q", model)
	}
}

func TestRunnerExecutorNoModelMarksStepFailed(t *testing.T) {
	db, store := openTestEnv(t)
	exec := NewRunnerExecutor(context.Background(), db, &noModelRunner{})
	svc := NewService(store, exec)
	exec.Bind(
		func(rctx context.Context, taskID string, in ReportInput) (Task, error) {
			return svc.ReportStep(rctx, taskID, in)
		},
		func(rctx context.Context, taskID, roundID, message string) error {
			_, err := svc.FailStepRound(rctx, taskID, roundID, message)
			return err
		},
	)
	wf := approvedWorkflow(t, store, execLinearYAML)
	started, err := svc.StartTask(context.Background(), wf.ID, StartOptions{Title: "无模型"})
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	done := waitTaskStatus(t, store, started.ID, TaskStatusFailed, 2*time.Second)
	state, _ := ParseTaskState(done)
	if !strings.Contains(state.Rounds[0].Error, "没有可用模型") {
		t.Fatalf("无模型时应给出明确失败原因: %+v", state.Rounds[0])
	}
}

type noModelRunner struct{}

func (noModelRunner) Models() []task.Model           { return nil }
func (noModelRunner) Validate(string, *string) error { return nil }
func (noModelRunner) Run(context.Context, task.RunInput, func(task.Update)) error {
	return errors.New("不应被调用")
}

type multiModelRunner struct {
	mu       sync.Mutex
	captured []task.RunInput
}

func (m *multiModelRunner) Models() []task.Model {
	return []task.Model{
		{ID: "prov:fast-mini", Name: "Fast Mini"},
		{ID: "prov:strong-pro", Name: "Strong Pro"},
		{ID: "cli:c1:m1", Name: "CLI", CLIEngineID: "c1"},
	}
}
func (m *multiModelRunner) Validate(string, *string) error { return nil }
func (m *multiModelRunner) Run(ctx context.Context, in task.RunInput, emit func(task.Update)) error {
	m.mu.Lock()
	m.captured = append(m.captured, in)
	m.mu.Unlock()
	_, err := in.OnReportStep(ctx, task.ReportStepRequest{Outcome: "完成", Note: "done"})
	return err
}

func TestRunnerExecutorAppliesStepPinsPermissionsAndSessionModel(t *testing.T) {
	db, store := openTestEnv(t)
	runner := &multiModelRunner{}
	exec := NewRunnerExecutor(context.Background(), db, runner)
	svc := NewService(store, exec)
	exec.Bind(
		func(rctx context.Context, taskID string, in ReportInput) (Task, error) {
			return svc.ReportStep(rctx, taskID, in)
		},
		func(rctx context.Context, taskID, roundID, message string) error {
			_, err := svc.FailStepRound(rctx, taskID, roundID, message)
			return err
		},
	)
	wf := approvedWorkflow(t, store, `format: 2
name: 权限与节点
steps:
  - id: a
    name: 步骤A
    model_hint: fast
    outcomes:
      - name: 完成
        to: b
  - id: b
    name: 步骤B
    options:
      permission: workspace
    outcomes:
      - name: 完成
        to: end
`)
	started, err := svc.StartTask(context.Background(), wf.ID, StartOptions{
		Title:          "节点配置",
		ProjectPath:    t.TempDir(),
		PermissionJSON: `{"mode":"read","auto":true,"sessionModel":"prov:strong-pro"}`,
		PinsJSON:       `{"a":{"modelId":"prov:fast-mini","permission":"auto_review","agentId":"native"}}`,
	})
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	exec.Wait()
	waitTaskStatus(t, store, started.ID, TaskStatusDone, 2*time.Second)
	runner.mu.Lock()
	defer runner.mu.Unlock()
	if len(runner.captured) != 2 {
		t.Fatalf("应执行两个步骤，实际 %d", len(runner.captured))
	}
	first := runner.captured[0]
	if first.ModelID != "prov:fast-mini" || first.AgentID != "native" {
		t.Fatalf("节点 pin 模型/Agent 未生效: model=%s agent=%s", first.ModelID, first.AgentID)
	}
	if first.PlanOnly || !first.RequireApproval {
		t.Fatalf("pin 权限 auto_review 应覆盖任务只读: planOnly=%v require=%v", first.PlanOnly, first.RequireApproval)
	}
	if first.Approve == nil {
		t.Fatal("auto_review 权限应提供审批策略")
	}
	if ok, _ := first.Approve(context.Background(), task.ApprovalRequest{Category: "run_command", Target: "go test ./..."}); !ok {
		t.Fatal("自动审查应放行安全命令")
	}
	if ok, _ := first.Approve(context.Background(), task.ApprovalRequest{Category: "run_command", Target: "rm -rf /"}); ok {
		t.Fatal("自动审查不应放行危险命令")
	}
	// 第二步未固定模型，任务开启 Auto 时按步骤无 hint 选择首个内置模型，权限取步骤定义的 workspace（覆盖任务只读）。
	second := runner.captured[1]
	if second.ModelID != "prov:fast-mini" || second.AgentID != "native" {
		t.Fatalf("Auto 模型选择异常: model=%s agent=%s", second.ModelID, second.AgentID)
	}
	if second.PlanOnly || !second.RequireApproval {
		t.Fatalf("步骤 workspace 权限未生效: planOnly=%v require=%v", second.PlanOnly, second.RequireApproval)
	}
}

func TestPickAutoModelByHint(t *testing.T) {
	e := &RunnerExecutor{runner: &multiModelRunner{}}
	if got := e.pickAutoModel("fast"); got != "prov:fast-mini" {
		t.Fatalf("fast 提示应选快模型，实际 %s", got)
	}
	if got := e.pickAutoModel("strong"); got != "prov:strong-pro" {
		t.Fatalf("strong 提示应选强模型，实际 %s", got)
	}
	if got := e.pickAutoModel(""); got != "prov:fast-mini" {
		t.Fatalf("无提示应回退首个内置模型，实际 %s", got)
	}
}

func TestResolveStepModelUsesWorkflowPrefs(t *testing.T) {
	db, _ := openTestEnv(t)
	store, err := settings.New(db)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.SaveWorkflow(settings.WorkflowPrefs{
		Enabled: true, MaxWorkingSteps: 6, DefaultStepMode: "pinned", DefaultStepModel: "prov:strong-pro",
		AutoPool: []string{"prov:strong-pro"}, CustomModels: []settings.CustomModelTier{{Model: "prov:fast-mini", Tier: "fast"}},
	}); err != nil {
		t.Fatal(err)
	}
	e := &RunnerExecutor{db: db, runner: &multiModelRunner{}}
	if model, agent := e.resolveStepModel(RunStepRequest{SessionModel: "prov:fast-mini"}); model != "prov:strong-pro" || agent != "native" {
		t.Fatalf("固定默认步骤模型未生效: %s %s", model, agent)
	}
	if model, _ := e.resolveStepModel(RunStepRequest{Auto: true, ModelHint: "fast", SessionModel: "prov:strong-pro"}); model != "prov:fast-mini" {
		t.Fatalf("Auto 应优先按自定义档位选模型，实际 %s", model)
	}
	if model, _ := e.resolveStepModel(RunStepRequest{Auto: true, ModelHint: "strong"}); model != "prov:strong-pro" {
		t.Fatalf("Auto 候选池应生效，实际 %s", model)
	}
	if model, _ := e.resolveStepModel(RunStepRequest{ModelID: "prov:strong-pro", AgentID: "native"}); model != "native" && model != "prov:strong-pro" {
		t.Fatalf("节点固定模型应优先: %s", model)
	}
}
