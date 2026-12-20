package task

import (
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/storage"
)

type captureRunner struct {
	mu           sync.Mutex
	lastPlanOnly bool
}

func (r *captureRunner) Models() []Model {
	return []Model{{ID: "m1", Name: "M1", SupportsImage: true}}
}

func (r *captureRunner) Validate(string, *string) error { return nil }

func (r *captureRunner) Run(_ context.Context, input RunInput, emit func(Update)) error {
	r.mu.Lock()
	r.lastPlanOnly = input.PlanOnly
	r.mu.Unlock()
	emit(Update{Text: "计划已完成"})
	return nil
}

func (r *captureRunner) sawPlanOnly() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.lastPlanOnly
}

func TestProjectAndChatManagementWithPersistence(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	dataDir := t.TempDir()
	projDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(projDir, "src"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(projDir, "node_modules"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "README.md"), []byte("hello"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "src", "main.go"), []byte("package main"), 0644); err != nil {
		t.Fatal(err)
	}

	db, err := storage.Open(dataDir)
	if err != nil {
		t.Fatalf("open sqlite failed: %v", err)
	}
	runner := &captureRunner{}
	svc, err := NewPersistent(ctx, runner, db)
	if err != nil {
		t.Fatalf("new persistent service failed: %v", err)
	}

	proj, err := svc.AddProject(projDir, "")
	if err != nil {
		t.Fatalf("add project failed: %v", err)
	}
	renamedProj, err := svc.RenameProject(proj.ID, "行舟示例")
	if err != nil || renamedProj.Name != "行舟示例" {
		t.Fatalf("rename project failed: proj=%+v err=%v", renamedProj, err)
	}

	entries, err := svc.ListProjectFiles(proj.ID, "")
	if err != nil {
		t.Fatalf("list project files failed: %v", err)
	}
	foundSrc, foundReadme, foundNodeModules := false, false, false
	for _, e := range entries {
		switch e.Name {
		case "src":
			foundSrc = e.Kind == "directory"
		case "README.md":
			foundReadme = e.Kind == "file"
		case "node_modules":
			foundNodeModules = true
		}
	}
	if !foundSrc || !foundReadme || foundNodeModules {
		t.Fatalf("unexpected directory listing: %+v", entries)
	}
	if _, err := svc.ListProjectFiles(proj.ID, "../outside"); err == nil {
		t.Fatal("expected traversal rejection")
	}

	chat, err := svc.CreateChat(&proj.ID)
	if err != nil {
		t.Fatalf("create chat failed: %v", err)
	}

	png1x1 := "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII="
	if _, err := base64.StdEncoding.DecodeString(png1x1); err != nil {
		t.Fatal(err)
	}
	sendRes, err := svc.Send(SendInput{
		ChatID:          chat.ID,
		ClientMessageID: "cm-1",
		Text:            "请制定计划",
		Images:          []ImageInput{{MediaType: "image/png", DataBase64: png1x1}},
		PlanOnly:        true,
	})
	if err != nil {
		t.Fatalf("send failed: %v", err)
	}

	for {
		snap, err := svc.Snapshot(sendRes.Task.ID)
		if err != nil {
			t.Fatalf("snapshot failed: %v", err)
		}
		if snap.Task.Status == "completed" {
			break
		}
		select {
		case <-svc.Changed():
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	if !runner.sawPlanOnly() {
		t.Fatal("expected PlanOnly=true to reach runner")
	}

	archivedChat, err := svc.SetChatArchived(chat.ID, true)
	if err != nil || !archivedChat.Archived {
		t.Fatalf("archive failed: %+v %v", archivedChat, err)
	}
	unreadChat, err := svc.SetChatUnread(chat.ID, true)
	if err != nil || !unreadChat.Unread {
		t.Fatalf("unread failed: %+v %v", unreadChat, err)
	}

	forked, err := svc.ForkChat(chat.ID)
	if err != nil {
		t.Fatalf("fork chat failed: %v", err)
	}
	forkMsgs, err := svc.Messages(forked.ID, "", 50)
	if err != nil || len(forkMsgs.Items) != 2 {
		t.Fatalf("expected 2 forked messages, got=%d err=%v", len(forkMsgs.Items), err)
	}
	if len(forkMsgs.Items[0].Images) != 1 {
		t.Fatalf("expected forked user message to preserve image meta")
	}
	if _, err := svc.Image(forked.ID, forkMsgs.Items[0].Images[0].ID); err != nil {
		t.Fatalf("forked image blob should be readable: %v", err)
	}

	if _, err := svc.RemoveProject(proj.ID); err != nil {
		t.Fatalf("remove project failed: %v", err)
	}
	afterChat, err := svc.Chat(chat.ID)
	if err != nil || afterChat.ProjectID != nil {
		t.Fatalf("expected chat project cleared after removeProject: %+v %v", afterChat, err)
	}

	svc.Wait()
	_ = db.Close()

	// 重启后验证 SQLite 完整恢复（包含 archived / unread / forked 消息与图片）
	db2, err := storage.Open(dataDir)
	if err != nil {
		t.Fatalf("reopen sqlite failed: %v", err)
	}
	defer db2.Close()
	svc2, err := NewPersistent(ctx, runner, db2)
	if err != nil {
		t.Fatalf("restore service failed: %v", err)
	}
	defer svc2.Wait()

	restoredOrig, err := svc2.Chat(chat.ID)
	if err != nil || !restoredOrig.Archived || !restoredOrig.Unread {
		t.Fatalf("restored chat flags mismatch: %+v %v", restoredOrig, err)
	}
	restoredForkMsgs, err := svc2.Messages(forked.ID, "", 50)
	if err != nil || len(restoredForkMsgs.Items) != 2 {
		t.Fatalf("restored forked messages mismatch: len=%d err=%v", len(restoredForkMsgs.Items), err)
	}
	if _, err := svc2.Image(forked.ID, restoredForkMsgs.Items[0].Images[0].ID); err != nil {
		t.Fatalf("restored forked image blob failed: %v", err)
	}
}

func TestForkBotPreservesBotModelID(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	db, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	svc, err := NewPersistent(ctx, &captureRunner{}, db)
	if err != nil {
		t.Fatal(err)
	}
	proj, err := svc.AddProject(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	bot, err := svc.CreateBot(BotInput{Name: "大肥鱼", ProjectID: proj.ID, ModelID: "m1"})
	if err != nil {
		t.Fatal(err)
	}
	if bot.BotModelID != "m1" {
		t.Fatalf("Bot 会话应记录绑定模型，实际 %q", bot.BotModelID)
	}
	forked, err := svc.ForkChat(bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	if forked.BotModelID != "m1" {
		t.Fatalf("分叉 Bot 会话应保留 botModelId，实际 %q", forked.BotModelID)
	}
}

func TestSendFailureRollsBackActiveState(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	db, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc, err := NewPersistent(ctx, &captureRunner{}, db)
	if err != nil {
		t.Fatal(err)
	}
	chat, err := svc.CreateChat(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Send(SendInput{ChatID: chat.ID, ClientMessageID: "first", Text: "你好"}); err == nil {
		t.Fatal("SQLite 写入失败时 Send 应返回错误")
	}
	state := svc.chats[chat.ID]
	if state.active != nil || svc.active != 0 {
		t.Fatalf("发送失败后应回滚运行中状态: active=%v count=%d", state.active, svc.active)
	}
	if len(state.messages) != 0 || len(state.sent) != 0 || len(svc.runs) != 0 {
		t.Fatalf("发送失败后不应残留消息或任务: messages=%d sent=%d runs=%d", len(state.messages), len(state.sent), len(svc.runs))
	}
	if state.chat.Title != chat.Title {
		t.Fatalf("发送失败后应恢复原标题: got=%q want=%q", state.chat.Title, chat.Title)
	}
}

func TestExecuteRunningEventFailureRollsBackActiveState(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	db, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc, err := NewPersistent(ctx, &captureRunner{}, db)
	if err != nil {
		t.Fatal(err)
	}
	chat, err := svc.CreateChat(nil)
	if err != nil {
		t.Fatal(err)
	}
	// 关闭数据库模拟运行事件持久化失败。
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	runCtx, runCancel := context.WithCancel(ctx)
	defer runCancel()
	now := time.Now().UTC()
	user := &Message{ID: "msg_user", Role: "user", Text: "你好", TaskID: "task_running_fail", CreatedAt: now, Images: []Image{}}
	assistant := &Message{ID: "msg_assistant", Role: "assistant", TaskID: "task_running_fail", CreatedAt: now, Images: []Image{}}
	run := &runState{
		record: Record{ID: "task_running_fail", ChatID: chat.ID, UserMessageID: user.ID, AssistantMessageID: assistant.ID,
			ModelID: "m1", Status: "queued", CreatedAt: now},
		user: user, assistant: assistant, cancel: runCancel, result: emptyResult("task_running_fail"),
		clientMessageID: "running-fail-1",
	}
	svc.mu.Lock()
	state := svc.chats[chat.ID]
	run.chat = state
	state.active = run
	state.messages = append(state.messages, user, assistant)
	svc.runs[run.record.ID] = run
	svc.active++
	svc.mu.Unlock()

	svc.execute(runCtx, run, "reply", "", false, false, false, "")

	svc.mu.Lock()
	defer svc.mu.Unlock()
	if state.active != nil || svc.active != 0 {
		t.Fatalf("运行事件持久化失败后应释放会话占用: active=%v count=%d", state.active, svc.active)
	}
	if run.record.Status != "failed" || run.record.Error == nil {
		t.Fatalf("运行事件持久化失败后任务应结算为 failed: status=%q error=%v", run.record.Status, run.record.Error)
	}
}

type approvalRunner struct {
	mu      sync.Mutex
	results []bool
}

func (r *approvalRunner) Models() []Model {
	return []Model{{ID: "m1", Name: "M1", SupportsImage: true}}
}

func (r *approvalRunner) Validate(string, *string) error { return nil }

func (r *approvalRunner) Run(ctx context.Context, input RunInput, emit func(Update)) error {
	reqs := []ApprovalRequest{
		{Tool: "write_file", Action: "写入本地文件", Target: "a.txt", Category: "write_file"},
		{Tool: "run_command", Action: "执行本地命令", Target: "echo 1", Category: "run_command"},
		{Tool: "run_command", Action: "执行本地命令", Target: "echo 2", Category: "run_command"},
	}
	for _, req := range reqs {
		ok, err := input.Approve(ctx, req)
		if err != nil {
			return err
		}
		r.mu.Lock()
		r.results = append(r.results, ok)
		r.mu.Unlock()
	}
	emit(Update{Text: "审批流程完成"})
	return nil
}

func TestApprovalPauseResumeAndCategoryReuse(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	runner := &approvalRunner{}
	svc := New(ctx, runner)
	chat, err := svc.CreateChat(nil)
	if err != nil {
		t.Fatal(err)
	}
	sent, err := svc.Send(SendInput{
		ChatID:          chat.ID,
		ClientMessageID: "appr-1",
		Text:            "测审批",
		RequireApproval: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	waitApproval := func(wantTool string) ApprovalRequest {
		t.Helper()
		for {
			snap, err := svc.Snapshot(sent.Task.ID)
			if err != nil {
				t.Fatal(err)
			}
			if snap.PendingApproval != nil && snap.PendingApproval.Tool == wantTool {
				return *snap.PendingApproval
			}
			select {
			case <-svc.Changed():
			case <-ctx.Done():
				t.Fatalf("等待审批 %s 超时", wantTool)
			}
		}
	}

	// 第 1 次（write_file）拒绝
	first := waitApproval("write_file")
	if _, err := svc.Approve(sent.Task.ID, first.ID, "deny"); err != nil {
		t.Fatalf("拒绝审批失败: %v", err)
	}
	// 第 2 次（run_command）本会话允许同类 -> 第 3 次（同样是 run_command）应自动放行无需再次等待
	second := waitApproval("run_command")
	if _, err := svc.Approve(sent.Task.ID, second.ID, "allow_category"); err != nil {
		t.Fatalf("放行审批失败: %v", err)
	}

	for {
		snap, err := svc.Snapshot(sent.Task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if snap.Task.Status == "completed" {
			break
		}
		select {
		case <-svc.Changed():
		case <-ctx.Done():
			t.Fatal("任务未在审批后结束")
		}
	}

	runner.mu.Lock()
	got := append([]bool(nil), runner.results...)
	runner.mu.Unlock()
	if len(got) != 3 || got[0] || !got[1] || !got[2] {
		t.Fatalf("审批结果不符合预期: %+v", got)
	}
}

type desktopApprovalRunner struct {
	mu      sync.Mutex
	results []bool
}

func (r *desktopApprovalRunner) Models() []Model {
	return []Model{{ID: "m1", Name: "M1", SupportsImage: true}}
}

func (r *desktopApprovalRunner) Validate(string, *string) error { return nil }

func (r *desktopApprovalRunner) Run(ctx context.Context, input RunInput, emit func(Update)) error {
	reqs := []ApprovalRequest{
		{Tool: "desktop_screenshot", Action: "截取桌面", Target: "Safari", Category: "desktop_read", NoCache: true, AllowTaskGrant: true},
		{Tool: "desktop_action", Action: "操控桌面", Target: "click", Category: "desktop_control", NoCache: true, AllowTaskGrant: true},
		{Tool: "desktop_action", Action: "操控桌面", Target: "type", Category: "desktop_control", NoCache: true, AllowTaskGrant: true},
	}
	for _, req := range reqs {
		ok, err := input.Approve(ctx, req)
		if err != nil {
			return err
		}
		r.mu.Lock()
		r.results = append(r.results, ok)
		r.mu.Unlock()
	}
	emit(Update{Text: "桌面审批流程完成"})
	return nil
}

func TestNoCacheApprovalNeverStoredForSession(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	runner := &desktopApprovalRunner{}
	svc := New(ctx, runner)
	chat, err := svc.CreateChat(nil)
	if err != nil {
		t.Fatal(err)
	}
	sent, err := svc.Send(SendInput{
		ChatID:          chat.ID,
		ClientMessageID: "desktop-nocache-1",
		Text:            "测桌面审批",
		RequireApproval: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	waitApproval := func(wantTool, wantTarget string) ApprovalRequest {
		t.Helper()
		for {
			snap, err := svc.Snapshot(sent.Task.ID)
			if err != nil {
				t.Fatal(err)
			}
			if snap.PendingApproval != nil && snap.PendingApproval.Tool == wantTool && snap.PendingApproval.Target == wantTarget {
				return *snap.PendingApproval
			}
			select {
			case <-svc.Changed():
			case <-ctx.Done():
				t.Fatalf("等待不可缓存审批 %s/%s 超时", wantTool, wantTarget)
			}
		}
	}

	first := waitApproval("desktop_screenshot", "Safari")
	res, err := svc.Approve(sent.Task.ID, first.ID, "allow_all")
	if err != nil {
		t.Fatalf("首次审批失败: %v", err)
	}
	if res["decision"] != "allow_once" {
		t.Fatalf("不可缓存审批收到 allow_all 应归一化为 allow_once: %v", res)
	}
	// 即使刚才选择了 allow_all，下一次桌面操控仍必须重新弹窗审批。
	second := waitApproval("desktop_action", "click")
	res, err = svc.Approve(sent.Task.ID, second.ID, "allow_category")
	if err != nil {
		t.Fatalf("第二次审批失败: %v", err)
	}
	if res["decision"] != "allow_once" {
		t.Fatalf("不可缓存审批收到 allow_category 应归一化为 allow_once: %v", res)
	}
	third := waitApproval("desktop_action", "type")
	if _, err := svc.Approve(sent.Task.ID, third.ID, "allow_once"); err != nil {
		t.Fatalf("第三次审批失败: %v", err)
	}

	for {
		snap, err := svc.Snapshot(sent.Task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if snap.Task.Status == "completed" {
			break
		}
		select {
		case <-svc.Changed():
		case <-ctx.Done():
			t.Fatal("任务未在桌面审批后结束")
		}
	}
	runner.mu.Lock()
	got := append([]bool(nil), runner.results...)
	runner.mu.Unlock()
	if len(got) != 3 || !got[0] || !got[1] || !got[2] {
		t.Fatalf("三次桌面审批均应放行且逐次弹窗: %+v", got)
	}
	svc.mu.Lock()
	cached := svc.chats[chat.ID].approvedCategories
	_, wildcard := cached["*"]
	_, desktopCat := cached["desktop_control"]
	_, desktopRead := cached["desktop_read"]
	svc.mu.Unlock()
	if wildcard || desktopCat || desktopRead {
		t.Fatalf("不可缓存审批不应写入会话缓存: %+v", cached)
	}
}

func TestTaskScopedComputerGrantExpiresWithTask(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	runner := &desktopApprovalRunner{}
	svc := New(ctx, runner)
	chat, err := svc.CreateChat(nil)
	if err != nil {
		t.Fatal(err)
	}
	waitApproval := func(taskID, wantTool, wantTarget string) ApprovalRequest {
		t.Helper()
		for {
			snap, err := svc.Snapshot(taskID)
			if err != nil {
				t.Fatal(err)
			}
			if snap.PendingApproval != nil && snap.PendingApproval.Tool == wantTool && snap.PendingApproval.Target == wantTarget {
				return *snap.PendingApproval
			}
			select {
			case <-svc.Changed():
			case <-ctx.Done():
				t.Fatalf("等待审批 %s/%s 超时", wantTool, wantTarget)
			}
		}
	}
	waitDone := func(taskID string) {
		t.Helper()
		for {
			snap, err := svc.Snapshot(taskID)
			if err != nil {
				t.Fatal(err)
			}
			if snap.Task.Status == "completed" {
				return
			}
			select {
			case <-svc.Changed():
			case <-ctx.Done():
				t.Fatal("任务未结束")
			}
		}
	}

	// 第 1 个任务：对 desktop_read 选择「本任务内允许」后，不能自动放行 desktop_control；
	// 对 desktop_control 选择「本任务内允许」后，后续同类别 desktop_control 自动放行。
	first, err := svc.Send(SendInput{ChatID: chat.ID, ClientMessageID: "grant-1", Text: "操作电脑", RequireApproval: true})
	if err != nil {
		t.Fatal(err)
	}
	pending := waitApproval(first.Task.ID, "desktop_screenshot", "Safari")
	res, err := svc.Approve(first.Task.ID, pending.ID, "allow_task")
	if err != nil || res["decision"] != "allow_task" || res["approved"] != true {
		t.Fatalf("任务级授权审批失败: res=%v err=%v", res, err)
	}
	// 只读授权绝不能自动放行高危键鼠操控，必须重新弹窗。
	pending = waitApproval(first.Task.ID, "desktop_action", "click")
	res, err = svc.Approve(first.Task.ID, pending.ID, "allow_task")
	if err != nil || res["decision"] != "allow_task" || res["approved"] != true {
		t.Fatalf("desktop_control 任务级授权审批失败: res=%v err=%v", res, err)
	}
	waitDone(first.Task.ID)
	runner.mu.Lock()
	gotFirst := append([]bool(nil), runner.results...)
	runner.mu.Unlock()
	if len(gotFirst) != 3 || !gotFirst[0] || !gotFirst[1] || !gotFirst[2] {
		t.Fatalf("同类别任务级授权后三次操控均应放行: %+v", gotFirst)
	}
	// 任务级授权不应写入会话缓存。
	svc.mu.Lock()
	cached := svc.chats[chat.ID].approvedCategories
	_, wildcard := cached["*"]
	_, desktopCat := cached["desktop_control"]
	svc.mu.Unlock()
	if wildcard || desktopCat {
		t.Fatalf("任务级授权不应写入会话缓存: %+v", cached)
	}

	// 第 2 个任务：不能继承上一个任务的授权，必须重新逐次弹窗确认。
	second, err := svc.Send(SendInput{ChatID: chat.ID, ClientMessageID: "grant-2", Text: "再操作一次", RequireApproval: true})
	if err != nil {
		t.Fatal(err)
	}
	pending = waitApproval(second.Task.ID, "desktop_screenshot", "Safari")
	if _, err := svc.Approve(second.Task.ID, pending.ID, "allow_once"); err != nil {
		t.Fatal(err)
	}
	pending = waitApproval(second.Task.ID, "desktop_action", "click")
	if _, err := svc.Approve(second.Task.ID, pending.ID, "allow_once"); err != nil {
		t.Fatal(err)
	}
	pending = waitApproval(second.Task.ID, "desktop_action", "type")
	if _, err := svc.Approve(second.Task.ID, pending.ID, "allow_once"); err != nil {
		t.Fatal(err)
	}
	waitDone(second.Task.ID)
	runner.mu.Lock()
	gotAll := append([]bool(nil), runner.results...)
	runner.mu.Unlock()
	if len(gotAll) != 6 || !gotAll[3] || !gotAll[4] || !gotAll[5] {
		t.Fatalf("新任务应重新逐次审批并全部放行: %+v", gotAll)
	}
}

func TestHiddenSideAskChatExcludedFromList(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	svc := New(ctx, &captureRunner{})
	visible, err := svc.CreateChat(nil)
	if err != nil {
		t.Fatal(err)
	}
	hidden, err := svc.CreateChatWithOptions(nil, true)
	if err != nil || !hidden.Hidden {
		t.Fatalf("创建隐藏侧边提问会话失败: %+v %v", hidden, err)
	}
	page, err := svc.Chats("", 50)
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != visible.ID {
		t.Fatalf("隐藏会话不应出现在 chat.list: %+v %v", page.Items, err)
	}
}
