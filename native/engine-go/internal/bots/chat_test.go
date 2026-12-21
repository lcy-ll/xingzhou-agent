package bots

import (
	"context"
	"database/sql"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

// fakeBotRunner 模拟 Runner，记录入参并可按需输出文本或触发 OnStartWork。
type fakeBotRunner struct {
	mu     sync.Mutex
	inputs []task.RunInput
	runFn  func(ctx context.Context, input task.RunInput, emit func(task.Update)) error
}

func (f *fakeBotRunner) Models() []task.Model {
	return []task.Model{{ID: "test-model", Name: "Test Model"}}
}

func (f *fakeBotRunner) Validate(string, *string) error { return nil }

func (f *fakeBotRunner) Run(ctx context.Context, input task.RunInput, emit func(task.Update)) error {
	f.mu.Lock()
	f.inputs = append(f.inputs, input)
	fn := f.runFn
	f.mu.Unlock()
	if fn != nil {
		return fn(ctx, input, emit)
	}
	emit(task.Update{Text: "收到回复：" + input.BotName})
	return nil
}

// 1) Bot 对话线程读写顺序（seq 单调递增、afterSeq 增量拉取）与重启恢复。
func TestBotChatOrderAndRestartRecovery(t *testing.T) {
	profileDir := filepath.Join(t.TempDir(), "profile")
	db, err := storage.Open(profileDir)
	if err != nil {
		t.Fatal(err)
	}
	store := NewStore(db)
	created, err := store.Create(CreateInput{
		Handle: "chat-bot",
		Name:   "对话官",
		Model:  "test-model",
		RoleMD: "# 角色\n我是严谨的研发助手。",
	})
	if err != nil {
		t.Fatalf("Create 失败: %v", err)
	}

	runner := &fakeBotRunner{}
	svc := NewChatService(context.Background(), db, store, runner)

	res, err := svc.Send(created.ID, created.DefaultChatID, "第一条问题")
	if err != nil {
		t.Fatalf("Send 失败: %v", err)
	}
	if res.UserEntry.Seq != 1 || res.UserEntry.Kind != "user" {
		t.Fatalf("首条用户消息 seq/kind 异常: %+v", res.UserEntry)
	}
	svc.Wait()

	// 验证 RoleMD 与 OnStartWork 注入到 Runner
	runner.mu.Lock()
	if len(runner.inputs) != 1 || !strings.Contains(runner.inputs[0].RoleMD, "严谨的研发助手") || runner.inputs[0].OnStartWork == nil {
		runner.mu.Unlock()
		t.Fatalf("Runner 入参未正确注入 RoleMD 或 OnStartWork: %+v", runner.inputs)
	}
	if !runner.inputs[0].RequireApproval || runner.inputs[0].Approve == nil {
		runner.mu.Unlock()
		t.Fatalf("Bot 对话必须开启 RequireApproval 并注入审批回调: %+v", runner.inputs[0])
	}
	runner.mu.Unlock()

	hist, err := svc.History(created.ID, created.DefaultChatID, 0)
	if err != nil {
		t.Fatalf("History 失败: %v", err)
	}
	if len(hist.Entries) != 2 {
		t.Fatalf("预期 2 条线程记录（user + assistant），实际 %d", len(hist.Entries))
	}
	if hist.Entries[0].Seq != 1 || hist.Entries[1].Seq != 2 {
		t.Fatalf("seq 未严格递增: %d, %d", hist.Entries[0].Seq, hist.Entries[1].Seq)
	}
	// afterSeq 增量拉取
	inc, err := svc.History(created.ID, created.DefaultChatID, 1)
	if err != nil || len(inc.Entries) != 1 || inc.Entries[0].Seq != 2 {
		t.Fatalf("afterSeq 增量拉取异常: err=%v entries=%+v", err, inc.Entries)
	}

	// 关闭数据库并重新打开，验证重启恢复后对话历史完好无损
	_ = db.Close()
	db2, err := storage.Open(profileDir)
	if err != nil {
		t.Fatalf("重新打开 DB 失败: %v", err)
	}
	defer db2.Close()

	svc2 := NewChatService(context.Background(), db2, NewStore(db2), runner)
	restored, err := svc2.History(created.ID, created.DefaultChatID, 0)
	if err != nil {
		t.Fatalf("重启后 History 失败: %v", err)
	}
	if len(restored.Entries) != 2 || restored.Entries[0].Seq != 1 || restored.Entries[1].Seq != 2 {
		t.Fatalf("重启后线程记录不一致: %+v", restored.Entries)
	}
}

func TestSetChatModelPersistsAndAppliesToNextRun(t *testing.T) {
	runner := &stubCapRunner{
		reply:  "ok",
		models: []task.Model{{ID: "model-a", Name: "模型 A"}, {ID: "model-b", Name: "模型 B"}},
	}
	st, cs := openCapTestEnv(t, runner)
	bot, err := st.Create(CreateInput{Handle: "modelbot", Name: "模型切换", Model: "model-a"})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}
	updated, err := cs.SetChatModel(bot.ID, bot.DefaultChatID, "model-b")
	if err != nil || updated.Model != "model-b" {
		t.Fatalf("设置对话模型失败: model=%q err=%v", updated.Model, err)
	}
	chats, err := st.ListChats(bot.ID)
	if err != nil {
		t.Fatalf("list chats: %v", err)
	}
	found := false
	for _, c := range chats {
		if c.ID == bot.DefaultChatID {
			found = true
			if c.Model != "model-b" {
				t.Fatalf("对话列表应返回覆盖后的模型，实际 %q", c.Model)
			}
		}
	}
	if !found {
		t.Fatalf("未找到默认对话")
	}
	if _, err := cs.Send(bot.ID, bot.DefaultChatID, "第一条"); err != nil {
		t.Fatalf("send: %v", err)
	}
	cs.Wait()
	if runner.lastIn.ModelID != "model-b" {
		t.Fatalf("下一条消息应使用对话覆盖模型 model-b，实际 %q", runner.lastIn.ModelID)
	}
	if _, err := cs.SetChatModel(bot.ID, bot.DefaultChatID, ""); err != nil {
		t.Fatalf("清除对话模型: %v", err)
	}
	if _, err := cs.Send(bot.ID, bot.DefaultChatID, "第二条"); err != nil {
		t.Fatalf("send 2: %v", err)
	}
	cs.Wait()
	if runner.lastIn.ModelID != "model-a" {
		t.Fatalf("清除覆盖后应跟随 Bot 默认模型 model-a，实际 %q", runner.lastIn.ModelID)
	}
}

