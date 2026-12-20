package bots

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

type stubCapRunner struct {
	reply  string
	delay  time.Duration
	lastIn task.RunInput
	onRun  func(ctx context.Context, in task.RunInput) (string, error)
}

func (r *stubCapRunner) Models() []task.Model {
	return []task.Model{{ID: "test-model", Name: "Test"}}
}

func (r *stubCapRunner) Validate(string, *string) error { return nil }

func (r *stubCapRunner) Run(ctx context.Context, input task.RunInput, emit func(task.Update)) error {
	r.lastIn = input
	if r.delay > 0 {
		select {
		case <-time.After(r.delay):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if r.onRun != nil {
		txt, err := r.onRun(ctx, input)
		if txt != "" {
			emit(task.Update{Text: txt})
		}
		return err
	}
	emit(task.Update{Text: r.reply})
	return nil
}

func openCapTestEnv(t *testing.T, runner task.Runner) (*Store, *ChatService) {
	t.Helper()
	db, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	st := NewStore(db)
	cs := NewChatService(context.Background(), db, st, runner)
	return st, cs
}

func intPtr(v int) *int { return &v }

func TestMemoryInjectionAndAutoSummaryDedup(t *testing.T) {
	st, cs := openCapTestEnv(t, &stubCapRunner{reply: "ok"})
	projDir := t.TempDir()
	bot, err := st.Create(CreateInput{
		Handle: "membot",
		Name:   "记忆测试",
		RoleMD: "你是资深后端工程师。",
	})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}
	_, _ = st.AddMemory(bot.ID, "global", nil, "preference", "回答尽量简洁", "user")
	_, _ = st.AddMemory(bot.ID, "project", &projDir, "fact", "该项目使用 Go 1.24", "user")
	other := t.TempDir()
	_, _ = st.AddMemory(bot.ID, "project", &other, "fact", "无关项目记忆", "user")

	role := cs.BuildRoleWithMemory(bot, projDir)
	if !strings.Contains(role, "## Bot 记忆") {
		t.Fatalf("expected memory section in RoleMD: %s", role)
	}
	projIdx := strings.Index(role, "该项目使用 Go 1.24")
	globalIdx := strings.Index(role, "回答尽量简洁")
	if projIdx < 0 || globalIdx < 0 || projIdx > globalIdx {
		t.Fatalf("expected project memory before global memory, got:\n%s", role)
	}
	if strings.Contains(role, "无关项目记忆") {
		t.Fatalf("should not inject unrelated project memory")
	}

	// 自动沉淀 work_summary 并去重，failed 不沉淀
	work := BotWork{
		Title:       "修复登录",
		Status:      "done",
		ProjectPath: &projDir,
		Summary:     "修复了 OAuth 回调超时问题并补充单测。",
	}
	cs.RecordAutoWorkMemory(bot, work)
	cs.RecordAutoWorkMemory(bot, work) // 重复调用应去重
	cs.RecordAutoWorkMemory(bot, BotWork{Title: "失败任务", Status: "failed", Summary: "不应该写入记忆"})

	mems, _ := st.ListMemory(bot.ID)
	autoCount := 0
	for _, m := range mems {
		if m.Source == "auto" && m.Kind == "work_summary" {
			autoCount++
		}
		if strings.Contains(m.Text, "不应该写入记忆") {
			t.Fatalf("failed work must not be saved to memory")
		}
	}
	if autoCount != 1 {
		t.Fatalf("expected exactly 1 deduplicated auto work_summary memory, got %d", autoCount)
	}
}

func TestWorkLimitsAndRoutineRounds(t *testing.T) {
	runner := &stubCapRunner{reply: "done"}
	st, cs := openCapTestEnv(t, runner)
	projDir := t.TempDir()

	bot, err := st.Create(CreateInput{
		Handle: "limitbot",
		Name:   "限额测试",
		Grants: []Grant{{Kind: "project", Target: projDir, Level: "write"}},
	})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}
	bot, err = st.Update(UpdateInput{
		ID: bot.ID,
		Limits: &Limits{
			MaxConcurrent:       intPtr(1),
			MaxDaily:            intPtr(1),
			MaxUnattendedRounds: intPtr(2),
		},
	})
	if err != nil {
		t.Fatalf("update limits: %v", err)
	}

	// 第一次 StartWork 成功，第二次触发 maxDaily=1 拦截
	if _, err := cs.StartWork(context.Background(), bot.ID, "", task.StartWorkRequest{
		ProjectPath: projDir,
		Title:       "任务1",
		Prompt:      "执行任务1",
	}, nil); err != nil {
		t.Fatalf("first StartWork failed: %v", err)
	}
	cs.Wait()

	if _, err := cs.StartWork(context.Background(), bot.ID, "", task.StartWorkRequest{
		ProjectPath: projDir,
		Title:       "任务2",
		Prompt:      "执行任务2",
	}, nil); err == nil || !strings.Contains(err.Error(), "限额") {
		t.Fatalf("expected maxDaily limit error, got: %v", err)
	}

	// 例行轮次：2 次成功，第 3 次触发 maxUnattendedRounds=2
	for i := 1; i <= 2; i++ {
		if _, err := cs.SendRoutine(bot.ID, fmt.Sprintf("例行巡检 %d", i)); err != nil {
			t.Fatalf("routine %d failed: %v", i, err)
		}
		cs.Wait()
	}
	if _, err := cs.SendRoutine(bot.ID, "例行巡检 3"); err == nil || !strings.Contains(err.Error(), "无人值守") {
		t.Fatalf("expected unattended rounds limit error, got: %v", err)
	}
	// 人工介入发送一次普通消息后，例行计数清零可继续执行
	if _, err := cs.Send(bot.ID, "", "人工确认继续"); err != nil {
		t.Fatalf("manual send failed: %v", err)
	}
	cs.Wait()
	if _, err := cs.SendRoutine(bot.ID, "例行巡检恢复"); err != nil {
		t.Fatalf("expected routine to resume after manual message, got: %v", err)
	}
	cs.Wait()
}

