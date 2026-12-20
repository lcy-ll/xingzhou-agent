package task

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/storage"
)

type burstRunner struct{}

func (burstRunner) Models() []Model { return []Model{{ID: "burst"}} }

func (burstRunner) Validate(string, *string) error { return nil }

func (burstRunner) Run(ctx context.Context, _ RunInput, emit func(Update)) error {
	emit(Update{ToolName: "read_file", ToolStatus: "running", ToolDetail: "README.md"})
	for i := 0; i < MaxEvents+3; i++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		emit(Update{Text: "点"})
	}
	emit(Update{ToolName: "read_file", ToolStatus: "completed"})
	return nil
}

func TestRecoverFromEventGap(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	service := New(ctx, burstRunner{})
	chat, err := service.CreateChat(nil)
	if err != nil {
		t.Fatal(err)
	}
	reply, err := service.Send(SendInput{ChatID: chat.ID, ClientMessageID: "one", Text: "长回复"})
	if err != nil {
		t.Fatal(err)
	}

	var snapshot TaskSnapshot
	for {
		snapshot, err = service.Snapshot(reply.Task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if snapshot.Task.Status == "completed" {
			break
		}
		select {
		case <-service.Changed():
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	if snapshot.FirstAvailableSeq <= 1 || len([]rune(snapshot.AssistantMessage.Text)) != MaxEvents+3 {
		t.Fatalf("快照不完整: %+v", snapshot)
	}
	result, err := service.Result(reply.Task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.ToolSteps) != 1 || result.ToolSteps[0].Detail != "README.md" || result.ToolSteps[0].Status != "completed" {
		t.Fatalf("滚动事件裁剪后仍应保留步骤详情: %+v", result.ToolSteps)
	}
	if snapshot.AssistantMessage.DurationMS == nil || snapshot.AssistantMessage.ToolStepCount != 1 {
		t.Fatalf("已完成轮次缺少用时或步骤数: %+v", snapshot.AssistantMessage)
	}

	_, err = service.Events(reply.Task.ID, 0, 1)
	var problem *Error
	if !errors.As(err, &problem) || problem.Code != "event_gap" {
		t.Fatalf("应报告事件缺口: %v", err)
	}
	page, err := service.Events(reply.Task.ID, snapshot.FirstAvailableSeq-1, 2)
	if err != nil || len(page.Events) != 2 || page.Events[0].Seq != snapshot.FirstAvailableSeq || !page.HasMore {
		t.Fatalf("裁剪后回放错误: %+v %v", page, err)
	}
	page, err = service.Events(reply.Task.ID, snapshot.LastSeq, 1)
	if err != nil || len(page.Events) != 0 || page.NextSeq != snapshot.LastSeq {
		t.Fatalf("从快照接续失败: %+v %v", page, err)
	}
}

type rootRunner struct {
	captureRunner
	root string
}

func (r *rootRunner) WorkspaceRoot() string { return r.root }

func TestChatWorkspaceDirUsesConfiguredRoot(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	db, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	chosen := t.TempDir()
	canonical, err := filepath.EvalSymlinks(chosen)
	if err != nil {
		t.Fatal(err)
	}
	service, err := NewPersistent(ctx, &rootRunner{root: canonical}, db)
	if err != nil {
		t.Fatal(err)
	}
	chat, err := service.CreateChat(nil)
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(canonical, chat.CreatedAt.UTC().Format(time.DateOnly), chat.ID)
	if chat.WorkspaceDir != want || service.localWorkspace(chat.Chat) != want {
		t.Fatalf("新对话应使用配置的默认保存根目录: got=%q want=%q", chat.WorkspaceDir, want)
	}
	legacy := Chat{ID: "chat_old", CreatedAt: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)}
	wantLegacy := filepath.Join(db.ProfileDir(), "workspaces", "2026-01-02", "chat_old")
	if got := service.localWorkspace(legacy); got != wantLegacy {
		t.Fatalf("没有记录位置的旧对话应保持内置工作区: got=%q want=%q", got, wantLegacy)
	}

	plainDB, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer plainDB.Close()
	plain, err := NewPersistent(ctx, &captureRunner{}, plainDB)
	if err != nil {
		t.Fatal(err)
	}
	chat2, err := plain.CreateChat(nil)
	if err != nil {
		t.Fatal(err)
	}
	if chat2.WorkspaceDir != "" || plain.localWorkspace(chat2.Chat) !=
		filepath.Join(plainDB.ProfileDir(), "workspaces", chat2.CreatedAt.UTC().Format(time.DateOnly), chat2.ID) {
		t.Fatalf("未配置保存位置时应沿用内置工作区: %q %q", chat2.WorkspaceDir, plain.localWorkspace(chat2.Chat))
	}
}

func TestClipHistoryTextKeepsRecentAndTrimsOld(t *testing.T) {
	longAssistant := strings.Repeat("详细汇报内容", 300)
	if got := clipHistoryText("assistant", longAssistant, recentHistoryFull-1); got != longAssistant {
		t.Fatalf("最近 %d 条历史应保留原文", recentHistoryFull)
	}
	withTail := "这是开头。" + strings.Repeat("详细汇报内容", 300) + "最终结论：采用方案 B。"
	got := clipHistoryText("assistant", withTail, recentHistoryFull)
	if !strings.Contains(got, "…（较早消息中段已节选）…") || !strings.HasSuffix(got, "最终结论：采用方案 B。") {
		t.Fatalf("较早助手回复应保留结尾结论，实际: %s", got[len(got)-40:])
	}
	if len([]rune(got)) != historyAssistantMaxRunes+len([]rune("…（较早消息中段已节选）…")) {
		t.Fatalf("较早助手回复应按 %d 字节选，实际 %d 字", historyAssistantMaxRunes, len([]rune(got)))
	}
	longUser := strings.Repeat("用户背景说明", 700) + "末尾诉求：记住蓝色大象。"
	userGot := clipHistoryText("user", longUser, recentHistoryFull)
	if len([]rune(userGot)) != historyUserMaxRunes+len([]rune("…（较早消息中段已节选）…")) || !strings.HasSuffix(userGot, "末尾诉求：记住蓝色大象。") {
		t.Fatalf("较早用户消息应保留末尾诉求，实际 %d 字", len([]rune(userGot)))
	}
	short := "短消息"
	if clipHistoryText("user", short, 20) != short {
		t.Fatal("未超限的历史消息不应被改写")
	}
}
