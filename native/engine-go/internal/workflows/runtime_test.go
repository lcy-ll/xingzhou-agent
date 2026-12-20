package workflows

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

type fakeExecutor struct {
	started   []RunStepRequest
	cancelled []string
	failErr   error
	next      int
}

func (f *fakeExecutor) StartStep(_ context.Context, req RunStepRequest) (string, error) {
	if f.failErr != nil {
		return "", f.failErr
	}
	f.started = append(f.started, req)
	f.next++
	return fmt.Sprintf("sess-%d", f.next), nil
}

func (f *fakeExecutor) CancelSteps(_ context.Context, ids []string) error {
	f.cancelled = append(f.cancelled, ids...)
	return nil
}

func newTestService(t *testing.T) (*Service, *Store, *fakeExecutor) {
	t.Helper()
	store := openTestStore(t)
	exec := &fakeExecutor{}
	svc := NewService(store, exec)
	svc.SetClock(func() time.Time { return baseTime })
	return svc, store, exec
}

func approvedWorkflow(t *testing.T, store *Store, raw string) Workflow {
	t.Helper()
	wf, err := store.Create("测试流程", raw, "local")
	if err != nil {
		t.Fatalf("创建失败: %v", err)
	}
	if _, err := store.Approve(wf.ID); err != nil {
		t.Fatalf("批准失败: %v", err)
	}
	return wf
}

