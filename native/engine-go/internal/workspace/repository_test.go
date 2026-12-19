package workspace

import (
	"os"
	"path/filepath"
	"strings"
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

func TestRepositoryNotGitRepository(t *testing.T) {
	dir, profile := t.TempDir(), t.TempDir()
	view, err := Repository(t.Context(), dir, profile, GitInput{Action: "status"})
	if err != nil {
		t.Fatalf("非 Git 项目查询状态不应报错: %v", err)
	}
	if !view.NotRepository || len(view.Changes) != 0 || len(view.Branches) != 0 || view.Branch != "" {
		t.Fatalf("应返回未初始化仓库引导态: %+v", view)
	}
	if _, err := Repository(t.Context(), dir, profile, GitInput{Action: "stage", Path: "a.txt"}); err == nil || !strings.Contains(err.Error(), "还没有初始化 Git 仓库") {
		t.Fatalf("非 Git 项目执行写操作应提示先初始化: %v", err)
	}
	if _, err := Repository(t.Context(), dir, profile, GitInput{Action: "init"}); err != nil {
		t.Fatalf("初始化仓库失败: %v", err)
	}
	view, err = Repository(t.Context(), dir, profile, GitInput{Action: "status"})
	if err != nil {
		t.Fatalf("初始化后查询状态失败: %v", err)
	}
	if view.NotRepository || view.Branch != "main" {
		t.Fatalf("初始化后应处于 main 分支: %+v", view)
	}
	if _, err := Repository(t.Context(), dir, profile, GitInput{Action: "init"}); err == nil {
		t.Fatal("重复初始化应返回明确提示")
	}
}
