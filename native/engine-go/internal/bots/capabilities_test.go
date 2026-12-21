package bots

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

type stubCapRunner struct {
	reply  string
	delay  time.Duration
	models []task.Model
	lastIn task.RunInput
	onRun  func(ctx context.Context, in task.RunInput) (string, error)
}

func (r *stubCapRunner) Models() []task.Model {
	if len(r.models) > 0 {
		return r.models
	}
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

	// 4. PlanOnly 模式 -> 硬拦截写操作（没有可审批项，不推送审批事件）
	roApprover := cs.BuildApprover(bot, bot.MainSessionID, bot.DefaultChatID, projDir, true)
	ok, err = roApprover(context.Background(), task.ApprovalRequest{
		Tool:     "write_file",
		Action:   "写入文件",
		Target:   projDir + "/main.go",
		Category: "file_write",
	})
	if ok || err == nil || !errors.Is(err, ErrApprovalBlocked) {
		t.Fatalf("expected PlanOnly write to be blocked, got ok=%v err=%v", ok, err)
	}

	// 5. 只读访问：授权覆盖的项目目录自动放行（如 list_dir 项目目录），授权外路径升级人工审批。
	ok, err = approver(context.Background(), task.ApprovalRequest{
		Tool: "list_dir", Action: "浏览工作区外目录", Target: projDir + "/sub", Category: "local_read",
	})
	if err != nil || !ok {
		t.Fatalf("授权项目内的只读访问应自动放行: ok=%v err=%v", ok, err)
	}
	ok, err = approver(context.Background(), task.ApprovalRequest{
		Tool: "list_dir", Action: "浏览工作区外目录", Target: otherDir, Category: "local_read",
	})
	if ok || err == nil {
		t.Fatalf("授权外的只读访问应升级人工审批: ok=%v err=%v", ok, err)
	}
	// 6. 敏感文件即使位于授权项目内也必须人工确认。
	ok, err = approver(context.Background(), task.ApprovalRequest{
		Tool: "read_file", Action: "访问敏感文件或目录", Target: projDir + "/.env", Category: "sensitive_read", NoCache: true,
	})
	if ok || err == nil {
		t.Fatalf("敏感文件读取应升级人工审批: ok=%v err=%v", ok, err)
	}

	// 校验 system(autoApproved=true) 记录与 bot.approval_required 事件
	entries, _ := cs.ListEntries(bot.MainSessionID, 0)
	autoCount, blockedCount := 0, 0
	for _, e := range entries {
		if e.Kind == "system" {
			if v, _ := e.Payload["autoApproved"].(bool); v {
				autoCount++
			}
			if v, _ := e.Payload["approvalBlocked"].(bool); v {
				blockedCount++
			}
		}
	}
	if autoCount == 0 {
		t.Fatalf("expected system entry with autoApproved=true")
	}
	if blockedCount == 0 {
		t.Fatalf("expected system entry with approvalBlocked=true for PlanOnly hard block")
	}
	approvalEvents := 0
	for _, ev := range events {
		if ev.Type == "bot.approval_required" {
			approvalEvents++
		}
	}
	// 越界写、生产 SSH、授权外读取、敏感读取：共 4 次可人工处理的升级；只读硬拦截不推送审批事件。
	if approvalEvents != 4 {
		t.Fatalf("expected 4 bot.approval_required events, got %d", approvalEvents)
	}
}

