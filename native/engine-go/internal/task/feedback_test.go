package task

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"
)

type feedbackRecord struct {
	Scope string
	Kind  string
	Text  string
}

type recordingRunner struct {
	*scriptRunner
	mu      sync.Mutex
	records []feedbackRecord
}

func (r *recordingRunner) RecordMessageFeedback(scope, kind, text string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.records = append(r.records, feedbackRecord{Scope: scope, Kind: kind, Text: text})
	return nil
}

func (r *recordingRunner) snapshot() []feedbackRecord {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]feedbackRecord(nil), r.records...)
}

func TestMessageReactionSavesAndRecordsMemory(t *testing.T) {
	runner := &recordingRunner{scriptRunner: &scriptRunner{
		models: []Model{{ID: "m1", Name: "Model 1"}},
		handler: func(_ context.Context, input RunInput, emit func(Update)) error {
			emit(Update{Text: "这是回答正文，用于测试表情反馈记录。"})
			return nil
		},
	}}
	ctx, cancel := context.WithCancel(context.Background())
	svc := New(ctx, runner)
	defer func() { cancel(); svc.Wait() }()

	proj, err := svc.AddProject(t.TempDir(), "demo")
	if err != nil {
		t.Fatal(err)
	}
	chat, err := svc.CreateChat(&proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Send(SendInput{ChatID: chat.ID, ClientMessageID: "react-1", Text: "帮我看看"}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	var assistantID string
	for time.Now().Before(deadline) {
		if summary, err := svc.Chat(chat.ID); err == nil && summary.ActiveTaskID == nil {
			page, err := svc.Messages(chat.ID, "", 10)
			if err != nil {
				t.Fatal(err)
			}
			for _, msg := range page.Items {
				if msg.Role == "assistant" {
					assistantID = msg.ID
				}
			}
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if assistantID == "" {
		t.Fatal("未等到助手回复")
	}

	// 不满意表情：保存到消息并写入纠正记忆（项目范围）。
	updated, err := svc.ReactMessage(chat.ID, assistantID, "😢")
	if err != nil {
		t.Fatal(err)
	}
	if updated.Reaction != "😢" {
		t.Fatalf("期望消息保存表情反馈，实际 %q", updated.Reaction)
	}
	records := runner.snapshot()
	if len(records) != 1 {
		t.Fatalf("期望写入 1 条反馈记忆，实际 %d 条", len(records))
	}
	if records[0].Kind != "correction" || records[0].Scope != proj.Path {
		t.Fatalf("期望不满意表情记为项目范围纠正记忆，实际 %+v", records[0])
	}
	for _, want := range []string{"😢", "不满意", "这是回答正文"} {
		if !strings.Contains(records[0].Text, want) {
			t.Fatalf("期望反馈记忆包含 %q，实际 %q", want, records[0].Text)
		}
	}

	// 切换为满意表情：新增偏好记忆。
	if _, err := svc.ReactMessage(chat.ID, assistantID, "👍"); err != nil {
		t.Fatal(err)
	}
	records = runner.snapshot()
	if len(records) != 2 || records[1].Kind != "preference" || !strings.Contains(records[1].Text, "👍") {
		t.Fatalf("期望满意表情记为偏好记忆，实际 %+v", records)
	}

	// 取消表情：清空消息上的反馈且不再新增记忆。
	cleared, err := svc.ReactMessage(chat.ID, assistantID, "")
	if err != nil {
		t.Fatal(err)
	}
	if cleared.Reaction != "" {
		t.Fatalf("期望取消后表情为空，实际 %q", cleared.Reaction)
	}
	if len(runner.snapshot()) != 2 {
		t.Fatal("取消表情不应再写入记忆")
	}
	// 持久化结果可被重新读取。
	page, err := svc.Messages(chat.ID, "", 10)
	if err != nil {
		t.Fatal(err)
	}
	for _, msg := range page.Items {
		if msg.ID == assistantID && msg.Reaction != "" {
			t.Fatalf("期望取消后的消息存储为空表情，实际 %q", msg.Reaction)
		}
	}

	// 未知表情与不存在的消息应被拒绝。
	if _, err := svc.ReactMessage(chat.ID, assistantID, "🚀"); err == nil {
		t.Fatal("期望未知表情被拒绝")
	}
	if _, err := svc.ReactMessage(chat.ID, "msg_missing", "👍"); err == nil {
		t.Fatal("期望不存在的消息被拒绝")
	}
}

func TestGroupTurnReactionSavesAndRecordsMemory(t *testing.T) {
	runner := &recordingRunner{scriptRunner: &scriptRunner{
		models: []Model{{ID: "m1", Name: "Model 1"}},
		handler: func(_ context.Context, input RunInput, emit func(Update)) error {
			emit(Update{Text: input.BotName + " 的群聊回答正文。"})
			return nil
		},
	}}
	svc := New(context.Background(), runner)
	botA, _ := svc.CreateBot(BotInput{Name: "大肥鱼", ModelID: "m1"})
	botB, _ := svc.CreateBot(BotInput{Name: "c", ModelID: "m1"})
	group, err := svc.CreateGroup(GroupInput{Name: "反馈群", MemberIDs: []string{botA.ID, botB.ID}})
	if err != nil {
		t.Fatal(err)
	}
	sent, err := svc.SendGroupMessage(GroupSendInput{GroupID: group.ID, ClientMessageID: "react-g-1", Text: "给个方案"})
	if err != nil {
		t.Fatal(err)
	}
	done := waitGroupMessage(t, svc, group.ID, sent.ID, allTurnsDone)
	turn := done.Turns[0]
	updated, err := svc.ReactGroupTurn(GroupReactInput{GroupID: group.ID, MessageID: sent.ID, TurnID: turn.ID, Reaction: "👍"})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Turns[0].Reaction != "👍" {
		t.Fatalf("期望群聊轮次保存表情反馈，实际 %+v", updated.Turns[0])
	}
	records := runner.snapshot()
	if len(records) != 1 || records[0].Kind != "preference" || records[0].Scope != "" {
		t.Fatalf("期望无项目群聊反馈记为全局偏好记忆，实际 %+v", records)
	}
	if !strings.Contains(records[0].Text, turn.BotName) || !strings.Contains(records[0].Text, "👍") {
		t.Fatalf("期望反馈记忆包含 Bot 名称与表情，实际 %q", records[0].Text)
	}
	if _, err := svc.ReactGroupTurn(GroupReactInput{GroupID: group.ID, MessageID: sent.ID, TurnID: "gturn_missing", Reaction: "👍"}); err == nil {
		t.Fatal("期望不存在的轮次被拒绝")
	}
	if _, err := svc.ReactGroupTurn(GroupReactInput{GroupID: group.ID, MessageID: sent.ID, TurnID: turn.ID, Reaction: "🚀"}); err == nil {
		t.Fatal("期望未知表情被拒绝")
	}
}