// 2) start_work 授权校验：未授权与 read 级别拒绝，project/folder/computer 级别 write/commands/full 放行。
func TestCheckWorkGrantDenyAndAllow(t *testing.T) {
	base := t.TempDir()
	projA := filepath.Join(base, "proj-a")
	projB := filepath.Join(base, "proj-b")
	subDir := filepath.Join(projA, "sub")
	_ = os.MkdirAll(subDir, 0o755)
	_ = os.MkdirAll(projB, 0o755)

	// 无任何授权 -> 拒绝
	botNoGrant := Bot{ID: "b1"}
	if _, _, err := CheckWorkGrant(botNoGrant, projA); !errors.Is(err, ErrGrantDenied) {
		t.Fatalf("无授权应返回 ErrGrantDenied，实际: %v", err)
	}

	// 仅 read 级别 -> 拒绝
	botReadOnly := Bot{
		ID:     "b2",
		Grants: []Grant{{Kind: "project", Target: projA, Level: "read"}},
	}
	if _, _, err := CheckWorkGrant(botReadOnly, projA); !errors.Is(err, ErrGrantDenied) {
		t.Fatalf("read 级别应拒绝启动工作，实际: %v", err)
	}

	// project 授权 -> 允许项目根目录及其子目录，但拒绝项目外路径
	botProjWrite := Bot{
		ID:     "b3",
		Grants: []Grant{{Kind: "project", Target: projA, Level: "write"}},
	}
	if _, lvl, err := CheckWorkGrant(botProjWrite, projA); err != nil || lvl != "write" {
		t.Fatalf("project write 应放行 projA: lvl=%s err=%v", lvl, err)
	}
	if _, lvl, err := CheckWorkGrant(botProjWrite, subDir); err != nil || lvl != "write" {
		t.Fatalf("project write 应放行项目子目录: lvl=%s err=%v", lvl, err)
	}
	if _, _, err := CheckWorkGrant(botProjWrite, projB); !errors.Is(err, ErrGrantDenied) {
		t.Fatalf("未授权的 projB 应被拒绝，实际: %v", err)
	}

	// folder 前缀 commands -> 允许子目录
	botFolder := Bot{
		ID:     "b4",
		Grants: []Grant{{Kind: "folder", Target: projA, Level: "commands"}},
	}
	if _, lvl, err := CheckWorkGrant(botFolder, subDir); err != nil || lvl != "commands" {
		t.Fatalf("folder commands 应放行子目录: lvl=%s err=%v", lvl, err)
	}

	// computer full -> 放行本机任意路径
	botComputer := Bot{
		ID:     "b5",
		Grants: []Grant{{Kind: "computer", Target: "local", Level: "full"}},
	}
	if _, lvl, err := CheckWorkGrant(botComputer, projB); err != nil || lvl != "full" {
		t.Fatalf("computer full 应放行任意本机路径: lvl=%s err=%v", lvl, err)
	}
}

