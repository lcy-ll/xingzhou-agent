package task

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/storage"
)

func waitGroupMessage(t *testing.T, svc *Service, groupID, messageID string, done func(GroupMessage) bool) GroupMessage {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		detail, err := svc.GroupDetail(groupID)
		if err == nil {
			for _, msg := range detail.Messages {
				if msg.ID == messageID && done(msg) {
					return msg
				}
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	detail, _ := svc.GroupDetail(groupID)
	t.Fatalf("等待群聊消息 %s 完成超时，当前: %+v", messageID, detail.Messages)
	return GroupMessage{}
}

func allTurnsDone(msg GroupMessage) bool {
	for _, turn := range msg.Turns {
		if turn.Status == "queued" || turn.Status == "running" || turn.Status == "waiting" {
			return false
		}
	}
	return true
}

func TestGroupCreateUpdateValidation(t *testing.T) {
	svc := New(context.Background(), &scriptRunner{models: []Model{{ID: "m1", Name: "Model 1"}}})
	proj, err := svc.AddProject(t.TempDir(), "demo")
	if err != nil {
		t.Fatal(err)
	}
	botA, err := svc.CreateBot(BotInput{Name: "大肥鱼", ProjectID: proj.ID, ModelID: "m1"})
	if err != nil {
		t.Fatal(err)
	}
	botB, err := svc.CreateBot(BotInput{Name: "c", ProjectID: proj.ID, ModelID: "m1"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CreateGroup(GroupInput{ProjectID: proj.ID, Name: "test", MemberIDs: []string{botA.ID}}); err == nil {
		t.Fatal("期望单个成员的群聊被拒绝")
	}
	if _, err := svc.CreateGroup(GroupInput{ProjectID: proj.ID, Name: "test", MemberIDs: []string{botA.ID, botA.ID}}); err == nil {
		t.Fatal("期望重复成员被拒绝")
	}
	if _, err := svc.CreateGroup(GroupInput{ProjectID: proj.ID, Name: "  ", MemberIDs: []string{botA.ID, botB.ID}}); err == nil {
		t.Fatal("期望空群名被拒绝")
	}
	group, err := svc.CreateGroup(GroupInput{ProjectID: proj.ID, Name: "test", MemberIDs: []string{botA.ID, botB.ID}})
	if err != nil {
		t.Fatal(err)
	}
	if group.ReplyMode.Kind != groupReplyAll || len(group.Members) != 2 {
		t.Fatalf("期望默认所有 bots 回复且成员为 2，实际 %+v", group)
	}
	updated, err := svc.UpdateGroup(GroupUpdateInput{GroupID: group.ID, ReplyMode: &GroupReplyMode{Kind: groupReplyBot, BotID: botB.ID}})
	if err != nil || updated.ReplyMode.Kind != groupReplyBot || updated.ReplyMode.BotID != botB.ID {
		t.Fatalf("更新回复模式失败: %+v %v", updated, err)
	}
	// 移除当前指定的回复 Bot 后，回复模式应回退为仅在被提及时。
	updated, err = svc.UpdateGroup(GroupUpdateInput{GroupID: group.ID, MemberIDs: []string{botA.ID, botB.ID}, Name: stringPtr("新群名")})
	if err != nil || updated.Name != "新群名" {
		t.Fatalf("更新群名失败: %+v %v", updated, err)
	}
	botC, err := svc.CreateBot(BotInput{Name: "第三人", ProjectID: proj.ID, ModelID: "m1"})
	if err != nil {
		t.Fatal(err)
	}
	updated, err = svc.UpdateGroup(GroupUpdateInput{GroupID: group.ID, MemberIDs: []string{botA.ID, botC.ID}})
	if err != nil {
		t.Fatal(err)
	}
	if len(updated.Members) != 2 || updated.Members[1].BotID != botC.ID {
		t.Fatalf("期望成员替换成功，实际 %+v", updated.Members)
	}
	if updated.ReplyMode.Kind != groupReplyMentions {
		t.Fatalf("期望移除指定回复 Bot 后回退为 mentions，实际 %+v", updated.ReplyMode)
	}
	if _, err := svc.DeleteGroup(group.ID); err != nil {
		t.Fatal(err)
	}
	if list := svc.Groups(); len(list) != 0 {
		t.Fatalf("期望删除后群聊列表为空，实际 %+v", list)
	}
}

func stringPtr(v string) *string { return &v }

func TestGroupSendMentionsReplyModeAndSharedContext(t *testing.T) {
	var mu sync.Mutex
	prompts := make(map[string][]string)
	runner := &scriptRunner{
		models: []Model{{ID: "m1", Name: "Model 1"}},
		handler: func(_ context.Context, input RunInput, emit func(Update)) error {
			prompt := ""
			if len(input.Turns) > 0 {
				prompt = input.Turns[0].Text
			}
			mu.Lock()
			prompts[input.BotName] = append(prompts[input.BotName], prompt)
			mu.Unlock()
			emit(Update{Text: input.BotName + " 的回复"})
			return nil
		},
	}
	svc := New(context.Background(), runner)
	proj, _ := svc.AddProject(t.TempDir(), "demo")
	botA, _ := svc.CreateBot(BotInput{Name: "大肥鱼", ProjectID: proj.ID, ModelID: "m1"})
	botB, _ := svc.CreateBot(BotInput{Name: "c", ProjectID: proj.ID, ModelID: "m1"})
	group, err := svc.CreateGroup(GroupInput{ProjectID: proj.ID, Name: "test", MemberIDs: []string{botA.ID, botB.ID}})
	if err != nil {
		t.Fatal(err)
	}

	first, err := svc.SendGroupMessage(GroupSendInput{GroupID: group.ID, ClientMessageID: "cm-1", Text: "这个群可以干什么？"})
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Turns) != 2 {
		t.Fatalf("期望默认所有成员各回复一轮，实际 %+v", first.Turns)
	}
	first = waitGroupMessage(t, svc, group.ID, first.ID, allTurnsDone)
	for _, turn := range first.Turns {
		if turn.Status != "completed" || !strings.Contains(turn.Text, "的回复") {
			t.Fatalf("期望回复完成，实际 %+v", turn)
		}
	}
	// 幂等：同一 ClientMessageID 与文本返回同一条消息。
	again, err := svc.SendGroupMessage(GroupSendInput{GroupID: group.ID, ClientMessageID: "cm-1", Text: "这个群可以干什么？"})
	if err != nil || again.ID != first.ID {
		t.Fatalf("期望幂等返回原消息，实际 %+v %v", again, err)
	}

	// 明确 @ 成员时只触发被提及的 Bot。
	second, err := svc.SendGroupMessage(GroupSendInput{GroupID: group.ID, ClientMessageID: "cm-2", Text: "@c 你来说说"})
	if err != nil {
		t.Fatal(err)
	}
	if len(second.Turns) != 1 || second.Turns[0].BotID != botB.ID {
		t.Fatalf("期望只触发被 @ 的 c，实际 %+v", second.Turns)
	}
	waitGroupMessage(t, svc, group.ID, second.ID, allTurnsDone)

	// @everyone 触发所有成员。
	third, err := svc.SendGroupMessage(GroupSendInput{GroupID: group.ID, ClientMessageID: "cm-3", Text: "@everyone 一起回答"})
	if err != nil {
		t.Fatal(err)
	}
	if len(third.Turns) != 2 {
		t.Fatalf("@everyone 应触发全部成员，实际 %+v", third.Turns)
	}
	waitGroupMessage(t, svc, group.ID, third.ID, allTurnsDone)

	// 切换为仅在提及时：未 @ 不触发回复，@ 后触发。
	if _, err := svc.UpdateGroup(GroupUpdateInput{GroupID: group.ID, ReplyMode: &GroupReplyMode{Kind: groupReplyMentions}}); err != nil {
		t.Fatal(err)
	}
	quiet, err := svc.SendGroupMessage(GroupSendInput{GroupID: group.ID, ClientMessageID: "cm-4", Text: "随便聊聊"})
	if err != nil {
		t.Fatal(err)
	}
	if len(quiet.Turns) != 0 {
		t.Fatalf("期望仅在提及时未 @ 不触发回复，实际 %+v", quiet.Turns)
	}
	mention, err := svc.SendGroupMessage(GroupSendInput{GroupID: group.ID, ClientMessageID: "cm-5", Text: "@大肥鱼 你怎么看"})
	if err != nil || len(mention.Turns) != 1 || mention.Turns[0].BotID != botA.ID {
		t.Fatalf("期望 @大肥鱼 触发对应成员，实际 %+v %v", mention.Turns, err)
	}
	waitGroupMessage(t, svc, group.ID, mention.ID, allTurnsDone)

	// 指定成员回复模式。
	if _, err := svc.UpdateGroup(GroupUpdateInput{GroupID: group.ID, ReplyMode: &GroupReplyMode{Kind: groupReplyBot, BotID: botB.ID}}); err != nil {
		t.Fatal(err)
	}
	direct, err := svc.SendGroupMessage(GroupSendInput{GroupID: group.ID, ClientMessageID: "cm-6", Text: "请回答"})
	if err != nil || len(direct.Turns) != 1 || direct.Turns[0].BotID != botB.ID {
		t.Fatalf("期望指定 Bot 回复，实际 %+v %v", direct.Turns, err)
	}
	waitGroupMessage(t, svc, group.ID, direct.ID, allTurnsDone)

	// 后续轮次的提示词应包含群名、共享历史（包括之前 Bot 的回复）和当前用户消息。
	mu.Lock()
	defer mu.Unlock()
	cPrompts := prompts["c"]
	if len(cPrompts) == 0 {
		t.Fatal("期望 c 至少被调用一次")
	}
	last := cPrompts[len(cPrompts)-1]
	for _, want := range []string{"群聊「test」", "大肥鱼", "这个群可以干什么？", "大肥鱼 的回复", "请回答"} {
		if !strings.Contains(last, want) {
			t.Fatalf("期望群聊提示词包含 %q，实际:\n%s", want, last)
		}
	}
}

func TestGroupBotMentionHandoff(t *testing.T) {
	runner := &scriptRunner{
		models: []Model{{ID: "m1", Name: "Model 1"}},
		handler: func(_ context.Context, input RunInput, emit func(Update)) error {
			if input.BotName == "大肥鱼" {
				emit(Update{Text: "我先查一下，@c 你补充一下。"})
			} else {
				emit(Update{Text: "补充完毕，@大肥鱼 已同步。"})
			}
			return nil
		},
	}
	svc := New(context.Background(), runner)
	proj, _ := svc.AddProject(t.TempDir(), "demo")
	botA, _ := svc.CreateBot(BotInput{Name: "大肥鱼", ProjectID: proj.ID, ModelID: "m1"})
	botB, _ := svc.CreateBot(BotInput{Name: "c", ProjectID: proj.ID, ModelID: "m1"})
	group, err := svc.CreateGroup(GroupInput{
		ProjectID: proj.ID, Name: "test", MemberIDs: []string{botA.ID, botB.ID},
		ReplyMode: &GroupReplyMode{Kind: groupReplyBot, BotID: botA.ID},
	})
	if err != nil {
		t.Fatal(err)
	}
	sent, err := svc.SendGroupMessage(GroupSendInput{GroupID: group.ID, ClientMessageID: "handoff-1", Text: "你们讨论一下"})
	if err != nil {
		t.Fatal(err)
	}
	done := waitGroupMessage(t, svc, group.ID, sent.ID, func(msg GroupMessage) bool {
		return len(msg.Turns) >= 2 && allTurnsDone(msg)
	})
	if done.Turns[0].BotID != botA.ID || done.Turns[1].BotID != botB.ID {
		t.Fatalf("期望先大肥鱼后 c 接话，实际 %+v", done.Turns)
	}
	if done.Turns[1].MentionedBy != "大肥鱼" {
		t.Fatalf("期望 c 的轮次记录由大肥鱼提及触发，实际 %+v", done.Turns[1])
	}
	// c 回复中又 @ 了大肥鱼，但大肥鱼已在本条消息回复过，不应再次触发形成循环。
	time.Sleep(80 * time.Millisecond)
	detail, _ := svc.GroupDetail(group.ID)
	for _, msg := range detail.Messages {
		if msg.ID == sent.ID && len(msg.Turns) != 2 {
			t.Fatalf("期望同一条消息内每个 Bot 至多回复一次，实际 %d 轮", len(msg.Turns))
		}
	}
}

func TestGroupPersistenceRestoreAndDelete(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dataDir := t.TempDir()
	db, err := storage.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	runner := &scriptRunner{
		models: []Model{{ID: "m1", Name: "Model 1"}},
		handler: func(_ context.Context, input RunInput, emit func(Update)) error {
			emit(Update{Text: "持久化回复：" + input.BotName})
			return nil
		},
	}
	svc, err := NewPersistent(ctx, runner, db)
	if err != nil {
		t.Fatal(err)
	}
	proj, err := svc.AddProject(t.TempDir(), "persist")
	if err != nil {
		t.Fatal(err)
	}
	botA, _ := svc.CreateBot(BotInput{Name: "大肥鱼", ProjectID: proj.ID, ModelID: "m1"})
	botB, _ := svc.CreateBot(BotInput{Name: "c", ProjectID: proj.ID, ModelID: "m1"})
	group, err := svc.CreateGroup(GroupInput{ProjectID: proj.ID, Name: "持久化群", MemberIDs: []string{botA.ID, botB.ID}})
	if err != nil {
		t.Fatal(err)
	}
	sent, err := svc.SendGroupMessage(GroupSendInput{GroupID: group.ID, ClientMessageID: "persist-1", Text: "记住这件事"})
	if err != nil {
		t.Fatal(err)
	}
	waitGroupMessage(t, svc, group.ID, sent.ID, allTurnsDone)
	// 隐藏的群内会话不应出现在普通会话列表里。
	page, err := svc.Chats("", 50)
	if err != nil {
		t.Fatal(err)
	}
	for _, chat := range page.Items {
		if chat.GroupID != "" || chat.Hidden {
			t.Fatalf("隐藏群聊会话不应出现在会话列表: %+v", chat)
		}
	}
	svc.Wait()
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db2, err := storage.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer db2.Close()
	svc2, err := NewPersistent(ctx, runner, db2)
	if err != nil {
		t.Fatal(err)
	}
	defer svc2.Wait()
	groups := svc2.Groups()
	if len(groups) != 1 || groups[0].ID != group.ID || groups[0].LatestPreview == "" {
		t.Fatalf("期望恢复群聊与最近预览，实际 %+v", groups)
	}
	detail, err := svc2.GroupDetail(group.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(detail.Messages) != 1 || len(detail.Messages[0].Turns) != 2 {
		t.Fatalf("期望恢复历史消息与回复，实际 %+v", detail.Messages)
	}
	for _, turn := range detail.Messages[0].Turns {
		if !strings.Contains(turn.Text, "持久化回复") || turn.Status != "completed" {
			t.Fatalf("期望恢复回复文本与完成状态，实际 %+v", turn)
		}
	}
	// 重启后继续发送，新提示词应包含此前历史。
	next, err := svc2.SendGroupMessage(GroupSendInput{GroupID: group.ID, ClientMessageID: "persist-2", Text: "继续"})
	if err != nil {
		t.Fatal(err)
	}
	waitGroupMessage(t, svc2, group.ID, next.ID, allTurnsDone)
	// 删除群聊应清理消息与隐藏会话。
	if _, err := svc2.DeleteGroup(group.ID); err != nil {
		t.Fatal(err)
	}
	if len(svc2.Groups()) != 0 {
		t.Fatal("期望删除后群聊列表为空")
	}
}

func TestDeleteBotDetachesFromGroup(t *testing.T) {
	svc := New(context.Background(), &scriptRunner{models: []Model{{ID: "m1", Name: "Model 1"}}})
	proj, _ := svc.AddProject(t.TempDir(), "demo")
	botA, _ := svc.CreateBot(BotInput{Name: "大肥鱼", ProjectID: proj.ID, ModelID: "m1"})
	botB, _ := svc.CreateBot(BotInput{Name: "c", ProjectID: proj.ID, ModelID: "m1"})
	group, err := svc.CreateGroup(GroupInput{
		ProjectID: proj.ID, Name: "test", MemberIDs: []string{botA.ID, botB.ID},
		ReplyMode: &GroupReplyMode{Kind: groupReplyBot, BotID: botB.ID},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.DeleteChat(botB.ID); err != nil {
		t.Fatal(err)
	}
	detail, err := svc.GroupDetail(group.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(detail.Group.Members) != 1 || detail.Group.Members[0].BotID != botA.ID {
		t.Fatalf("期望删除 Bot 后群成员只剩大肥鱼，实际 %+v", detail.Group.Members)
	}
	if detail.Group.ReplyMode.Kind != groupReplyMentions {
		t.Fatalf("期望移除指定回复 Bot 后回退为 mentions，实际 %+v", detail.Group.ReplyMode)
	}
	if _, err := svc.DeleteChat(botA.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SendGroupMessage(GroupSendInput{GroupID: group.ID, ClientMessageID: "empty-1", Text: "还有人吗"}); err == nil {
		t.Fatal("期望群聊无可用成员时发送失败")
	}
}

func TestGroupWithoutProjectPureChat(t *testing.T) {
	runner := &scriptRunner{
		models: []Model{{ID: "m1", Name: "Model 1"}},
		handler: func(_ context.Context, input RunInput, emit func(Update)) error {
			emit(Update{Text: input.BotName + " 的讨论"})
			return nil
		},
	}
	svc := New(context.Background(), runner)
	pureA, err := svc.CreateBot(BotInput{Name: "甲", ModelID: "m1"})
	if err != nil {
		t.Fatal(err)
	}
	pureB, err := svc.CreateBot(BotInput{Name: "乙", ModelID: "m1"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CreateBot(BotInput{Name: "重复", ModelID: "m1"}); err != nil {
		t.Fatal(err)
	}
	// 不传 projectId 创建纯聊天群聊：允许两个不绑定项目的 Bot 加入，且群聊本身没有 projectId。
	group, err := svc.CreateGroup(GroupInput{Name: "闲聊群", MemberIDs: []string{pureA.ID, pureB.ID}})
	if err != nil {
		t.Fatalf("期望不绑定项目的群聊创建成功，实际 %v", err)
	}
	if group.ProjectID != nil {
		t.Fatalf("期望纯聊天群聊没有 projectId，实际 %q", *group.ProjectID)
	}

	// 绑定项目的 Bot 也可以加入纯聊天群聊，讨论时按群聊的无项目上下文执行。
	proj, err := svc.AddProject(t.TempDir(), "demo")
	if err != nil {
		t.Fatal(err)
	}
	projectBot, err := svc.CreateBot(BotInput{Name: "丙", ProjectID: proj.ID, ModelID: "m1"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.UpdateGroup(GroupUpdateInput{GroupID: group.ID, MemberIDs: []string{pureA.ID, pureB.ID, projectBot.ID}}); err != nil {
		t.Fatalf("期望更新纯聊天群成员成功，实际 %v", err)
	}

	msg, err := svc.SendGroupMessage(GroupSendInput{GroupID: group.ID, ClientMessageID: "pure-1", Text: "聊聊方案"})
	if err != nil {
		t.Fatal(err)
	}
	if len(msg.Turns) != 3 {
		t.Fatalf("期望三位成员各回复一轮，实际 %+v", msg.Turns)
	}
	msg = waitGroupMessage(t, svc, group.ID, msg.ID, allTurnsDone)
	for _, turn := range msg.Turns {
		if turn.Status != "completed" || !strings.Contains(turn.Text, "的讨论") {
			t.Fatalf("期望纯聊天群成员正常回复，实际 %+v", turn)
		}
	}
	svc.mu.Lock()
	for key, hidden := range svc.groupChats {
		if hidden.chat.GroupID == group.ID && hidden.chat.ProjectID != nil {
			svc.mu.Unlock()
			t.Fatalf("期望群聊隐藏会话 %s 不带项目上下文，实际 %q", key, *hidden.chat.ProjectID)
		}
	}
	svc.mu.Unlock()

	// 传入不存在的项目 ID 仍应拒绝，避免误绑到已删除项目。
	if _, err := svc.CreateGroup(GroupInput{ProjectID: "proj_missing", Name: "错群", MemberIDs: []string{pureA.ID, pureB.ID}}); err == nil {
		t.Fatal("期望传入不存在的项目 ID 时拒绝创建群聊")
	}
}

func TestRetryFailedGroupTurn(t *testing.T) {
	var mu sync.Mutex
	attempts := map[string]int{}
	runner := &scriptRunner{
		models: []Model{{ID: "m1", Name: "Model 1"}},
		handler: func(_ context.Context, input RunInput, emit func(Update)) error {
			mu.Lock()
			attempts[input.BotName]++
			n := attempts[input.BotName]
			mu.Unlock()
			if input.BotName == "甲" && n == 1 {
				return errors.New("模拟调用失败")
			}
			emit(Update{Text: input.BotName + " 的回复"})
			return nil
		},
	}
	svc := New(context.Background(), runner)
	botA, err := svc.CreateBot(BotInput{Name: "甲", ModelID: "m1"})
	if err != nil {
		t.Fatal(err)
	}
	botB, err := svc.CreateBot(BotInput{Name: "乙", ModelID: "m1"})
	if err != nil {
		t.Fatal(err)
	}
	group, err := svc.CreateGroup(GroupInput{Name: "重试群", MemberIDs: []string{botA.ID, botB.ID}})
	if err != nil {
		t.Fatal(err)
	}
	msg, err := svc.SendGroupMessage(GroupSendInput{GroupID: group.ID, ClientMessageID: "retry-1", Text: "一起回答"})
	if err != nil {
		t.Fatal(err)
	}
	msg = waitGroupMessage(t, svc, group.ID, msg.ID, allTurnsDone)
	failedTurnID := ""
	for _, turn := range msg.Turns {
		if turn.BotName == "甲" {
			if turn.Status != "failed" || turn.Error == "" {
				t.Fatalf("期望甲的首轮回复失败并带错误信息，实际 %+v", turn)
			}
			failedTurnID = turn.ID
		} else if turn.Status != "completed" {
			t.Fatalf("期望乙正常完成，实际 %+v", turn)
		}
	}
	if failedTurnID == "" {
		t.Fatal("未找到失败的甲轮次")
	}
	// 只重试失败的那一轮，成功轮次保持不变。
	retried, err := svc.RetryGroupMessage(GroupRetryInput{GroupID: group.ID, MessageID: msg.ID, TurnID: failedTurnID})
	if err != nil {
		t.Fatalf("期望重试失败轮次成功，实际 %v", err)
	}
	if len(retried.Turns) != 2 {
		t.Fatalf("期望重试不新增轮次，实际 %d", len(retried.Turns))
	}
	done := waitGroupMessage(t, svc, group.ID, msg.ID, allTurnsDone)
	for _, turn := range done.Turns {
		if turn.Status != "completed" || !strings.Contains(turn.Text, "的回复") {
			t.Fatalf("期望重试后全部完成，实际 %+v", turn)
		}
	}
	// 已完成的轮次不允许再次重试。
	if _, err := svc.RetryGroupMessage(GroupRetryInput{GroupID: group.ID, MessageID: msg.ID, TurnID: failedTurnID}); err == nil {
		t.Fatal("期望已完成轮次再次重试被拒绝")
	}
	if _, err := svc.RetryGroupMessage(GroupRetryInput{GroupID: group.ID, MessageID: "gmsg_missing"}); err == nil {
		t.Fatal("期望消息不存在时重试被拒绝")
	}
}
