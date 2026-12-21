package storage

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestSaveAsyncCoalescingAndReadConsistency(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "profile")
	db, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}

	// 模拟高频流式增量更新同一个 message key，验证合并写入且最终读到最新值
	for i := 1; i <= 200; i++ {
		if err := db.SaveAsync(
			Entry{Kind: "message", Key: "msg_1", Value: []byte(fmt.Sprintf("v%d", i))},
			Entry{Kind: "event", Key: fmt.Sprintf("task_1/%03d", i%128), Value: []byte(fmt.Sprintf("ev%d", i))},
		); err != nil {
			t.Fatalf("SaveAsync 失败: %v", err)
		}
	}

	got, err := db.Read("message", "msg_1")
	if err != nil {
		t.Fatalf("Read 失败: %v", err)
	}
	if string(got) != "v200" {
		t.Fatalf("预期读到最新合并值 v200，实际 %q", string(got))
	}

	// 验证异步写后紧跟同步删保持严格 FIFO 顺序
	if err := db.SaveAsync(Entry{Kind: "temp", Key: "k1", Value: []byte("alive")}); err != nil {
		t.Fatal(err)
	}
	if err := db.Delete(Key{Kind: "temp", Key: "k1"}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Read("temp", "k1"); err == nil {
		t.Fatal("先异步写后同步删应确保记录已删除")
	}

	// 验证 Close 前会刷完所有异步写入并支持重启恢复
	if err := db.SaveAsync(Entry{Kind: "message", Key: "msg_final", Value: []byte("persisted")}); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	reopened, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	finalVal, err := reopened.Read("message", "msg_final")
	if err != nil || string(finalVal) != "persisted" {
		t.Fatalf("重启后应读到 Close 前刷盘的数据，实际 %q %v", string(finalVal), err)
	}
}

func TestCloseConcurrentWithWrites(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "profile"))
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for j := 0; j < 30; j++ {
				_ = db.Save(Entry{Kind: "k", Key: fmt.Sprintf("%d-%d", i, j), Value: []byte("v")})
				_ = db.SaveAsync(Entry{Kind: "k", Key: "async", Value: []byte("v")})
				_, _ = db.Read("k", "async")
			}
		}(i)
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		_ = db.Close()
	}()
	wg.Wait()
	if err := db.Save(Entry{Kind: "k", Key: "after", Value: []byte("v")}); err == nil {
		t.Fatal("关闭后 Save 应返回错误而不是向已关闭队列发送")
	}
	if _, err := db.Read("k", "after"); err == nil {
		t.Fatal("关闭后 Read 应返回错误")
	}
}

