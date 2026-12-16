package workspace

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

type GitInput struct {
	ProjectID, Action, Branch, Path, Message string
}
type GitView struct {
	Suggestion string      `json:"suggestion,omitempty"`
	Branch     string      `json:"branch"`
	Branches   []string    `json:"branches"`
	Changes    []gitChange `json:"changes"`
	Diff       string      `json:"diff"`
	Path       string      `json:"path,omitempty"`
}
type gitChange struct {
	Status string `json:"status"`
	Path   string `json:"path"`
}

// 面板操作只使用明确的 Git 子命令，文件名一律按字面量处理。
func Repository(ctx context.Context, dir, profile string, input GitInput) (GitView, error) {
	var view GitView
	run := func(args ...string) (string, error) {
		cmd := LocalTool(ctx, "git", append([]string{"--literal-pathspecs", "-c", "core.quotePath=false"}, args...)...)
		cmd.Dir = dir
		out, err := cmd.CombinedOutput()
		if err != nil {
			return "", errors.New(strings.TrimSpace(string(out)) + " " + err.Error())
		}
		return string(out), nil
	}
	root, err := run("rev-parse", "--show-toplevel")
	if err != nil {
		return view, err
	}
	dir = strings.TrimSuffix(root, "\n")
	switch input.Action {
	case "status", "suggest":
	case "stage":
		_, err = run("add", "--", input.Path)
	case "unstage":
		_, err = run("reset", "--", input.Path)
	case "commit":
		_, err = run("commit", "-m", input.Message)
	case "switch", "merge", "worktree":
		if _, err = run("check-ref-format", "--branch", input.Branch); err != nil {
			return view, err
		}
		switch input.Action {
		case "switch":
			_, err = run("switch", "--", input.Branch)
		case "merge":
			_, err = run("merge", "--ff-only", "--", "refs/heads/"+input.Branch)
		case "worktree":
			base := filepath.Join(profile, "worktrees")
			if err := os.MkdirAll(base, 0700); err != nil {
				return view, err
			}
			view.Path, err = os.MkdirTemp(base, "tree-")
			if err != nil {
				return view, err
			}
			_, err = run("worktree", "add", "-b", input.Branch, view.Path, "HEAD")
			if err != nil {
				_ = os.Remove(view.Path)
			}
			return view, err
		}
	default:
		return view, errors.New("未知 Git 操作")
	}
	if err != nil {
		return view, err
	}
	branch, err := run("branch", "--show-current")
	if err != nil {
		return view, err
	}
	view.Branch = strings.TrimSpace(branch)
	branches, err := run("for-each-ref", "--format=%(refname:short)", "refs/heads")
	if err != nil {
		return view, err
	}
	view.Branches = strings.Fields(branches)
	status, err := run("status", "--porcelain=v1", "--no-renames", "-z", "-uall")
	if err != nil {
		return view, err
	}
	view.Changes = []gitChange{}
	for _, entry := range strings.Split(status, "\x00") {
		if len(entry) > 3 {
			view.Changes = append(view.Changes, gitChange{entry[:2], entry[3:]})
		}
	}
	for i, label := range []string{"已暂存", "工作区"} {
		args := []string{"diff", "--no-ext-diff", "--no-color", "--no-textconv"}
		if i == 0 {
			args = append(args, "--cached")
		}
		diff, err := run(args...)
		if err != nil {
			return view, err
		}
		if len(diff) > 160000 {
			diff = strings.ToValidUTF8(diff[:160000], string(utf8.RuneError)) + "\n… 差异已截断\n"
		}
		if input.Action == "suggest" && i == 1 {
			break
		}
		if diff != "" {
			view.Diff += fmt.Sprintf("── %s ──\n%s", label, diff)
		}
	}
	return view, nil
}
