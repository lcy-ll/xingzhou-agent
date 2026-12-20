package workflows

import (
	"errors"
	"testing"
	"time"
)

var baseTime = time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)

func mustParse(t *testing.T, raw string) *Definition {
	t.Helper()
	def, err := ParseDefinition(raw)
	if err != nil {
		t.Fatalf("解析定义失败: %v", err)
	}
	return &def
}

func linearDef(t *testing.T) *Definition {
	return mustParse(t, `name: 线性
steps:
  - id: a
    outcomes:
      - name: ok
        to: b
  - id: b
    outcomes:
      - name: ok
        to: end
`)
}

func TestStartAndLinearReport(t *testing.T) {
	def := linearDef(t)
	st, err := StartTask(def, baseTime)
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	if st.Status != TaskStatusRunning || len(st.Rounds) != 1 || st.Rounds[0].StepID != "a" || st.Rounds[0].Status != RoundRunning {
		t.Fatalf("初始状态异常: %+v", st)
	}
	if err := AttachSession(st, st.Rounds[0].ID, "s1"); err != nil {
		t.Fatalf("绑定会话失败: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: "r1_a", SessionID: "s1", Outcome: "ok", Note: "完成 A"}, baseTime.Add(time.Minute)); err != nil {
		t.Fatalf("回报 A 失败: %v", err)
	}
	if st.Rounds[0].Status != RoundDone || st.Rounds[0].Note != "完成 A" {
		t.Fatalf("A 轮次未正确收尾: %+v", st.Rounds[0])
	}
	if len(st.Rounds) != 2 || st.Rounds[1].StepID != "b" || st.Rounds[1].Status != RoundRunning || st.Status != TaskStatusRunning {
		t.Fatalf("未推进到 B: %+v", st)
	}
	if err := Report(st, def, ReportInput{SessionID: "s2", Outcome: "ok"}, baseTime.Add(2*time.Minute)); err == nil || !errors.Is(err, ErrRoundNotFound) {
		t.Fatalf("缺少轮次且无匹配会话应返回 ErrRoundNotFound，实际: %v", err)
	}
	if err := AttachSession(st, "r2_b", "s2"); err != nil {
		t.Fatalf("绑定 B 会话失败: %v", err)
	}
	if err := Report(st, def, ReportInput{SessionID: "s2", Outcome: "ok"}, baseTime.Add(2*time.Minute)); err != nil {
		t.Fatalf("回报 B 失败: %v", err)
	}
	if st.Status != TaskStatusDone || st.EndedAt == "" {
		t.Fatalf("任务应收尾为 done: %+v", st)
	}
	if err := Report(st, def, ReportInput{RoundID: "r2_b", Outcome: "ok"}, baseTime.Add(3*time.Minute)); !errors.Is(err, ErrTaskClosed) {
		t.Fatalf("已结束任务应拒绝回报，实际: %v", err)
	}
}

func TestReportValidationErrors(t *testing.T) {
	def := mustParse(t, `name: 校验
steps:
  - id: a
    handIn: document
    outcomes:
      - name: ok
        to: b
  - id: b
    mode: review
    outcomes:
      - name: 通过
        to: end
`)
	st, err := StartTask(def, baseTime)
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	r := &st.Rounds[0]
	if err := AttachSession(st, r.ID, "sess-1"); err != nil {
		t.Fatalf("绑定失败: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: r.ID, SessionID: "sess-x", Outcome: "ok", DocumentRef: "d"}, baseTime); !errors.Is(err, ErrSessionMismatch) {
		t.Fatalf("会话不匹配应返回 ErrSessionMismatch，实际: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: r.ID, SessionID: "sess-1", Outcome: "nope", DocumentRef: "d"}, baseTime); !errors.Is(err, ErrUnknownOutcome) {
		t.Fatalf("未知 outcome 应返回 ErrUnknownOutcome，实际: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: r.ID, SessionID: "sess-1", Outcome: "ok"}, baseTime); !errors.Is(err, ErrDocumentRequired) {
		t.Fatalf("缺少文档应返回 ErrDocumentRequired，实际: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: "r999", SessionID: "sess-1", Outcome: "ok"}, baseTime); !errors.Is(err, ErrRoundNotFound) {
		t.Fatalf("未知轮次应返回 ErrRoundNotFound，实际: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: r.ID, SessionID: "sess-1", Outcome: "ok", DocumentRef: "doc-1"}, baseTime); err != nil {
		t.Fatalf("合法回报失败: %v", err)
	}
	gate := &st.Rounds[1]
	if gate.Status != RoundNeedsYou || st.Status != TaskStatusNeedsYou {
		t.Fatalf("人工审查步骤应直接进入 needs_you: %+v / %s", gate, st.Status)
	}
	if err := Report(st, def, ReportInput{RoundID: gate.ID, Outcome: "通过"}, baseTime); !errors.Is(err, ErrRoundNotActive) {
		t.Fatalf("人工步骤不应接受 agent 回报，实际: %v", err)
	}
	if err := AttachSession(st, gate.ID, "x"); !errors.Is(err, ErrRoundNotActive) {
		t.Fatalf("needs_you 轮次不可绑定会话，实际: %v", err)
	}
}

func TestReviewGateAndSendBackLimit(t *testing.T) {
	def := mustParse(t, `name: 审查循环
limits:
  sendBack: 2
steps:
  - id: work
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
`)
	st, err := StartTask(def, baseTime)
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	now := baseTime
	reportWork := func() {
		t.Helper()
		now = now.Add(time.Second)
		active := st.ActiveRoundByStep("work")
		if active == nil {
			t.Fatalf("work 无活跃轮次")
		}
		if err := Report(st, def, ReportInput{RoundID: active.ID, Outcome: "done"}, now); err != nil {
			t.Fatalf("回报 work 失败: %v", err)
		}
	}
	sendBack := func() error {
		t.Helper()
		now = now.Add(time.Second)
		active := st.ActiveRoundByStep("review")
		if active == nil {
			t.Fatalf("review 无活跃轮次")
		}
		return ResolveGate(st, def, GateInput{RoundID: active.ID, Outcome: "打回", Comment: "请返工"}, now)
	}

	reportWork()
	if got := st.ActiveRoundByStep("review"); got == nil || got.Status != RoundNeedsYou {
		t.Fatalf("应进入人工审查: %+v", got)
	}
	// 第 1 次打回：计数 1，work 重新启动且 attempt 递增。
	if err := sendBack(); err != nil {
		t.Fatalf("第 1 次打回失败: %v", err)
	}
	if st.Arrows[ArrowKey("review", "打回", "work")] != 1 {
		t.Fatalf("打回计数应为 1: %+v", st.Arrows)
	}
	active := st.ActiveRoundByStep("work")
	if active == nil || active.Attempt != 2 || st.Status != TaskStatusRunning {
		t.Fatalf("work 未重新启动: %+v / %s", active, st.Status)
	}
	// 第 2 次打回：计数 2。
	reportWork()
	if err := sendBack(); err != nil {
		t.Fatalf("第 2 次打回失败: %v", err)
	}
	if st.Arrows[ArrowKey("review", "打回", "work")] != 2 {
		t.Fatalf("打回计数应为 2: %+v", st.Arrows)
	}
	// 第 3 次打回超过上限 2，应拒绝且不改变状态。
	reportWork()
	before := len(st.Rounds)
	if err := sendBack(); !errors.Is(err, ErrSendBackLimit) {
		t.Fatalf("超限打回应返回 ErrSendBackLimit，实际: %v", err)
	}
	if len(st.Rounds) != before || st.Status != TaskStatusNeedsYou {
		t.Fatalf("超限打回不应改变状态: %d / %s", len(st.Rounds), st.Status)
	}
	// 改为通过，任务收尾。
	review := st.ActiveRoundByStep("review")
	if err := ResolveGate(st, def, GateInput{RoundID: review.ID, Outcome: "通过"}, now.Add(time.Second)); err != nil {
		t.Fatalf("通过失败: %v", err)
	}
	if st.Status != TaskStatusDone {
		t.Fatalf("应完成: %s", st.Status)
	}
}

func TestInputGateAndCollabGate(t *testing.T) {
	def := mustParse(t, `name: 人工输入与协作
steps:
  - id: ask
    mode: input
    outcomes:
      - name: 继续
        to: collab
  - id: collab
    mode: collab
    outcomes:
      - name: 完成
        to: end
`)
	st, err := StartTask(def, baseTime)
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	if st.Rounds[0].Status != RoundNeedsYou || st.Status != TaskStatusNeedsYou {
		t.Fatalf("input 步骤应进入 needs_you: %+v", st.Rounds[0])
	}
	if err := ResolveGate(st, def, GateInput{RoundID: st.Rounds[0].ID, Outcome: "继续", Note: "补充信息"}, baseTime.Add(time.Second)); err != nil {
		t.Fatalf("提交 input 失败: %v", err)
	}
	active := st.ActiveRoundByStep("collab")
	if active == nil || active.Status != RoundRunning || st.Status != TaskStatusRunning {
		t.Fatalf("应进入 collab running: %+v / %s", active, st.Status)
	}
	if active.SessionID != "" {
		t.Fatalf("未绑定时会话应为空")
	}
	if err := ResolveGate(st, def, GateInput{RoundID: active.ID, Outcome: "完成", Comment: "用户确认"}, baseTime.Add(2*time.Second)); err != nil {
		t.Fatalf("完成 collab 失败: %v", err)
	}
	if st.Status != TaskStatusDone || st.Rounds[1].Comment != "用户确认" {
		t.Fatalf("collab 收尾异常: %+v / %s", st.Rounds[1], st.Status)
	}
}

func TestParallelBranchesRespectMaxParallel(t *testing.T) {
	def := mustParse(t, `name: 并行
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
`)
	st, err := StartTask(def, baseTime)
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: st.Rounds[0].ID, Outcome: "go"}, baseTime.Add(time.Second)); err != nil {
		t.Fatalf("回报 start 失败: %v", err)
	}
	if st.ActiveRoundByStep("a") == nil {
		t.Fatalf("a 应已启动")
	}
	if st.ActiveRoundByStep("b") != nil {
		t.Fatalf("maxParallel=1 时 b 应排队")
	}
	if len(st.Waiting) != 1 || st.Waiting[0].StepID != "b" || st.Waiting[0].Reason != "max_parallel" {
		t.Fatalf("等待队列异常: %+v", st.Waiting)
	}
	if err := Report(st, def, ReportInput{RoundID: mustActive(t, st, "a").ID, Outcome: "ok"}, baseTime.Add(2*time.Second)); err != nil {
		t.Fatalf("回报 a 失败: %v", err)
	}
	if len(st.Waiting) != 0 || st.ActiveRoundByStep("b") == nil {
		t.Fatalf("a 结束后应启动 b: waiting=%+v", st.Waiting)
	}
	if err := Report(st, def, ReportInput{RoundID: mustActive(t, st, "b").ID, Outcome: "ok"}, baseTime.Add(3*time.Second)); err != nil {
		t.Fatalf("回报 b 失败: %v", err)
	}
	if st.Status != TaskStatusDone {
		t.Fatalf("应完成: %s", st.Status)
	}
}

func TestParallelBranchesStartTogetherUnderCapacity(t *testing.T) {
	def := mustParse(t, `name: 并行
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
`)
	st, err := StartTask(def, baseTime)
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: st.Rounds[0].ID, Outcome: "go"}, baseTime.Add(time.Second)); err != nil {
		t.Fatalf("回报失败: %v", err)
	}
	if st.ActiveRoundByStep("a") == nil || st.ActiveRoundByStep("b") == nil {
		t.Fatalf("默认 maxParallel=3 时两个分支都应同时运行: %+v", st.Rounds)
	}
	if len(st.Waiting) != 0 {
		t.Fatalf("不应有等待项: %+v", st.Waiting)
	}
}

func TestSameStepReentryIsQueued(t *testing.T) {
	def := mustParse(t, `name: 汇合
steps:
  - id: start
    outcomes:
      - name: go
        to: [a, b]
  - id: a
    outcomes:
      - name: ok
        to: merge
  - id: b
    outcomes:
      - name: ok
        to: merge
  - id: merge
    outcomes:
      - name: ok
        to: end
`)
	st, err := StartTask(def, baseTime)
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: st.Rounds[0].ID, Outcome: "go"}, baseTime.Add(time.Second)); err != nil {
		t.Fatalf("回报 start 失败: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: mustActive(t, st, "a").ID, Outcome: "ok"}, baseTime.Add(2*time.Second)); err != nil {
		t.Fatalf("回报 a 失败: %v", err)
	}
	if st.ActiveRoundByStep("merge") == nil {
		t.Fatalf("merge 应已由 a 启动")
	}
	if len(st.Waiting) != 0 {
		t.Fatalf("仅一个分支到达时不应有等待项: %+v", st.Waiting)
	}
	// 第二个分支 b 到达时 merge 仍在执行，应排队而不是并行重开同一个步骤。
	if err := Report(st, def, ReportInput{RoundID: mustActive(t, st, "b").ID, Outcome: "ok"}, baseTime.Add(3*time.Second)); err != nil {
		t.Fatalf("回报 b 失败: %v", err)
	}
	if len(st.Waiting) != 1 || st.Waiting[0].StepID != "merge" || st.Waiting[0].Reason != "step_active" {
		t.Fatalf("同步骤重入应排队: %+v", st.Waiting)
	}
	if err := Report(st, def, ReportInput{RoundID: mustActive(t, st, "merge").ID, Outcome: "ok"}, baseTime.Add(4*time.Second)); err != nil {
		t.Fatalf("回报 merge 失败: %v", err)
	}
	// 第一次 merge 完成后，排队中的第二次 merge 被启动。
	if len(st.Waiting) != 0 || st.ActiveRoundByStep("merge") == nil || st.Status != TaskStatusRunning {
		t.Fatalf("排队 merge 应被启动: waiting=%+v status=%s", st.Waiting, st.Status)
	}
	active := st.ActiveRoundByStep("merge")
	if active.Attempt != 2 {
		t.Fatalf("第二次 merge attempt 应为 2，实际 %d", active.Attempt)
	}
	if err := Report(st, def, ReportInput{RoundID: active.ID, Outcome: "ok"}, baseTime.Add(5*time.Second)); err != nil {
		t.Fatalf("回报第二次 merge 失败: %v", err)
	}
	if st.Status != TaskStatusDone {
		t.Fatalf("应完成: %s", st.Status)
	}
}

func TestMaxRoundsPauseAndResume(t *testing.T) {
	def := mustParse(t, `name: 熔断
limits:
  maxRounds: 2
  sendBack: 10
steps:
  - id: loop
    outcomes:
      - name: again
        to: loop
      - name: stop
        to: end
`)
	st, err := StartTask(def, baseTime)
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: "r1_loop", Outcome: "again"}, baseTime.Add(time.Second)); err != nil {
		t.Fatalf("第 1 次回报失败: %v", err)
	}
	if st.TotalRounds != 2 || st.Status != TaskStatusRunning {
		t.Fatalf("应启动第 2 轮: total=%d status=%s", st.TotalRounds, st.Status)
	}
	if err := Report(st, def, ReportInput{RoundID: "r2_loop", Outcome: "again"}, baseTime.Add(2*time.Second)); err != nil {
		t.Fatalf("第 2 次回报失败: %v", err)
	}
	if st.Status != TaskStatusPaused || st.PauseReason != PauseMaxRounds {
		t.Fatalf("达到上限应暂停: status=%s reason=%s", st.Status, st.PauseReason)
	}
	if len(st.Waiting) != 1 || st.Waiting[0].StepID != "loop" || st.Waiting[0].Reason != PauseMaxRounds {
		t.Fatalf("暂停后目标应进入等待队列: %+v", st.Waiting)
	}
	if err := ResumeTask(st, def, baseTime.Add(3*time.Second)); !errors.Is(err, ErrTaskClosed) {
		t.Fatalf("未调高上限时恢复应失败，实际: %v", err)
	}
	def.Limits.MaxRounds = 5
	if err := ResumeTask(st, def, baseTime.Add(4*time.Second)); err != nil {
		t.Fatalf("调高上限后恢复失败: %v", err)
	}
	if st.Status != TaskStatusRunning || st.TotalRounds != 3 || len(st.Waiting) != 0 {
		t.Fatalf("恢复后应继续启动: status=%s total=%d waiting=%+v", st.Status, st.TotalRounds, st.Waiting)
	}
	if err := Report(st, def, ReportInput{RoundID: mustActive(t, st, "loop").ID, Outcome: "stop"}, baseTime.Add(5*time.Second)); err != nil {
		t.Fatalf("收尾回报失败: %v", err)
	}
	if st.Status != TaskStatusDone {
		t.Fatalf("应完成: %s", st.Status)
	}
}