// 3) bot_work 执行完成后状态更新为 done、保存 summary 并向源 Bot 对话回写 work_result 条目。
func TestBotWorkCompletionAndSummaryWriteback(t *testing.T) {
	db, err := storage.Open(filepath.Join(t.TempDir(), "profile"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	projDir := filepath.Join(t.TempDir(), "demo-repo")
	_ = os.MkdirAll(projDir, 0o755)

	store := NewStore(db)
	created, err := store.Create(CreateInput{
		Handle: "worker-bot",
		Name:   "执行官",
		Model:  "test-model",
		Grants: []Grant{{Kind: "project", Target: projDir, Level: "commands"}},
	})
	if err != nil {
		t.Fatalf("Create 失败: %v", err)
	}

	runner := &fakeBotRunner{
		runFn: func(_ context.Context, _ task.RunInput, emit func(task.Update)) error {
			emit(task.Update{Text: "已完成测试修复并全部通过。"})
			return nil
		},
	}
	svc := NewChatService(context.Background(), db, store, runner)

	res, err := svc.StartWork(context.Background(), created.ID, created.DefaultChatID, task.StartWorkRequest{
		Title:       "修复构建测试",
		ProjectPath: projDir,
		Prompt:      "请运行测试并修复失败用例",
	}, nil)
	if err != nil {
		t.Fatalf("StartWork 失败: %v", err)
	}
	if res.WorkID == "" || res.SessionID == "" {
		t.Fatalf("StartWork 返回缺少 ID: %+v", res)
	}
	svc.Wait()

	// 检查 bot_work 记录状态与摘要
	works, err := store.ListWork(created.ID)
	if err != nil || len(works) != 1 {
		t.Fatalf("ListWork 异常: err=%v works=%+v", err, works)
	}
	if works[0].Status != "done" || !strings.Contains(works[0].Summary, "已完成测试修复") {
		t.Fatalf("bot_work 状态或摘要不符: %+v", works[0])
	}

	// 检查源 Bot 对话是否收到 work_result 回写
	hist, err := svc.History(created.ID, created.DefaultChatID, 0)
	if err != nil {
		t.Fatalf("History 失败: %v", err)
	}
	foundWorkResult := false
	for _, e := range hist.Entries {
		if e.Kind == "work_result" && e.Payload["workId"] == res.WorkID && e.Payload["status"] == "done" {
			foundWorkResult = true
		}
	}
	if !foundWorkResult {
		t.Fatalf("源 Bot 对话未收到 work_result 回写: %+v", hist.Entries)
	}

	// 检查 sessions.list 与 sessions.get
	sessions, err := svc.ListSessions("bot_work", projDir)
	if err != nil || len(sessions) != 1 || sessions[0].ID != res.SessionID {
		t.Fatalf("ListSessions(bot_work) 异常: err=%v sessions=%+v", err, sessions)
	}
	detail, err := svc.GetSession(res.SessionID)
	if err != nil || detail.Work == nil || detail.Work.Status != "done" {
		t.Fatalf("GetSession 异常: err=%v detail=%+v", err, detail)
	}
}

func TestChatModelSwitchAcrossChannels(t *testing.T) {
	runner := &stubCapRunner{
		reply: "ok",
		models: []task.Model{
			{ID: "cli:eng1:gpt-x", Name: "GPT-X", Provider: "Codex CLI", CLIEngineID: "eng1"},
			{ID: "local:deepseek", Name: "DeepSeek", Provider: "lcy 本机", Local: true, SupportsImage: true},
		},
	}
	st, cs := openCapTestEnv(t, runner)
	bot, err := st.Create(CreateInput{Handle: "clibot", Name: "本地 CLI Bot", AgentID: "cli:eng1", Model: "cli:eng1:gpt-x"})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}
	if bot.AgentID != "cli:eng1" || bot.Model != "cli:eng1:gpt-x" {
		t.Fatalf("CLI Bot 默认通道/模型异常: agent=%q model=%q", bot.AgentID, bot.Model)
	}
	encoded := base64.StdEncoding.EncodeToString(testPNG(t))
	image := task.ImageInput{MediaType: "image/png", DataBase64: encoded}
	if _, err := cs.Send(bot.ID, bot.DefaultChatID, "", image); !errors.Is(err, ErrImageUnsupported) {
		t.Fatalf("CLI 模型应拒绝图片附件，实际 err=%v", err)
	}
	// 切到内置本地模型：下一条消息改走 native 通道并使用所选模型，图片按实际模型校验。
	if _, err := cs.SetChatModel(bot.ID, bot.DefaultChatID, "local:deepseek"); err != nil {
		t.Fatalf("set model: %v", err)
	}
	if _, err := cs.Send(bot.ID, bot.DefaultChatID, "用本地模型回答", image); err != nil {
		t.Fatalf("切到视觉本地模型后应允许图片: %v", err)
	}
	cs.Wait()
	if runner.lastIn.AgentID != "native" || runner.lastIn.ModelID != "local:deepseek" {
		t.Fatalf("切到本地模型后应走 native 通道，实际 agent=%q model=%q", runner.lastIn.AgentID, runner.lastIn.ModelID)
	}
	var agent, model string
	_ = st.db.WithSQL(func(conn *sql.DB) error {
		return conn.QueryRow(`SELECT agent_id, model FROM sessions WHERE id=?`, bot.MainSessionID).Scan(&agent, &model)
	})
	if agent != "native" || model != "local:deepseek" {
		t.Fatalf("会话记录应同步通道与模型，实际 agent=%q model=%q", agent, model)
	}
	// 清除对话模型：恢复 Bot 默认的本地 CLI 通道与模型。
	if _, err := cs.SetChatModel(bot.ID, bot.DefaultChatID, ""); err != nil {
		t.Fatalf("clear model: %v", err)
	}
	if _, err := cs.Send(bot.ID, bot.DefaultChatID, "回到 CLI"); err != nil {
		t.Fatalf("send 2: %v", err)
	}
	cs.Wait()
	if runner.lastIn.AgentID != "cli:eng1" || runner.lastIn.ModelID != "cli:eng1:gpt-x" {
		t.Fatalf("清除覆盖后应回到 CLI 通道，实际 agent=%q model=%q", runner.lastIn.AgentID, runner.lastIn.ModelID)
	}
	_ = st.db.WithSQL(func(conn *sql.DB) error {
		return conn.QueryRow(`SELECT agent_id, model FROM sessions WHERE id=?`, bot.MainSessionID).Scan(&agent, &model)
	})
	if agent != "cli:eng1" || model != "cli:eng1:gpt-x" {
		t.Fatalf("恢复默认后会话记录应回到 CLI 通道，实际 agent=%q model=%q", agent, model)
	}
}