func TestHandoffValidationAndCycleGuard(t *testing.T) {
	runner := &stubCapRunner{reply: "目标 Bot 已处理完毕"}
	st, cs := openCapTestEnv(t, runner)

	botA, _ := st.Create(CreateInput{Handle: "bot_a", Name: "甲"})
	botB, _ := st.Create(CreateInput{Handle: "bot_b", Name: "乙"})
	botNoHandoff, _ := st.Create(CreateInput{Handle: "bot_c", Name: "丙"})
	_, _ = st.Update(UpdateInput{
		ID:     botNoHandoff.ID,
		Collab: &Collab{AcceptHandoffs: false, Exceptions: []string{}},
	})

	// 不接收交接应拒绝
	if _, err := cs.HandoffToBot(context.Background(), botA, botA.DefaultChatID, nil, task.HandoffRequest{
		Target: "@bot_c",
		Prompt: "帮我看看",
	}); err == nil {
		t.Fatalf("expected handoff to bot with acceptHandoffs=false to fail")
	}

	// 循环检测：链中已有 botB
	if _, err := cs.HandoffToBot(context.Background(), botA, botA.DefaultChatID, []string{botB.ID, botA.ID}, task.HandoffRequest{
		Target: "bot_b",
		Prompt: "再传回给你",
	}); err == nil || !strings.Contains(err.Error(), "循环") {
		t.Fatalf("expected cycle error, got: %v", err)
	}

	// 超过 3 跳上限
	if _, err := cs.HandoffToBot(context.Background(), botA, botA.DefaultChatID, []string{"x1", "x2", botA.ID}, task.HandoffRequest{
		Target: "bot_b",
		Prompt: "第 4 跳",
	}); err == nil || !strings.Contains(err.Error(), "最大跳数") {
		t.Fatalf("expected max hops error, got: %v", err)
	}

	// 正常交接：写入目标默认对话并回写来源对话 work_result
	res, err := cs.HandoffToBot(context.Background(), botA, botA.DefaultChatID, nil, task.HandoffRequest{
		Target: "@bot_b",
		Prompt: "请帮忙审查接口",
	})
	if err != nil {
		t.Fatalf("expected valid handoff to succeed: %v", err)
	}
	if res.TargetHandle != "bot_b" || res.Status != "done" {
		t.Fatalf("unexpected handoff result: %+v", res)
	}
	fromHist, _ := cs.History(botA.ID, botA.DefaultChatID, 0)
	foundResult := false
	for _, e := range fromHist.Entries {
		if e.Kind == "work_result" {
			foundResult = true
		}
	}
	if !foundResult {
		t.Fatalf("expected work_result entry written back to source bot chat")
	}
}

