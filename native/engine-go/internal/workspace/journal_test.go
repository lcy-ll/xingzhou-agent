package workspace

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"xingzhou-agent/native/engine-go/internal/storage"
)

func TestRestoreSequenceAndProtectedPaths(t *testing.T) {
	dir := t.TempDir()
	db, err := storage.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	project := filepath.Join(dir, "project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	root, key, err := Resolve(project)
	if err != nil {
		t.Fatal(err)
	}
	original := filepath.Join(project, "notes.txt")
	if err := os.WriteFile(original, []byte("原件"), 0640); err != nil {
		t.Fatal(err)
	}
	manager := New(db)
	write := func(id, path, text string) {
		t.Helper()
		if _, err := manager.Write(context.Background(), id, root, key, path, text); err != nil {
			t.Fatal(err)
		}
	}
	read := func(expected string) {
		t.Helper()
		actual, err := Read(root, key, "notes.txt")
		if err != nil || actual != expected {
			t.Fatalf("预期 %q，实际 %q，错误 %v", expected, actual, err)
		}
	}
	write("A", "notes.txt", "第一次修改")
	write("A", "notes.txt", "再次修改")
	write("B", "notes.txt", "后一个任务")
	if err := manager.Undo("A", root, key); err == nil {
		t.Fatal("旧任务不得覆盖后一个任务")
	}
	read("后一个任务")
	if err := manager.Undo("B", root, key); err != nil {
		t.Fatal(err)
	}
	read("再次修改")
	if err := manager.Undo("A", root, key); err != nil {
		t.Fatal(err)
	}
	read("原件")

	outside := filepath.Join(dir, "outside.txt")
	if err := os.WriteFile(outside, []byte("外部"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(project, "alias")); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"../outside.txt", ".git/config", ".env", "alias"} {
		if _, err := manager.Write(context.Background(), "C", root, key, path, "禁止"); err == nil {
			t.Fatalf("写入应失败: %s", path)
		}
	}
	data, err := os.ReadFile(outside)
	if err != nil || string(data) != "外部" {
		t.Fatalf("外部文件发生变化: %q %v", data, err)
	}
	write("C", "new.txt", "新增")
	if err := manager.Undo("C", root, key); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(project, "new.txt")); !os.IsNotExist(err) {
		t.Fatalf("新增文件未被撤销: %v", err)
	}
}