func TestMaxDurationPause(t *testing.T) {
	def := mustParse(t, `name: 时长熔断
limits:
  maxDurationMinutes: 1
  sendBack: 10
steps:
  - id: a
    outcomes:
      - name: again
        to: a
      - name: stop
        to: end
`)
	st, err := StartTask(def, baseTime)
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: "r1_a", Outcome: "again"}, baseTime.Add(2*time.Minute)); err != nil {
		t.Fatalf("超时回报本身应成功提交: %v", err)
	}
	if st.Status != TaskStatusPaused || st.PauseReason != PauseMaxDuration {
		t.Fatalf("超时应暂停: status=%s reason=%s", st.Status, st.PauseReason)
	}
	if st.TotalRounds != 1 {
		t.Fatalf("暂停后不应新建轮次: total=%d", st.TotalRounds)
	}
}

func TestCancelAndFailRound(t *testing.T) {
	def := linearDef(t)
	st, err := StartTask(def, baseTime)
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	if err := FailRound(st, def, "r1_a", "构建失败", baseTime.Add(time.Second)); err != nil {
		t.Fatalf("标记失败轮次出错: %v", err)
	}
	if st.Status != TaskStatusFailed || st.Rounds[0].Status != RoundError || st.Rounds[0].Error != "构建失败" {
		t.Fatalf("失败状态异常: %+v / %s", st.Rounds[0], st.Status)
	}
	if err := Report(st, def, ReportInput{RoundID: "r1_a", Outcome: "ok"}, baseTime.Add(2*time.Second)); !errors.Is(err, ErrTaskClosed) {
		t.Fatalf("失败任务应拒绝回报，实际: %v", err)
	}

	st2, err := StartTask(def, baseTime)
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	CancelTask(st2, baseTime.Add(time.Second))
	if st2.Status != TaskStatusCancelled || st2.Rounds[0].Status != RoundCancelled || st2.EndedAt == "" {
		t.Fatalf("取消状态异常: %+v", st2)
	}
	if err := Report(st2, def, ReportInput{RoundID: "r1_a", Outcome: "ok"}, baseTime.Add(2*time.Second)); !errors.Is(err, ErrTaskClosed) {
		t.Fatalf("取消任务应拒绝回报，实际: %v", err)
	}
}

