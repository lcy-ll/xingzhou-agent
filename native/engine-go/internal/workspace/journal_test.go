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
