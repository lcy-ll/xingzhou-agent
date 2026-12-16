package workspace

import (
	"os"
	"path/filepath"
	"testing"
)

func TestRepositoryActions(t *testing.T) {
	dir, profile := t.TempDir(), t.TempDir()
	git := func(args ...string) {
		t.Helper()
		cmd := LocalTool(t.Context(), "git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s %v", out, err)
		}
	}
	git("init", "-b", "primary")
	git("config", "user.email", "fixture@example.invalid")
	git("config", "user.name", "test")
	git("config", "commit.gpgSign", "false")
	git("config", "core.hooksPath", "/dev/null")
	perform := func(action, branch string) GitView {
		t.Helper()
		view, err := Repository(t.Context(), dir, profile, GitInput{Action: action, Branch: branch, Path: "测试 1.txt", Message: "test"})
		if err != nil {
			t.Fatal(err)
		}
		return view
	}
	write := func(body string) {
		if err := os.WriteFile(filepath.Join(dir, "测试 1.txt"), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("first")
	if v := perform("stage", ""); len(v.Changes) != 1 || v.Changes[0].Status != "A " || v.Diff == "" {
		t.Fatalf("暂存 %+v", v)
	}
	perform("unstage", "")
	perform("stage", "")
	perform("commit", "")
	git("branch", "dev")
	perform("switch", "dev")
	perform("switch", "primary")
	tree := perform("worktree", "demo").Path
	dir, tree = tree, dir
	write("new")
	perform("stage", "")
	perform("commit", "")
	dir = tree
	perform("merge", "demo")
	data, err := os.ReadFile(filepath.Join(dir, "测试 1.txt"))
	if err != nil || string(data) != "new" {
		t.Fatalf("合并后 %s %v", data, err)
	}
}