func TestFailRoundWithParallelBranchKeepsRunning(t *testing.T) {
	def := mustParse(t, `name: 并行容错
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
`)
	st, err := StartTask(def, baseTime)
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: st.Rounds[0].ID, Outcome: "go"}, baseTime.Add(time.Second)); err != nil {
		t.Fatalf("回报 start 失败: %v", err)
	}
	if err := FailRound(st, def, mustActive(t, st, "a").ID, "a 挂了", baseTime.Add(2*time.Second)); err != nil {
		t.Fatalf("FailRound 失败: %v", err)
	}
	if st.Status != TaskStatusRunning {
		t.Fatalf("另一分支仍在跑时应保持 running: %s", st.Status)
	}
	if err := Report(st, def, ReportInput{RoundID: mustActive(t, st, "b").ID, Outcome: "ok"}, baseTime.Add(3*time.Second)); err != nil {
		t.Fatalf("回报 b 失败: %v", err)
	}
	if st.Status != TaskStatusFailed {
		t.Fatalf("仅剩失败轮次时应收尾为 failed: %s", st.Status)
	}
}

// mustActive 返回某步骤当前活跃轮次，供测试取轮次 id；不存在时直接失败。
func mustActive(t *testing.T, st *TaskState, stepID string) *Round {
	t.Helper()
	r := activeRoundForStep(st, stepID)
	if r == nil {
		t.Fatalf("步骤 %q 无活跃轮次: %+v", stepID, st.Rounds)
	}
	return r
}

