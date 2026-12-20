package bots

import (
	"database/sql"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/task"
)

func TestBotChatRenameArchiveDelete(t *testing.T) {
	st, cs := openCapTestEnv(t, &stubCapRunner{reply: "好的"})
	bot, err := st.Create(CreateInput{Handle: "chat-admin", Name: "对话管家", Model: "test-model"})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}
	extra, err := st.CreateChat(bot.ID, "临时对话")
	if err != nil {
		t.Fatalf("create chat: %v", err)
	}

	// 重命名同步更新 bot_chats 与 sessions 标题。
	renamed, err := cs.RenameChat(bot.ID, extra.ID, "排查构建失败")
	if err != nil || renamed.Title != "排查构建失败" {
		t.Fatalf("rename failed: %+v err=%v", renamed, err)
	}
	var sessTitle string
	if err := st.db.WithSQL(func(conn *sql.DB) error {
		return conn.QueryRow(`SELECT title FROM sessions WHERE id=?`, extra.SessionID).Scan(&sessTitle)
	}); err != nil || sessTitle != "排查构建失败" {
		t.Fatalf("session title not synced: %q err=%v", sessTitle, err)
	}
	// 通过 ListChats 校验持久化结果。
	chats, _ := st.ListChats(bot.ID)
	found := false
	for _, c := range chats {
		if c.ID == extra.ID {
			found = true
			if c.Title != "排查构建失败" {
				t.Fatalf("title not persisted: %q", c.Title)
			}
		}
	}
	if !found {
		t.Fatal("renamed chat missing")
	}
	if _, err := cs.RenameChat(bot.ID, extra.ID, "   "); !errors.Is(err, ErrInvalidChatName) {
		t.Fatalf("blank title should be rejected: %v", err)
	}
	if _, err := cs.RenameChat(bot.ID, extra.ID, strings.Repeat("长", 81)); !errors.Is(err, ErrInvalidChatName) {
		t.Fatalf("overlong title should be rejected: %v", err)
	}

	// 主对话不允许归档或删除。
	if _, err := cs.SetChatArchived(bot.ID, bot.DefaultChatID, true); !errors.Is(err, ErrMainChatLocked) {
		t.Fatalf("main chat archive should be locked: %v", err)
	}
	if err := cs.DeleteChat(bot.ID, bot.DefaultChatID); !errors.Is(err, ErrMainChatLocked) {
		t.Fatalf("main chat delete should be locked: %v", err)
	}

	// 归档、恢复与持久化。
	archived, err := cs.SetChatArchived(bot.ID, extra.ID, true)
	if err != nil || !archived.Archived {
		t.Fatalf("archive failed: %+v err=%v", archived, err)
	}
	chats, _ = st.ListChats(bot.ID)
	for _, c := range chats {
		if c.ID == extra.ID && !c.Archived {
			t.Fatal("archive state not persisted")
		}
	}
	restored, err := cs.SetChatArchived(bot.ID, extra.ID, false)
	if err != nil || restored.Archived {
		t.Fatalf("unarchive failed: %+v err=%v", restored, err)
	}

	// 删除普通对话会清理线程与会话，主对话保持可用。
	if _, err := cs.Send(bot.ID, extra.ID, "会被一起删除的消息"); err != nil {
		t.Fatalf("send to extra chat: %v", err)
	}
	waitChatIdle(t, cs, extra.ID)
	if err := cs.DeleteChat(bot.ID, extra.ID); err != nil {
		t.Fatalf("delete chat: %v", err)
	}
	if _, err := cs.History(bot.ID, extra.ID, 0); !errors.Is(err, ErrChatNotFound) {
		t.Fatalf("deleted chat history should be not found: %v", err)
	}
	if _, err := cs.History(bot.ID, bot.DefaultChatID, 0); err != nil {
		t.Fatalf("main chat should still be readable: %v", err)
	}
	var remaining, sessionRows int
	_ = st.db.WithSQL(func(conn *sql.DB) error {
		if err := conn.QueryRow(`SELECT COUNT(*) FROM thread_entries WHERE session_id=?`, extra.SessionID).Scan(&remaining); err != nil {
			return err
		}
		return conn.QueryRow(`SELECT COUNT(*) FROM sessions WHERE id=?`, extra.SessionID).Scan(&sessionRows)
	})
	if remaining != 0 || sessionRows != 0 {
		t.Fatalf("deleted chat left records behind: entries=%d sessions=%d", remaining, sessionRows)
	}
}

func TestBotChatDeleteCleansImages(t *testing.T) {
	runner := &stubCapRunner{reply: "看图完成", models: []task.Model{{ID: "vision-model", Name: "Vision", SupportsImage: true}}}
	st, cs := openCapTestEnv(t, runner)
	bot, err := st.Create(CreateInput{Handle: "imgdel", Name: "图片管家", Model: "vision-model"})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}
	extra, err := st.CreateChat(bot.ID, "带图片的对话")
	if err != nil {
		t.Fatalf("create chat: %v", err)
	}
	encoded := base64.StdEncoding.EncodeToString(testPNG(t))
	res, err := cs.Send(bot.ID, extra.ID, "", task.ImageInput{MediaType: "image/png", DataBase64: encoded})
	if err != nil {
		t.Fatalf("send image: %v", err)
	}
	metas := payloadImageMetas(res.UserEntry.Payload["images"])
	if len(metas) != 1 {
		t.Fatalf("expected 1 image meta, got %+v", metas)
	}
	waitChatIdle(t, cs, extra.ID)
	if err := cs.DeleteChat(bot.ID, extra.ID); err != nil {
		t.Fatalf("delete chat: %v", err)
	}
	// 图片二进制与元数据应随对话删除被清理。
	if raw, _ := st.db.Read("bot_image", metas[0].ID); len(raw) != 0 {
		t.Fatalf("image blob should be removed, got %d bytes", len(raw))
	}
	if raw, _ := st.db.Read("bot_image_meta", metas[0].ID); len(raw) != 0 {
		t.Fatalf("image meta should be removed, got %d bytes", len(raw))
	}
}