func TestDeleteJournalAndUndo(t *testing.T) {
	dir := t.TempDir()
	db, err := storage.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	project := filepath.Join(dir, "project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	root, key, err := Resolve(project)
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(project, "notes.txt")
	if err := os.WriteFile(target, []byte("第一行\n第二行\n"), 0640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(project, ".env"), []byte("SECRET=1"), 0600); err != nil {
		t.Fatal(err)
	}
	manager := New(db)
	change, err := manager.Delete(context.Background(), "D", root, key, "notes.txt")
	if err != nil {
		t.Fatalf("删除项目内文件失败: %v", err)
	}
	if change.Kind != "deleted" || change.Before != "第一行\n第二行\n" || change.After != "" {
		t.Fatalf("删除变更信息不完整: %+v", change)
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatalf("文件应已删除: %v", err)
	}
	if state, err := manager.UndoState("D"); err != nil || state != "available" {
		t.Fatalf("删除操作应进入可撤销日志: %q %v", state, err)
	}
	if err := manager.Undo("D", root, key); err != nil {
		t.Fatalf("撤销删除失败: %v", err)
	}
	restored, err := os.ReadFile(target)
	if err != nil || string(restored) != "第一行\n第二行\n" {
		t.Fatalf("撤销后应恢复原内容: %q %v", restored, err)
	}
	if _, err := manager.Delete(context.Background(), "E", root, key, ".env"); err == nil {
		t.Fatal("受保护路径不应允许删除")
	}
	if _, err := manager.Delete(context.Background(), "E", root, key, "missing.txt"); err == nil {
		t.Fatal("不存在的文件不应允许删除")
	}

	// 同任务先新建再删除同一文件后，执行整任务撤销不应因文件已不存在而报错。
	if _, err := manager.Write(context.Background(), "F", root, key, "ephemeral.txt", "temp\n"); err != nil {
		t.Fatalf("新建临时文件失败: %v", err)
	}
	if _, err := manager.Delete(context.Background(), "F", root, key, "ephemeral.txt"); err != nil {
		t.Fatalf("删除同任务新建文件失败: %v", err)
	}
	if err := manager.Undo("F", root, key); err != nil {
		t.Fatalf("撤销先建后删的任务失败: %v", err)
	}
}

func TestRevertRestoresJournalAndChain(t *testing.T) {
	dir := t.TempDir()
	db, err := storage.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	project := filepath.Join(dir, "project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	root, key, err := Resolve(project)
	if err != nil {
		t.Fatal(err)
	}
	notes := filepath.Join(project, "notes.txt")
	if err := os.WriteFile(notes, []byte("原件"), 0640); err != nil {
		t.Fatal(err)
	}
	manager := New(db)
	ctx := context.Background()

	// 1. 同任务已有更早修改时，回退本批次修改应保留更早改动与可撤销状态。
	if _, err := manager.Write(ctx, "T", root, key, "notes.txt", "第一次"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Write(ctx, "T", root, key, "notes.txt", "第二次"); err != nil {
		t.Fatal(err)
	}
	if err := manager.Revert(ctx, "T", root, key, "notes.txt", true, "第一次"); err != nil {
		t.Fatalf("回退批次修改失败: %v", err)
	}
	if data, _ := os.ReadFile(notes); string(data) != "第一次" {
		t.Fatalf("回退后应恢复到本批前内容，实际 %q", string(data))
	}
	if state, err := manager.UndoState("T"); err != nil || state != "available" {
		t.Fatalf("保留更早改动时应仍可撤销: %q %v", state, err)
	}
	if err := manager.Undo("T", root, key); err != nil {
		t.Fatalf("撤销更早改动失败: %v", err)
	}
	if data, _ := os.ReadFile(notes); string(data) != "原件" {
		t.Fatalf("撤销后应恢复原件，实际 %q", string(data))
	}

	// 2. 批次内无净改动的新建文件回退后不应残留可撤销条目。
	if _, err := manager.Write(ctx, "U", root, key, "new.txt", "临时"); err != nil {
		t.Fatal(err)
	}
	if err := manager.Revert(ctx, "U", root, key, "new.txt", false, ""); err != nil {
		t.Fatalf("回退新建文件失败: %v", err)
	}
	if _, err := os.Stat(filepath.Join(project, "new.txt")); !os.IsNotExist(err) {
		t.Fatalf("回退新建文件后应删除文件: %v", err)
	}
	if state, err := manager.UndoState("U"); err != nil || state != "unavailable" {
		t.Fatalf("无净改动回退后不应误报可撤销: %q %v", state, err)
	}

	// 3. 回退后应把属主与撤销链交还给前序任务。
	if _, err := manager.Write(ctx, "P", root, key, "notes.txt", "P改"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Write(ctx, "Q", root, key, "notes.txt", "Q改"); err != nil {
		t.Fatal(err)
	}
	if err := manager.Revert(ctx, "Q", root, key, "notes.txt", true, "P改"); err != nil {
		t.Fatalf("回退后序任务失败: %v", err)
	}
	if data, _ := os.ReadFile(notes); string(data) != "P改" {
		t.Fatalf("回退后应恢复前序任务内容，实际 %q", string(data))
	}
	if state, err := manager.UndoState("Q"); err != nil || state != "unavailable" {
		t.Fatalf("回退后序任务后不应误报可撤销: %q %v", state, err)
	}
	if err := manager.Undo("P", root, key); err != nil {
		t.Fatalf("前序任务撤销链应保持可用: %v", err)
	}
	if data, _ := os.ReadFile(notes); string(data) != "原件" {
		t.Fatalf("撤销前序任务后应恢复原件，实际 %q", string(data))
	}
}
