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
