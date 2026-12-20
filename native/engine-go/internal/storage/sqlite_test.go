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
	if version != 3 || tables != 2 {
		t.Fatalf("期望迁移到 user_version=3 且补齐 2 张表，实际 version=%d tables=%d", version, tables)
	}
}