func TestFanoutPauseQueuesOnlyRemainingTargets(t *testing.T) {
	def := mustParse(t, `name: 并行熔断
limits:
  maxRounds: 2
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
`)
	st, err := StartTask(def, baseTime)
	if err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: "r1_start", Outcome: "go"}, baseTime.Add(time.Second)); err != nil {
		t.Fatalf("回报 start 失败: %v", err)
	}
	if st.Status != TaskStatusPaused || st.PauseReason != PauseMaxRounds {
		t.Fatalf("第 2 轮启动 a 后应触发 maxRounds 暂停: status=%s reason=%s", st.Status, st.PauseReason)
	}
	if st.ActiveRoundByStep("a") == nil {
		t.Fatalf("a 应已启动")
	}
	if len(st.Waiting) != 1 || st.Waiting[0].StepID != "b" {
		t.Fatalf("暂停后只应排队未启动的 b，不能重复排队已启动的 a: %+v", st.Waiting)
	}
	if activeRoundForStep(st, "b") != nil {
		t.Fatalf("b 此时不应启动")
	}
	def.Limits.MaxRounds = 4
	if err := ResumeTask(st, def, baseTime.Add(2*time.Second)); err != nil {
		t.Fatalf("恢复失败: %v", err)
	}
	if st.Status != TaskStatusRunning || len(st.Waiting) != 0 || activeRoundForStep(st, "b") == nil {
		t.Fatalf("恢复后应只启动 b 且不再重复启动 a: status=%s waiting=%+v total=%d", st.Status, st.Waiting, st.TotalRounds)
	}
	if st.TotalRounds != 3 {
		t.Fatalf("恢复后总轮次应为 3（start/a/b），实际 %d", st.TotalRounds)
	}
	if err := Report(st, def, ReportInput{RoundID: mustActive(t, st, "a").ID, Outcome: "ok"}, baseTime.Add(3*time.Second)); err != nil {
		t.Fatalf("回报 a 失败: %v", err)
	}
	if err := Report(st, def, ReportInput{RoundID: mustActive(t, st, "b").ID, Outcome: "ok"}, baseTime.Add(4*time.Second)); err != nil {
		t.Fatalf("回报 b 失败: %v", err)
	}
	if st.Status != TaskStatusDone {
		t.Fatalf("应完成: %s", st.Status)
	}
}