func TestMigrateVersion2To3CreatesPhase4Tables(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "profile")
	db, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	// 模拟升级前的库：user_version=2 且缺少第四阶段新增的 ssh_leases / ssh_server_checks 表
	if err := db.WithSQL(func(conn *sql.DB) error {
		if _, err := conn.Exec(`DROP TABLE ssh_leases`); err != nil {
			return err
		}
		if _, err := conn.Exec(`DROP TABLE ssh_server_checks`); err != nil {
			return err
		}
		_, err := conn.Exec(`PRAGMA user_version = 2`)
		return err
	}); err != nil {
		t.Fatalf("构造旧库失败: %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("资料目录缺失: %v", err)
	}

	reopened, err := Open(dir)
	if err != nil {
		t.Fatalf("重新打开旧库失败: %v", err)
	}
	defer reopened.Close()
	var version, tables int
	if err := reopened.WithSQL(func(conn *sql.DB) error {
		if err := conn.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
			return err
		}
		return conn.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('ssh_leases','ssh_server_checks')`).Scan(&tables)
	}); err != nil {
		t.Fatalf("检查迁移结果失败: %v", err)
	}
	if version != 5 || tables != 2 {
		t.Fatalf("期望迁移到 user_version=5 且补齐 2 张表，实际 version=%d tables=%d", version, tables)
	}
}

func TestMigrateVersion3To4AddsExternalSessionColumnsAndBotAgentIDs(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "profile")
	db, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.WithSQL(func(conn *sql.DB) error {
		if _, err := conn.Exec(`DROP TABLE sessions`); err != nil {
			return err
		}
		if _, err := conn.Exec(`CREATE TABLE sessions (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL DEFAULT 'direct',
			origin TEXT NOT NULL DEFAULT 'user',
			project_path TEXT,
			worktree_json TEXT,
			agent_id TEXT NOT NULL DEFAULT '',
			model TEXT NOT NULL DEFAULT '',
			effort TEXT NOT NULL DEFAULT '',
			mode TEXT NOT NULL DEFAULT 'chat',
			title TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL DEFAULT 'idle',
			bot_id TEXT,
			bot_chat_id TEXT,
			request_id TEXT,
			group_id TEXT,
			task_id TEXT,
			step_id TEXT,
			parent_id TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			archived_at TEXT
		)`); err != nil {
			return err
		}
		if _, err := conn.Exec(`INSERT INTO sessions (id, kind, origin, agent_id, model, effort, mode, title, status, created_at, updated_at)
			VALUES ('sess_old', 'bot_main', 'bot_main', 'model:local:x', 'local:x', '', 'chat', '旧会话', 'idle', '2026-01-01', '2026-01-01')`); err != nil {
			return err
		}
		if _, err := conn.Exec(`INSERT INTO bots (id, handle, name, agent_id, model, created_at, updated_at) VALUES
			('b_native', 'b-native', '旧内置', 'model:local:x', 'local:x', '2026-01-01', '2026-01-01'),
			('b_gemini', 'b-gemini', '旧双子', 'model:gemini-app', 'gemini-app', '2026-01-01', '2026-01-01'),
			('b_cli', 'b-cli', '旧CLI', 'cli:codex1', 'cli:codex1:real-a', '2026-01-01', '2026-01-01')`); err != nil {
			return err
		}
		_, err := conn.Exec(`PRAGMA user_version = 3`)
		return err
	}); err != nil {
		t.Fatalf("构造 v3 旧库失败: %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	reopened, err := Open(dir)
	if err != nil {
		t.Fatalf("重新打开 v3 库失败: %v", err)
	}
	defer reopened.Close()
	if err := reopened.WithSQL(func(conn *sql.DB) error {
		var version int
		if err := conn.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
			return err
		}
		if version != 5 {
			t.Fatalf("user_version = %d, 期望 5", version)
		}
		rows, err := conn.Query(`PRAGMA table_info(sessions)`)
		if err != nil {
			return err
		}
		defer rows.Close()
		cols := map[string]bool{}
		for rows.Next() {
			var cid, notNull, pk int
			var name, typ string
			var dflt sql.NullString
			if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
				return err
			}
			cols[name] = true
		}
		if !cols["external_session_id"] || !cols["external_agent_id"] {
			t.Fatalf("迁移后缺少外部会话列: %+v", cols)
		}
		var extID, extAgent, oldTitle string
		if err := conn.QueryRow(`SELECT external_session_id, external_agent_id, title FROM sessions WHERE id='sess_old'`).
			Scan(&extID, &extAgent, &oldTitle); err != nil {
			return err
		}
		if extID != "" || extAgent != "" || oldTitle != "旧会话" {
			t.Fatalf("旧会话记录不应丢失或被改写: %q %q %q", extID, extAgent, oldTitle)
		}
		agentsByID := map[string]string{}
		botRows, err := conn.Query(`SELECT id, agent_id FROM bots`)
		if err != nil {
			return err
		}
		defer botRows.Close()
		for botRows.Next() {
			var id, agentID string
			if err := botRows.Scan(&id, &agentID); err != nil {
				return err
			}
			agentsByID[id] = agentID
		}
		if agentsByID["b_native"] != "native" || agentsByID["b_gemini"] != "gemini-app" || agentsByID["b_cli"] != "cli:codex1" {
			t.Fatalf("旧 Bot Agent 标识迁移不符: %+v", agentsByID)
		}
		_, err = conn.Exec(`INSERT INTO sessions (id, kind, origin, agent_id, model, effort, mode, title, status, external_session_id, external_agent_id, created_at, updated_at)
			VALUES ('sess_new', 'bot_main', 'bot_main', 'cli:codex1', 'cli:codex1:real-a', '', 'chat', '新会话', 'idle', 'thr_1', 'cli:codex1', '2026-01-02', '2026-01-02')`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
}


func TestMigrateVersion4To5AddsBotChatModelColumnPreservingRows(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "profile")
	db, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.WithSQL(func(conn *sql.DB) error {
		if _, err := conn.Exec(`DROP TABLE bot_chats`); err != nil {
			return err
		}
		if _, err := conn.Exec(`CREATE TABLE bot_chats (
			id TEXT PRIMARY KEY,
			bot_id TEXT NOT NULL,
			kind TEXT NOT NULL DEFAULT 'main',
			session_id TEXT NOT NULL DEFAULT '',
			title TEXT NOT NULL DEFAULT '',
			archived INTEGER NOT NULL DEFAULT 0,
			level TEXT NOT NULL DEFAULT 'read',
			start_json TEXT,
			channel_json TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)`); err != nil {
			return err
		}
		if _, err := conn.Exec(`INSERT INTO bot_chats (id, bot_id, kind, session_id, title, archived, level, created_at, updated_at)
			VALUES ('bchat_old', 'bot_x', 'user', 'sess_x', '旧对话', 0, 'read', '2026-01-01', '2026-01-01')`); err != nil {
			return err
		}
		_, err := conn.Exec(`PRAGMA user_version = 4`)
		return err
	}); err != nil {
		t.Fatalf("构造 v4 旧库失败: %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(dir)
	if err != nil {
		t.Fatalf("重新打开 v4 库失败: %v", err)
	}
	defer reopened.Close()
	if err := reopened.WithSQL(func(conn *sql.DB) error {
		var version int
		if err := conn.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
			return err
		}
		if version != 5 {
			t.Fatalf("user_version = %d, 期望 5", version)
		}
		var model, title string
		if err := conn.QueryRow(`SELECT model, title FROM bot_chats WHERE id='bchat_old'`).Scan(&model, &title); err != nil {
			return err
		}
		if model != "" || title != "旧对话" {
			t.Fatalf("旧对话记录不应丢失: model=%q title=%q", model, title)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
