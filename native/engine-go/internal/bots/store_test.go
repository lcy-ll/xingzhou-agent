package bots

import (
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"testing"

	"xingzhou-agent/native/engine-go/internal/storage"
)

func TestBotCRUDAndValidation(t *testing.T) {
	db, err := storage.Open(filepath.Join(t.TempDir(), "profile"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	store := NewStore(db)

	// 非法 handle 应被拒绝
	if _, err := store.Create(CreateInput{Handle: "Bad Handle!", Name: "测试"}); !errors.Is(err, ErrInvalidHandle) {
		t.Fatalf("预期 ErrInvalidHandle，实际: %v", err)
	}

	// 正常创建应自动生成首行简介与默认主对话
	created, err := store.Create(CreateInput{
		Handle:  "dev-steward",
		Name:    "研发管家",
		AgentID: "openai/gpt-5",
		Model:   "gpt-5",
		RoleMD:  "# 负责需求拆解与推进\n\n保持代码简洁。",
		Grants:  []Grant{{Kind: "project", Target: "/tmp/demo", Level: "write"}},
	})
	if err != nil {
		t.Fatalf("Create 失败: %v", err)
	}
	if created.Description != "负责需求拆解与推进" {
		t.Fatalf("简介提取不符: %q", created.Description)
	}
	if created.DefaultChatID == "" || created.MainSessionID == "" {
		t.Fatal("应自动创建默认 BotChat 与主 Session")
	}

	// 重复 handle 应返回冲突错误
	if _, err := store.Create(CreateInput{Handle: "dev-steward", Name: "另一个"}); !errors.Is(err, ErrHandleConflict) {
		t.Fatalf("预期 ErrHandleConflict，实际: %v", err)
	}

	// 局部更新与头像幂等重试
	updated, err := store.SetAvatar(created.ID, Avatar{Kind: "monogram", Color: "#f2581b", Text: "研"})
	if err != nil || updated.Avatar.Kind != "monogram" {
		t.Fatalf("SetAvatar 失败: %v", err)
	}

	// 新增 BotChat 与 BotMemory
	chat, err := store.CreateChat(created.ID, "排查构建问题")
	if err != nil || chat.Title != "排查构建问题" {
		t.Fatalf("CreateChat 失败: %v", err)
	}
	chats, err := store.ListChats(created.ID)
	if err != nil || len(chats) != 2 {
		t.Fatalf("预期 2 条 BotChat，实际 %d (%v)", len(chats), err)
	}
	mem, err := store.AddMemory(created.ID, "global", nil, "preference", "回复尽量简洁", "user")
	if err != nil {
		t.Fatalf("AddMemory 失败: %v", err)
	}
	mems, err := store.ListMemory(created.ID)
	if err != nil || len(mems) != 1 || mems[0].ID != mem.ID {
		t.Fatalf("ListMemory 异常: %v %+v", err, mems)
	}

	// 删除 Bot
	if err := store.Delete(created.ID); err != nil {
		t.Fatalf("Delete 失败: %v", err)
	}
	if _, err := store.Get(created.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("删除后应返回 ErrNotFound，实际: %v", err)
	}
}

// 删除 Bot：工作会话保留为普通项目会话并解绑，主对话会话归档，对话/工作账本/记忆全部清理。
func TestBotDeleteCleansRelationsAndKeepsWorkSession(t *testing.T) {
	db, err := storage.Open(filepath.Join(t.TempDir(), "profile"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	store := NewStore(db)
	created, err := store.Create(CreateInput{Handle: "reviewer", Name: "审查官"})
	if err != nil {
		t.Fatalf("Create 失败: %v", err)
	}
	now := nowISO()
	if err := db.WithSQL(func(conn *sql.DB) error {
		if _, err := conn.Exec(`INSERT INTO sessions (id, kind, origin, title, bot_id, bot_chat_id, created_at, updated_at)
			VALUES ('s-work', 'bot_work', 'bot_work', '补测试', ?, ?, ?, ?)`, created.ID, created.DefaultChatID, now, now); err != nil {
			return err
		}
		_, err := conn.Exec(`INSERT INTO bot_work (id, bot_id, chat_id, title, session_id, created_at, updated_at)
			VALUES ('w1', ?, ?, '补测试', 's-work', ?, ?)`, created.ID, created.DefaultChatID, now, now)
		return err
	}); err != nil {
		t.Fatalf("准备关联数据失败: %v", err)
	}
	if _, err := store.AddMemory(created.ID, "global", nil, "fact", "记住这个", "user"); err != nil {
		t.Fatalf("AddMemory 失败: %v", err)
	}

	if err := store.Delete(created.ID); err != nil {
		t.Fatalf("Delete 失败: %v", err)
	}

	var kind string
	var botID, archivedAt *string
	if err := db.WithSQL(func(conn *sql.DB) error {
		if err := conn.QueryRow(`SELECT kind, bot_id FROM sessions WHERE id='s-work'`).Scan(&kind, &botID); err != nil {
			return err
		}
		if err := conn.QueryRow(`SELECT archived_at FROM sessions WHERE id=?`, created.MainSessionID).Scan(&archivedAt); err != nil {
			return err
		}
		var chats, works, mems int
		if err := conn.QueryRow(`SELECT COUNT(*) FROM bot_chats WHERE bot_id=?`, created.ID).Scan(&chats); err != nil {
			return err
		}
		if err := conn.QueryRow(`SELECT COUNT(*) FROM bot_work WHERE bot_id=?`, created.ID).Scan(&works); err != nil {
			return err
		}
		if err := conn.QueryRow(`SELECT COUNT(*) FROM bot_memory WHERE bot_id=?`, created.ID).Scan(&mems); err != nil {
			return err
		}
		if chats != 0 || works != 0 || mems != 0 {
			return fmt.Errorf("残留 bot_chats=%d bot_work=%d bot_memory=%d", chats, works, mems)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if kind != "direct" || botID != nil {
		t.Fatalf("工作会话应保留为 direct 并解绑 Bot，实际 kind=%s botID=%v", kind, botID)
	}
	if archivedAt == nil || *archivedAt == "" {
		t.Fatal("主对话会话应被归档")
	}
}