func TestApproverAutoApproveAndEscalation(t *testing.T) {
	st, cs := openCapTestEnv(t, &stubCapRunner{reply: "ok"})
	projDir := t.TempDir()
	otherDir := t.TempDir()

	bot, _ := st.Create(CreateInput{
		Handle: "aprbot",
		Name:   "审批测试",
		Grants: []Grant{{Kind: "project", Target: projDir, Level: "commands"}},
	})

	var events []task.Event
	cs.SetEventSink(func(ev task.Event) { events = append(events, ev) })

	approver := cs.BuildApprover(bot, bot.MainSessionID, bot.DefaultChatID, projDir, false)

	// 1. 授权项目内写入 -> 自动批准
	ok, err := approver(context.Background(), task.ApprovalRequest{
		Tool:     "write_file",
		Action:   "写入文件",
		Target:   projDir + "/main.go",
		Category: "file_write",
	})
	if err != nil || !ok {
		t.Fatalf("expected in-grant write to auto-approve, got ok=%v err=%v", ok, err)
	}

	// 2. 越界目录写入 -> 拒绝并触发 bot.approval_required
	ok, err = approver(context.Background(), task.ApprovalRequest{
		Tool:     "write_file",
		Action:   "写入文件",
		Target:   otherDir + "/hack.go",
		Category: "file_write",
	})
	if ok || err == nil {
		t.Fatalf("expected out-of-grant write to be escalated")
	}

	// 3. 生产 SSH -> 绝不自动放行
	ok, err = approver(context.Background(), task.ApprovalRequest{
		Tool:     "ssh_exec",
		Action:   "生产命令",
		Target:   "prod-01",
		Category: "ssh_production",
		NoCache:  true,
	})
	if ok || err == nil {
		t.Fatalf("expected production ssh to be escalated")
	}

	// 4. PlanOnly 模式 -> 拒绝写操作
	roApprover := cs.BuildApprover(bot, bot.MainSessionID, bot.DefaultChatID, projDir, true)
	ok, err = roApprover(context.Background(), task.ApprovalRequest{
		Tool:     "write_file",
		Action:   "写入文件",
		Target:   projDir + "/main.go",
		Category: "file_write",
	})
	if ok || err == nil {
		t.Fatalf("expected PlanOnly write to be escalated")
	}

	// 校验 system(autoApproved=true) 记录与 bot.approval_required 事件
	entries, _ := cs.ListEntries(bot.MainSessionID, 0)
	autoCount := 0
	for _, e := range entries {
		if e.Kind == "system" {
			if v, _ := e.Payload["autoApproved"].(bool); v {
				autoCount++
			}
		}
	}
	if autoCount == 0 {
		t.Fatalf("expected system entry with autoApproved=true")
	}
	approvalEvents := 0
	for _, ev := range events {
		if ev.Type == "bot.approval_required" {
			approvalEvents++
		}
	}
	if approvalEvents < 3 {
		t.Fatalf("expected at least 3 bot.approval_required events, got %d", approvalEvents)
	}
}
