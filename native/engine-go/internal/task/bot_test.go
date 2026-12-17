package task

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestCreateBotWithoutProjectAndChat(t *testing.T) {
	projectSeen := true
	runner := &scriptRunner{
		models: []Model{{ID: "m1", Name: "Model 1"}},
		handler: func(_ context.Context, input RunInput, emit func(Update)) error {
			projectSeen = input.Project != nil
			emit(Update{Text: "你好，我是纯聊天 Bot。"})
			return nil
		},
	}
	ctx, cancel := context.WithCancel(context.Background())
	svc := New(ctx, runner)
	defer func() { cancel(); svc.Wait() }()

	bot, err := svc.CreateBot(BotInput{Name: "闲聊助手", ModelID: "m1"})
	if err != nil {
		t.Fatalf("期望创建不绑定项目的 Bot 成功，实际 %v", err)
	}
	if bot.ProjectID != nil {
		t.Fatalf("期望不绑定项目的 Bot 没有 projectId，实际 %v", *bot.ProjectID)
	}
	if bot.BotModelID != "m1" || bot.Title != "闲聊助手" {
		t.Fatalf("期望 Bot 绑定模型 m1 且名称正确，实际 %+v", bot)
	}
	// 绑定项目时仍需校验项目存在，防止误传不存在的项目 ID。
	if _, err := svc.CreateBot(BotInput{Name: "错项目", ProjectID: "proj_missing", ModelID: "m1"}); err == nil {
		t.Fatal("期望传入不存在的项目 ID 时拒绝创建")
	}

	sent, err := svc.Send(SendInput{ChatID: bot.ID, ClientMessageID: "hello-1", Text: "你好"})
	if err != nil {
		t.Fatalf("期望不绑定项目的 Bot 可以正常聊天，实际 %v", err)
	}
	if sent.Task.ChatID != bot.ID {
		t.Fatalf("期望任务挂在 Bot 会话下，实际 %+v", sent.Task)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if summary, err := svc.Chat(bot.ID); err == nil && summary.ActiveTaskID == nil {
			page, err := svc.Messages(bot.ID, "", 10)
			if err != nil {
				t.Fatal(err)
			}
			var reply string
			for _, msg := range page.Items {
				if msg.Role == "assistant" {
					reply = msg.Text
				}
			}
			if !strings.Contains(reply, "纯聊天 Bot") {
				t.Fatalf("期望收到助手回复，实际 %q", reply)
			}
			if projectSeen {
				t.Fatal("期望无项目 Bot 的任务不带项目上下文")
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("等待纯聊天 Bot 回复超时")
}