func TestWorkspaceChatLevelAutoApprovesWritesButEscalatesCommands(t *testing.T) {
	st, cs := openCapTestEnv(t, &stubCapRunner{reply: "ok"})
	projDir := t.TempDir()
	bot, err := st.Create(CreateInput{
		Handle:    "wsbot",
		Name:      "工作区访问",
		ChatLevel: "workspace",
		Grants:    []Grant{{Kind: "project", Target: projDir, Level: "commands"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	cs.SetEventSink(func(ev task.Event) {})
	approver := cs.BuildApprover(bot, bot.MainSessionID, bot.DefaultChatID, projDir, false)

	ok, err := approver(context.Background(), task.ApprovalRequest{
		Tool: "write_file", Action: "写入文件", Target: projDir + "/main.go", Category: "file_write",
	})
	if err != nil || !ok {
		t.Fatalf("工作区访问下授权内写文件应自动放行: ok=%v err=%v", ok, err)
	}
	ok, err = approver(context.Background(), task.ApprovalRequest{
		Tool: "run_command", Action: "运行命令", Target: "go test ./...", Category: "command",
	})
	if ok || err == nil {
		t.Fatalf("工作区访问下执行命令应升级人工确认: ok=%v err=%v", ok, err)
	}
}

func TestFullChatLevelAutoApprovesDangerousInGrantOperations(t *testing.T) {
	st, cs := openCapTestEnv(t, &stubCapRunner{reply: "ok"})
	projDir := t.TempDir()
	otherDir := t.TempDir()
	bot, err := st.Create(CreateInput{
		Handle:    "fullbot",
		Name:      "完全访问",
		ChatLevel: "full",
		Grants:    []Grant{{Kind: "project", Target: projDir, Level: "commands"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	cs.SetEventSink(func(ev task.Event) {})
	approver := cs.BuildApprover(bot, bot.MainSessionID, bot.DefaultChatID, projDir, false)

	// 授权范围内、非 NoCache 的危险命令（如 rm -rf）在完全访问下应自动放行。
	ok, err := approver(context.Background(), task.ApprovalRequest{
		Tool: "run_command", Action: "删除构建目录", Target: "rm -rf build", Category: "command",
	})
	if err != nil || !ok {
		t.Fatalf("完全访问下授权内危险命令应自动放行: ok=%v err=%v", ok, err)
	}

	// 越权目录里的危险写入仍必须升级审批，不能被完全访问越过授权边界。
	ok, err = approver(context.Background(), task.ApprovalRequest{
		Tool: "write_file", Action: "删除文件", Target: otherDir + "/x.go", Detail: "delete_file", Category: "file_write",
	})
	if ok || err == nil {
		t.Fatalf("完全访问下越权写入仍应升级审批: ok=%v err=%v", ok, err)
	}

	// 标记 NoCache 的敏感读取与电脑操控始终要人工确认。
	ok, err = approver(context.Background(), task.ApprovalRequest{
		Tool: "read_file", Action: "访问敏感文件或目录", Target: projDir + "/.env", Category: "sensitive_read", NoCache: true,
	})
	if ok || err == nil {
		t.Fatalf("完全访问下敏感文件读取仍应升级审批: ok=%v err=%v", ok, err)
	}
	ok, err = approver(context.Background(), task.ApprovalRequest{
		Tool: "desktop_action", Action: "操控桌面", Target: "click", Category: "desktop_control", NoCache: true,
	})
	if ok || err == nil {
		t.Fatalf("完全访问下电脑操控仍应升级审批: ok=%v err=%v", ok, err)
	}
}

func TestInteractiveApprovalWaitsForDecision(t *testing.T) {
	st, cs := openCapTestEnv(t, &stubCapRunner{reply: "ok"})
	projDir := t.TempDir()
	otherDir := t.TempDir()
	bot, err := st.Create(CreateInput{
		Handle: "aprwait",
		Name:   "等待审批",
		Grants: []Grant{{Kind: "project", Target: projDir, Level: "commands"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	events := make(chan task.Event, 16)
	cs.SetEventSink(func(ev task.Event) { events <- ev })
	cs.EnableInteractiveApproval()
	approver := cs.BuildApprover(bot, bot.MainSessionID, bot.DefaultChatID, projDir, false)

	type outcome struct {
		ok  bool
		err error
	}
	waitApprovalID := func() string {
		t.Helper()
		deadline := time.After(2 * time.Second)
		for {
			select {
			case ev := <-events:
				if ev.Type != "bot.approval_required" {
					continue
				}
				data, _ := ev.Data.(map[string]any)
				if id, _ := data["approvalId"].(string); id != "" {
					if data["botId"] != bot.ID || data["chatId"] != bot.DefaultChatID {
						t.Fatalf("审批事件缺少定位信息: %+v", data)
					}
					return id
				}
			case <-deadline:
				t.Fatal("未在超时前收到 bot.approval_required 事件")
			}
		}
	}

	// 越权写入进入交互审批：等待决策期间不返回，允许后放行。
	resCh := make(chan outcome, 1)
	go func() {
		ok, err := approver(context.Background(), task.ApprovalRequest{
			Tool: "write_file", Action: "越界写入", Target: otherDir + "/x.go", Category: "file_write", Detail: "越界",
		})
		resCh <- outcome{ok: ok, err: err}
	}()
	approvalID := waitApprovalID()
	select {
	case res := <-resCh:
		t.Fatalf("审批未决前不应返回: %+v", res)
	case <-time.After(40 * time.Millisecond):
	}
	if err := cs.ResolveApproval(approvalID, true); err != nil {
		t.Fatalf("批准失败: %v", err)
	}
	select {
	case res := <-resCh:
		if !res.ok || res.err != nil {
			t.Fatalf("批准后应放行: ok=%v err=%v", res.ok, res.err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("批准后审批未返回")
	}
	// 已处理的审批不得重复响应
	if err := cs.ResolveApproval(approvalID, true); !errors.Is(err, ErrApprovalNotFound) {
		t.Fatalf("重复审批应返回 ErrApprovalNotFound，实际 %v", err)
	}

	// 拒绝：返回 false 且无错误，让工具按被拒不执行并允许模型/外部 Agent 继续本轮。
	go func() {
		ok, err := approver(context.Background(), task.ApprovalRequest{
			Tool: "write_file", Action: "越界写入", Target: otherDir + "/y.go", Category: "file_write",
		})
		resCh <- outcome{ok: ok, err: err}
	}()
	denyID := waitApprovalID()
	if err := cs.ResolveApproval(denyID, false); err != nil {
		t.Fatalf("拒绝失败: %v", err)
	}
	select {
	case res := <-resCh:
		if res.ok || res.err != nil {
			t.Fatalf("拒绝后应返回 false,nil: ok=%v err=%v", res.ok, res.err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("拒绝后审批未返回")
	}

	// 只读模式是不可人工放行的硬拒绝：即使开启交互审批也立即拒绝。
	roApprover := cs.BuildApprover(bot, bot.MainSessionID, bot.DefaultChatID, projDir, true)
	ok, err := roApprover(context.Background(), task.ApprovalRequest{
		Tool: "write_file", Action: "只读写入", Target: projDir + "/main.go", Category: "file_write",
	})
	if ok || err == nil {
		t.Fatalf("只读模式写操作必须立即硬拒绝: ok=%v err=%v", ok, err)
	}

	entries, _ := cs.ListEntries(bot.MainSessionID, 0)
	pending, resolvedAllowed, resolvedDenied := 0, 0, 0
	for _, e := range entries {
		if e.Kind != "system" {
			continue
		}
		if status, _ := e.Payload["status"].(string); status == "pending" {
			pending++
		}
		if v, _ := e.Payload["approvalResolved"].(bool); v {
			if allowed, _ := e.Payload["allowed"].(bool); allowed {
				resolvedAllowed++
			} else {
				resolvedDenied++
			}
		}
	}
	if pending < 2 || resolvedAllowed != 1 || resolvedDenied != 1 {
		t.Fatalf("审批会话记录不完整: pending=%d allowed=%d denied=%d", pending, resolvedAllowed, resolvedDenied)
	}
}

func TestRoutineRunOptionsFromTargetAndPathInside(t *testing.T) {
	opts := RoutineRunOptionsFromTarget(map[string]any{
		"agentId":          "native",
		"modelId":          "p:m",
		"effort":           "high",
		"projectPath":      "/tmp/proj",
		"permission":       "workspace",
		"network":          false,
		"allowSubSessions": false,
		"timeLimitMinutes": float64(30),
		"extraReadDirs":    []any{"/tmp/extra"},
	})
	if opts.AgentID != "native" || opts.ModelID != "p:m" || opts.Effort != "high" || opts.ProjectPath != "/tmp/proj" {
		t.Fatalf("智能体/模型/项目覆盖解析异常: %+v", opts)
	}
	if !opts.DenyCommands || opts.PlanOnly || !opts.NetworkDisabled || !opts.DisableSubSessions {
		t.Fatalf("权限收窄与开关解析异常: %+v", opts)
	}
	if opts.TimeLimit != 30*time.Minute || len(opts.ExtraReadDirs) != 1 || opts.ExtraReadDirs[0] != "/tmp/extra" {
		t.Fatalf("超时或额外可读目录解析异常: %+v", opts)
	}
	readOnly := RoutineRunOptionsFromTarget(map[string]any{"permission": "read"})
	if !readOnly.PlanOnly || readOnly.DenyCommands {
		t.Fatalf("只读权限应启用 PlanOnly: %+v", readOnly)
	}
	dir := t.TempDir()
	if !routinePathInside(filepath.Join(dir, "a", "b.txt"), dir) || !routinePathInside(dir, dir) {
		t.Fatalf("目录内路径应放行")
	}
	if routinePathInside(filepath.Join(dir, "..", "outside.txt"), dir) || routinePathInside("", dir) {
		t.Fatalf("目录外或空路径不应放行")
	}
	none := RoutineRunOptionsFromTarget(map[string]any{"projectNone": true, "unattendedBrowser": true, "permission": "workspace"})
	if !none.ProjectNone || !none.UnattendedBrowser || none.ProjectPath != "" || !none.DenyCommands || none.PlanOnly {
		t.Fatalf("无项目与无人值守浏览器开关解析异常: %+v", none)
	}
}

func TestChatLevelChangeSyncsChatsAndRuntime(t *testing.T) {
	projDir := t.TempDir()
	var sawPlanOnly bool
	runner := &stubCapRunner{}
	runner.onRun = func(ctx context.Context, in task.RunInput) (string, error) {
		sawPlanOnly = in.PlanOnly
		ok, err := in.Approve(ctx, task.ApprovalRequest{
			Tool: "list_dir", Action: "浏览工作区外目录", Target: projDir + "/sub", Category: "local_read",
		})
		if !ok || err != nil {
			t.Errorf("授权项目内 list_dir 应自动放行: ok=%v err=%v", ok, err)
		}
		return "ok", nil
	}
	st, cs := openCapTestEnv(t, runner)
	bot, err := st.Create(CreateInput{
		Handle: "levelbot",
		Name:   "权限同步",
		Grants: []Grant{{Kind: "project", Target: projDir, Level: "commands"}},
	})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}
	userChat, err := st.CreateChat(bot.ID, "对话 3")
	if err != nil {
		t.Fatalf("create chat: %v", err)
	}
	// 创建对话时默认对话权限为只读；随后放开为「编辑并运行命令」。
	commands := "commands"
	if _, err := st.Update(UpdateInput{ID: bot.ID, ChatLevel: &commands}); err != nil {
		t.Fatalf("update chat level: %v", err)
	}
	chats, err := st.ListChats(bot.ID)
	if err != nil || len(chats) < 2 {
		t.Fatalf("list chats: %v, count=%d", err, len(chats))
	}
	for _, c := range chats {
		if c.Level != "commands" {
			t.Fatalf("默认对话权限变更后旧对话应同步为 commands，实际 %s（%s）", c.Level, c.Title)
		}
	}
	if _, err := cs.Send(bot.ID, userChat.ID, "看看项目文件"); err != nil {
		t.Fatalf("send failed: %v", err)
	}
	cs.Wait()
	if sawPlanOnly {
		t.Fatalf("已放开默认对话权限，运行时不应再按 PlanOnly 执行")
	}
}

func TestRoutineProjectNoneAndUnattendedBrowser(t *testing.T) {
	var approved bool
	approvedErr := errors.New("not called")
	runner := &stubCapRunner{}
	runner.onRun = func(ctx context.Context, in task.RunInput) (string, error) {
		approved, approvedErr = in.Approve(ctx, task.ApprovalRequest{
			Tool: "browser_control", Action: "操控本机浏览器", Target: "open · https://example.com", Category: "browser_control",
		})
		if ok, err := in.Approve(ctx, task.ApprovalRequest{
			Tool: "browser_control", Action: "执行浏览器自定义脚本（eval）", Target: "eval · https://example.com", Category: "browser_control",
		}); ok || err == nil {
			t.Errorf("浏览器脚本 eval 不应被无人值守自动批准: ok=%v err=%v", ok, err)
		}
		return "已完成网页巡检", nil
	}
	st, cs := openCapTestEnv(t, runner)
	bot, err := st.Create(CreateInput{Handle: "webbot", Name: "网页巡检", RoleMD: "负责网页巡检。"})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}

	if _, err := cs.SendRoutineWithOptions(bot.ID, "打开 example.com 汇报标题", RoutineRunOptions{
		ProjectNone:       true,
		UnattendedBrowser: true,
		DenyCommands:      true,
	}); err != nil {
		t.Fatalf("send routine failed: %v", err)
	}
	cs.Wait()
	if !approved || approvedErr != nil {
		t.Fatalf("开启无人值守操作浏览器后应自动批准 browser_control: ok=%v err=%v", approved, approvedErr)
	}
	ws := filepath.ToSlash(runner.lastIn.WorkspacePath)
	if !strings.Contains(ws, "routine-scratch") || strings.Contains(ws, "bot-workspaces") {
		t.Fatalf("无项目任务应落在独立临时空间而不是 Bot 默认工作区: %s", ws)
	}

	// 未开启开关时，browser_control 不在自动批准白名单内，非交互环境下会被拒绝。
	denied, denyErr := approved, approvedErr
	runner.onRun = func(ctx context.Context, in task.RunInput) (string, error) {
		denied, denyErr = in.Approve(ctx, task.ApprovalRequest{
			Tool: "browser_control", Action: "操控本机浏览器", Target: "open · https://example.com", Category: "browser_control",
		})
		return "未授权", nil
	}
	if _, err := cs.SendRoutineWithOptions(bot.ID, "再打开一次", RoutineRunOptions{ProjectNone: true}); err != nil {
		t.Fatalf("send routine without browser approval failed: %v", err)
	}
	cs.Wait()
	if denied || denyErr == nil {
		t.Fatalf("未开启开关时不应自动批准 browser_control: ok=%v err=%v", denied, denyErr)
	}
	if !strings.Contains(filepath.ToSlash(runner.lastIn.WorkspacePath), "routine-scratch") {
		t.Fatalf("无项目任务工作区应为临时空间: %s", runner.lastIn.WorkspacePath)
	}
}

func TestAskChatLevelEscalatesAutoApprovedOperations(t *testing.T) {
	st, cs := openCapTestEnv(t, &stubCapRunner{reply: "ok"})
	projDir := t.TempDir()
	bot, err := st.Create(CreateInput{
		Handle:    "askbot",
		Name:      "逐次审批",
		ChatLevel: "ask",
		Grants:    []Grant{{Kind: "project", Target: projDir, Level: "commands"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	events := make(chan task.Event, 16)
	cs.SetEventSink(func(ev task.Event) { events <- ev })
	cs.EnableInteractiveApproval()
	approver := cs.BuildApprover(bot, bot.MainSessionID, bot.DefaultChatID, projDir, false)

	type outcome struct {
		ok  bool
		err error
	}
	waitApproval := func(label string) string {
		t.Helper()
		deadline := time.After(2 * time.Second)
		for {
			select {
			case ev := <-events:
				if ev.Type != "bot.approval_required" {
					continue
				}
				data, _ := ev.Data.(map[string]any)
				id, _ := data["approvalId"].(string)
				if id == "" {
					continue
				}
				reason, _ := data["reason"].(string)
				if !strings.Contains(reason, "逐次审批") {
					t.Fatalf("%s 的升级原因应说明逐次审批模式，实际 %q", label, reason)
				}
				return id
			case <-deadline:
				t.Fatalf("%s 在逐次审批模式下应发出审批事件", label)
			}
		}
	}

	// 授权内写文件也必须挂起等待确认，批准后放行。
	resCh := make(chan outcome, 1)
	go func() {
		ok, err := approver(context.Background(), task.ApprovalRequest{
			Tool: "write_file", Action: "写入文件", Target: projDir + "/main.go", Category: "file_write",
		})
		resCh <- outcome{ok: ok, err: err}
	}()
	approvalID := waitApproval("授权内写入")
	select {
	case res := <-resCh:
		t.Fatalf("审批未决前不应返回: %+v", res)
	case <-time.After(40 * time.Millisecond):
	}
	if err := cs.ResolveApproval(approvalID, true); err != nil {
		t.Fatalf("批准失败: %v", err)
	}
	select {
	case res := <-resCh:
		if !res.ok || res.err != nil {
			t.Fatalf("批准后应放行: ok=%v err=%v", res.ok, res.err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("批准后审批未返回")
	}

	// 授权范围内命令执行同样需要确认，拒绝后不执行。
	go func() {
		ok, err := approver(context.Background(), task.ApprovalRequest{
			Tool: "run_command", Action: "执行命令", Target: "ls", Category: "command",
		})
		resCh <- outcome{ok: ok, err: err}
	}()
	cmdApprovalID := waitApproval("授权内命令")
	if err := cs.ResolveApproval(cmdApprovalID, false); err != nil {
		t.Fatalf("拒绝失败: %v", err)
	}
	select {
	case res := <-resCh:
		if res.ok || res.err != nil {
			t.Fatalf("拒绝后应返回 false,nil: ok=%v err=%v", res.ok, res.err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("拒绝后审批未返回")
	}

	// 逐次审批模式下不应产生自动批准记录，且权限保持 ask。
	entries, _ := cs.ListEntries(bot.MainSessionID, 0)
	autoCount := 0
	for _, e := range entries {
		if e.Kind != "system" {
			continue
		}
		if v, _ := e.Payload["autoApproved"].(bool); v {
			autoCount++
		}
	}
	if autoCount != 0 {
		t.Fatalf("逐次审批模式不应产生自动批准记录，实际 %d 条", autoCount)
	}
	if got, _ := st.Get(bot.ID); got.ChatLevel != "ask" {
		t.Fatalf("ChatLevel 应保持 ask，实际 %q", got.ChatLevel)
	}
}