func TestServiceRequiresApprovalAndRunsLinear(t *testing.T) {
	svc, store, exec := newTestService(t)
	const raw = `name: 线性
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
	wf, err := store.Create("线性", raw, "local")
	if err != nil {
		t.Fatalf("创建失败: %v", err)
	}
	if _, err := svc.StartTask(context.Background(), wf.ID, StartOptions{ProjectPath: "/tmp/p", Title: "任务"}); !errors.Is(err, ErrWorkflowNotApproved) {
		t.Fatalf("未批准应拒绝启动，实际: %v", err)
	}
	if _, err := store.Approve(wf.ID); err != nil {
		t.Fatalf("批准失败: %v", err)
	}

	task, err := svc.StartTask(context.Background(), wf.ID, StartOptions{ProjectPath: "/tmp/p", Title: "任务", Text: "请完成"})
	if err != nil {
		t.Fatalf("启动任务失败: %v", err)
	}
	if task.Status != TaskStatusRunning {
		t.Fatalf("任务状态应为 running: %s", task.Status)
	}
	if len(exec.started) != 1 || exec.started[0].StepID != "a" || exec.started[0].RoundID != "r1_a" {
		t.Fatalf("应启动步骤 a: %+v", exec.started)
	}
	if !strings.Contains(exec.started[0].Prompt, "先做 A") || !strings.Contains(exec.started[0].Prompt, "请完成") {
		t.Fatalf("步骤提示词缺少任务要求: %s", exec.started[0].Prompt)
	}
	state, err := ParseTaskState(task)
	if err != nil {
		t.Fatalf("解析状态失败: %v", err)
	}
	if state.Rounds[0].SessionID != "sess-1" {
		t.Fatalf("轮次应绑定会话 sess-1: %+v", state.Rounds[0])
	}

	updated, err := svc.ReportStep(context.Background(), task.ID, ReportInput{RoundID: "r1_a", SessionID: "sess-1", Outcome: "ok", Note: "A 完成"})
	if err != nil {
		t.Fatalf("回报 A 失败: %v", err)
	}
	if len(exec.started) != 2 || exec.started[1].StepID != "b" || exec.started[1].RoundID != "r2_b" {
		t.Fatalf("应启动步骤 b: %+v", exec.started)
	}
	if !strings.Contains(exec.started[1].Prompt, "A 完成") {
		t.Fatalf("后续步骤提示词应包含上一步结果: %s", exec.started[1].Prompt)
	}
	updated, err = svc.ReportStep(context.Background(), task.ID, ReportInput{RoundID: "r2_b", SessionID: "sess-2", Outcome: "ok"})
	if err != nil {
		t.Fatalf("回报 B 失败: %v", err)
	}
	if updated.Status != TaskStatusDone {
		t.Fatalf("任务应完成: %s", updated.Status)
	}
	if _, err := svc.ReportStep(context.Background(), task.ID, ReportInput{RoundID: "r2_b", Outcome: "ok"}); !errors.Is(err, ErrTaskClosed) {
		t.Fatalf("已结束任务再回报应返回 ErrTaskClosed，实际: %v", err)
	}
}

func TestServiceStartFailureMarksTaskFailed(t *testing.T) {
	svc, store, exec := newTestService(t)
	const raw = `name: 失败
steps:
  - id: a
    outcomes:
      - name: ok
        to: end
`
	wf := approvedWorkflow(t, store, raw)
	exec.failErr = errors.New("runner 不可用")
	task, err := svc.StartTask(context.Background(), wf.ID, StartOptions{Title: "会失败"})
	if err != nil {
		t.Fatalf("执行器失败不应让 StartTask 报错: %v", err)
	}
	if task.Status != TaskStatusFailed {
		t.Fatalf("应落为 failed: %s", task.Status)
	}
	state, _ := ParseTaskState(task)
	if state.Rounds[0].Status != RoundError || !strings.Contains(state.Rounds[0].Error, "runner 不可用") {
		t.Fatalf("轮次错误信息缺失: %+v", state.Rounds[0])
	}
}

func TestServiceReviewGateAndCancel(t *testing.T) {
	svc, store, exec := newTestService(t)
	const raw = `name: 审查
steps:
  - id: work
    prompt: 干活
    outcomes:
      - name: done
        to: review
  - id: review
    mode: review
    outcomes:
      - name: 通过
        to: end
      - name: 打回
        to: work
`
	wf := approvedWorkflow(t, store, raw)
	task, err := svc.StartTask(context.Background(), wf.ID, StartOptions{Title: "审查任务"})
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	if _, err := svc.ReportStep(context.Background(), task.ID, ReportInput{RoundID: "r1_work", SessionID: "sess-1", Outcome: "done", Note: "改好了"}); err != nil {
		t.Fatalf("回报失败: %v", err)
	}
	state, _ := ParseTaskState(task)
	_ = state
	task, _ = store.GetTask(task.ID)
	state, _ = ParseTaskState(task)
	if task.Status != TaskStatusNeedsYou || state.Rounds[1].Status != RoundNeedsYou {
		t.Fatalf("应停在人工审查: %s / %+v", task.Status, state.Rounds)
	}
	if len(exec.started) != 1 {
		t.Fatalf("人工审查步骤不应启动会话: %d", len(exec.started))
	}
	task, err = svc.ResolveGate(context.Background(), task.ID, GateInput{RoundID: "r2_review", Outcome: "打回", Comment: "补测试"})
	if err != nil {
		t.Fatalf("打回失败: %v", err)
	}
	if len(exec.started) != 2 || exec.started[1].StepID != "work" || exec.started[1].Attempt != 2 {
		t.Fatalf("打回应重新启动 work: %+v", exec.started)
	}
	if !strings.Contains(exec.started[1].Prompt, "补测试") {
		t.Fatalf("重新启动的提示词应带人工意见: %s", exec.started[1].Prompt)
	}
	if task.Status != TaskStatusRunning {
		t.Fatalf("打回后应为 running: %s", task.Status)
	}

	cancelled, err := svc.CancelTask(context.Background(), task.ID)
	if err != nil {
		t.Fatalf("取消失败: %v", err)
	}
	if cancelled.Status != TaskStatusCancelled {
		t.Fatalf("取消后状态应为 cancelled: %s", cancelled.Status)
	}
	if len(exec.cancelled) != 1 || exec.cancelled[0] != "sess-2" {
		t.Fatalf("应取消仍在运行的步骤会话 sess-2: %+v", exec.cancelled)
	}
}

func TestServiceFailStepRoundAdvancesToWaiting(t *testing.T) {
	svc, store, exec := newTestService(t)
	const raw = `name: 并行
limits:
  maxParallel: 1
steps:
  - id: start
    outcomes:
      - name: go
        to: [a, b]
  - id: a
    outcomes:
      - name: ok
        to: end
  - id: b
    outcomes:
      - name: ok
        to: end
`
	wf := approvedWorkflow(t, store, raw)
	task, err := svc.StartTask(context.Background(), wf.ID, StartOptions{Title: "并行"})
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	task, err = svc.ReportStep(context.Background(), task.ID, ReportInput{RoundID: "r1_start", SessionID: "sess-1", Outcome: "go"})
	if err != nil {
		t.Fatalf("回报 start 失败: %v", err)
	}
	if len(exec.started) != 2 || exec.started[1].StepID != "a" {
		t.Fatalf("应启动 a 并让 b 排队: %+v", exec.started)
	}
	task, err = svc.FailStepRound(context.Background(), task.ID, "r2_a", "a 执行失败")
	if err != nil {
		t.Fatalf("标记失败失败: %v", err)
	}
	if len(exec.started) != 3 || exec.started[2].StepID != "b" {
		t.Fatalf("a 失败后应启动排队的 b: %+v", exec.started)
	}
	if task.Status != TaskStatusRunning {
		t.Fatalf("b 运行中应保持 running: %s", task.Status)
	}
	task, err = svc.ReportStep(context.Background(), task.ID, ReportInput{RoundID: "r3_b", SessionID: "sess-3", Outcome: "ok"})
	if err != nil {
		t.Fatalf("回报 b 失败: %v", err)
	}
	if task.Status != TaskStatusFailed {
		t.Fatalf("存在失败轮次且无活跃步骤时应收尾为 failed: %s", task.Status)
	}
}

func TestBuildStepPromptContents(t *testing.T) {
	def := mustParse(t, `name: 提示词
limits:
  sendBack: 1
steps:
  - id: implement
    name: 实现
    handIn: document
    role: 研发
    prompt: 实现登录修复
    outcomes:
      - name: 完成
        to: review
  - id: review
    name: 审查
    mode: review
    outcomes:
      - name: 打回
        to: implement
      - name: 通过
        to: end
`)
	st, err := StartTask(def, baseTime)
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: "r1_implement", Outcome: "完成", Note: "第一版", DocumentRef: "doc://login-fix"}, baseTime.Add(time.Second)); err != nil {
		t.Fatalf("回报失败: %v", err)
	}
	if err := ResolveGate(st, def, GateInput{RoundID: "r2_review", Outcome: "打回", Comment: "缺测试"}, baseTime.Add(2*time.Second)); err != nil {
		t.Fatalf("打回失败: %v", err)
	}
	round := st.ActiveRoundByStep("implement")
	if round == nil {
		t.Fatalf("应重新启动 implement")
	}
	prompt := BuildStepPrompt(StepPromptInput{
		Definition: def, State: st, Round: round,
		TaskTitle: "登录修复", TaskText: "修复登录页崩溃", Project: "/repo",
	})
	for _, want := range []string{
		"工作流「提示词」", "步骤「实现」", "第 2 次尝试",
		"登录修复", "修复登录页崩溃", "/repo",
		"实现登录修复", "角色：研发", "documentRef",
		"此前轮次结果", "outcome=完成", "第一版", "doc://login-fix", "人工意见：缺测试",
		"可选结果", "完成 → 进入 步骤 review（审查）",
		"report_step",
	} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("提示词缺少 %q:\n%s", want, prompt)
		}
	}
	quotas := Quota(def, st, "implement", "完成")
	if len(quotas) != 1 || quotas[0].SendBack || quotas[0].Target != "review" {
		t.Fatalf("前向箭头不应计为打回: %+v", quotas)
	}
	back := Quota(def, st, "review", "打回")
	if len(back) != 1 || !back[0].SendBack || back[0].Used != 1 || back[0].Limit != 1 {
		t.Fatalf("打回额度计算异常: %+v", back)
	}
}

func TestServiceResumePausedTaskExtendsLimits(t *testing.T) {
	svc, store, exec := newTestService(t)
	const raw = `name: 熔断恢复
limits:
  maxRounds: 1
  sendBack: 10
steps:
  - id: loop
    outcomes:
      - name: again
        to: loop
      - name: stop
        to: end
`
	wf := approvedWorkflow(t, store, raw)
	started, err := svc.StartTask(context.Background(), wf.ID, StartOptions{Title: "熔断"})
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	paused, err := svc.ReportStep(context.Background(), started.ID, ReportInput{RoundID: "r1_loop", SessionID: "sess-1", Outcome: "again"})
	if err != nil {
		t.Fatalf("回报失败: %v", err)
	}
	if paused.Status != TaskStatusPaused {
		t.Fatalf("应因 maxRounds 暂停: %s", paused.Status)
	}
	resumed, err := svc.ResumeTask(context.Background(), started.ID, 5, 30)
	if err != nil {
		t.Fatalf("恢复失败: %v", err)
	}
	if resumed.Status != TaskStatusRunning {
		t.Fatalf("恢复后应运行: %s", resumed.Status)
	}
	if len(exec.started) != 2 || exec.started[1].StepID != "loop" {
		t.Fatalf("恢复后应启动下一轮 loop: %+v", exec.started)
	}
	detailDef, _ := ParseDefinitionJSON(resumed.WorkflowSnapshotJSON)
	if detailDef.Limits.MaxRounds != 6 || detailDef.Limits.MaxDurationMinutes != DefaultMaxMinutes+30 {
		t.Fatalf("限额未写回任务快照: %+v", detailDef.Limits)
	}
	done, err := svc.ReportStep(context.Background(), started.ID, ReportInput{RoundID: "r2_loop", SessionID: "sess-2", Outcome: "stop"})
	if err != nil {
		t.Fatalf("收尾回报失败: %v", err)
	}
	if done.Status != TaskStatusDone {
		t.Fatalf("应完成: %s", done.Status)
	}
}