func TestBotChatDeleteCancelsRunning(t *testing.T) {
	runner := &stubCapRunner{reply: "慢回复", delay: 2 * time.Second}
	st, cs := openCapTestEnv(t, runner)
	bot, err := st.Create(CreateInput{Handle: "cancel-del", Name: "取消管家", Model: "test-model"})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}
	extra, err := st.CreateChat(bot.ID, "运行中的对话")
	if err != nil {
		t.Fatalf("create chat: %v", err)
	}
	if _, err := cs.Send(bot.ID, extra.ID, "开始"); err != nil {
		t.Fatalf("send: %v", err)
	}
	if err := cs.DeleteChat(bot.ID, extra.ID); err != nil {
		t.Fatalf("delete running chat: %v", err)
	}
	waitChatIdle(t, cs, extra.ID)
}

func TestBotWorkspaceFilesListAndRead(t *testing.T) {
	st, cs := openCapTestEnv(t, &stubCapRunner{reply: "ok"})
	bot, err := st.Create(CreateInput{Handle: "file-bot", Name: "文件管家", Model: "test-model"})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}
	// 尚未产生任何文件时列表为空。
	empty, err := cs.ListWorkspaceFiles(bot.ID, "")
	if err != nil || len(empty) != 0 {
		t.Fatalf("empty workspace list: %+v err=%v", empty, err)
	}
	// 写入私有工作区结构：<profile>/bot-workspaces/<botId>/<chatId>/notes/hello.md
	chatDir := filepath.Join(st.db.ProfileDir(), "bot-workspaces", bot.ID, "chat1")
	if err := os.MkdirAll(filepath.Join(chatDir, "notes"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(chatDir, "notes", "hello.md"), []byte("# 你好\n内容"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(chatDir, "report.txt"), []byte("report"), 0600); err != nil {
		t.Fatal(err)
	}
	// 受保护文件与符号链接不应出现在列表中。
	_ = os.WriteFile(filepath.Join(chatDir, ".env"), []byte("SECRET=1"), 0600)
	_ = os.Symlink("/etc/hosts", filepath.Join(chatDir, "link.txt"))

	rootEntries, err := cs.ListWorkspaceFiles(bot.ID, "")
	if err != nil || len(rootEntries) != 1 || rootEntries[0].Name != "chat1" || rootEntries[0].Kind != "directory" {
		t.Fatalf("unexpected root entries: %+v err=%v", rootEntries, err)
	}
	entries, err := cs.ListWorkspaceFiles(bot.ID, "chat1")
	if err != nil {
		t.Fatalf("list chat dir: %v", err)
	}
	names := map[string]string{}
	for _, e := range entries {
		names[e.Name] = e.Kind
	}
	if names["notes"] != "directory" || names["report.txt"] != "file" {
		t.Fatalf("unexpected entries: %+v", entries)
	}
	if _, ok := names[".env"]; ok {
		t.Fatal("protected file .env should be hidden")
	}
	if _, ok := names["link.txt"]; ok {
		t.Fatal("symlink should be hidden")
	}
	content, err := cs.ReadWorkspaceFile(bot.ID, "chat1/notes/hello.md")
	if err != nil || !strings.Contains(content, "你好") {
		t.Fatalf("read file failed: %q err=%v", content, err)
	}
	for _, bad := range []string{"../other", "chat1/.env", "chat1/link.txt", "/etc/hosts", "chat1/../chat1/report.txt"} {
		if _, err := cs.ReadWorkspaceFile(bot.ID, bad); err == nil {
			t.Fatalf("path %q should be rejected", bad)
		}
	}
	if _, err := cs.ReadWorkspaceFile(bot.ID, "chat1/missing.txt"); !errors.Is(err, ErrBotFileNotFound) {
		t.Fatalf("missing file should return ErrBotFileNotFound: %v", err)
	}
	// 其他 Bot 不可读取本 Bot 的工作区：无文件可见。
	other, _ := st.Create(CreateInput{Handle: "other-bot", Name: "另一个", Model: "test-model"})
	if list, err := cs.ListWorkspaceFiles(other.ID, "chat1"); err != nil || len(list) != 0 {
		t.Fatalf("other bot workspace should be empty: %+v err=%v", list, err)
	}
	if _, err := cs.ReadWorkspaceFile(other.ID, "chat1/notes/hello.md"); !errors.Is(err, ErrBotFileNotFound) {
		t.Fatalf("other bot should not read this bot's file: %v", err)
	}
}
