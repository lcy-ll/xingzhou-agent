// Git 仓库与隔离工作树操作：提供状态/分支/暂存/提交/合并视图及多 Bot 协作 worktree 全生命周期管理。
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

// GitInput 描述一次 Git 工作区面板操作的目标项目、动作名与分支/路径/提交信息参数。
type GitInput struct {
	ProjectID, Action, Branch, Path, Message string
}

// GitView 返回操作完成后的仓库当前分支、分支列表、变更状态与截断后的差异文本。
// NotRepository 为 true 表示项目尚未初始化 Git 仓库，此时其余字段为空，供界面展示引导态。
type GitView struct {
	Suggestion    string      `json:"suggestion,omitempty"`
	Branch        string      `json:"branch"`
	Branches      []string    `json:"branches"`
	Changes       []gitChange `json:"changes"`
	Diff          string      `json:"diff"`
	Path          string      `json:"path,omitempty"`
	NotRepository bool        `json:"notRepository,omitempty"`
}
type gitChange struct {
	Status string `json:"status"`
	Path   string `json:"path"`
}

// Repository 执行受限的 Git 面板子命令（暂存、提交、切分支、快进合并、新建 worktree 等）并汇总仓库视图。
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
		if !isNotGitRepositoryError(err) {
			return view, err
		}
		// 项目尚未纳入 Git：状态查询返回引导态，不把底层 fatal 当作错误抛给界面。
		switch input.Action {
		case "status":
			return GitView{NotRepository: true, Branches: []string{}, Changes: []gitChange{}}, nil
		case "init":
			if _, initErr := run("init", "-b", "main"); initErr != nil {
				// 旧版 git 不支持 -b 时回退到默认初始化并把尚未提交的分支指向 main。
				if _, fallbackErr := run("init"); fallbackErr != nil {
					return view, fallbackErr
				}
				if _, refErr := run("symbolic-ref", "HEAD", "refs/heads/main"); refErr != nil {
					return view, refErr
				}
			}
			err = nil
		default:
			return view, errors.New("当前项目还没有初始化 Git 仓库")
		}
	} else {
		dir = strings.TrimSuffix(root, "\n")
		if input.Action == "init" {
			return view, errors.New("该项目已经在 Git 仓库中")
		}
	}
	switch input.Action {
	case "status", "suggest", "init":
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

// isNotGitRepositoryError 判断 git 报错是否仅因为当前目录不在任何 Git 仓库中。
func isNotGitRepositoryError(err error) bool {
	return err != nil && strings.Contains(strings.ToLower(err.Error()), "not a git repository")
}

// CreateTeamWorktree 为多 Bot 协作创建隔离 Git worktree，避免直接污染主工作区。
func CreateTeamWorktree(ctx context.Context, dir, profile, branch string) (string, error) {
	view, err := Repository(ctx, dir, profile, GitInput{Action: "worktree", Branch: branch})
	if err != nil {
		return "", err
	}
	return view.Path, nil
}

// MergeTeamWorktree 将协作 worktree 中的改动（含未暂存修改）自动提交到隔离分支并合并回主仓库，随后清理 worktree。
func MergeTeamWorktree(ctx context.Context, repoDir, worktreePath, branch string) error {
	runIn := func(cwd string, args ...string) (string, error) {
		cmd := LocalTool(ctx, "git", append([]string{"--literal-pathspecs", "-c", "core.quotePath=false"}, args...)...)
		cmd.Dir = cwd
		out, err := cmd.CombinedOutput()
		if err != nil {
			msg := strings.TrimSpace(string(out))
			if msg == "" {
				msg = err.Error()
			}
			return "", errors.New(msg)
		}
		return string(out), nil
	}
	root, err := runIn(repoDir, "rev-parse", "--show-toplevel")
	if err != nil {
		return err
	}
	root = strings.TrimSpace(root)

	// 若 worktree 内有未提交的改动，先自动提交到协作分支，保证 Bot 用 edit_file/write_file 产出的改动可被完整合并。
	if _, statErr := os.Stat(worktreePath); statErr == nil {
		status, err := runIn(worktreePath, "status", "--porcelain")
		if err != nil {
			return err
		}
		if strings.TrimSpace(status) != "" {
			if _, err := runIn(worktreePath, "add", "-A"); err != nil {
				return err
			}
			if _, err := runIn(worktreePath,
				"-c", "user.name=Xingzhou Bot",
				"-c", "user.email=bot@xingzhou.local",
				"commit", "-m", "chore(team): 合并多 Bot 协作改动",
			); err != nil {
				return err
			}
		}
	}

	// 检查协作分支相对主仓库当前 HEAD 是否有新提交。
	ahead, err := runIn(root, "rev-list", "--count", "HEAD..refs/heads/"+branch)
	if err != nil {
		return err
	}
	if strings.TrimSpace(ahead) != "0" {
		if _, err := runIn(root, "merge", "--ff-only", "--", "refs/heads/"+branch); err != nil {
			// 快进失败时尝试普通合并；如遇冲突则中止合并并返回明确报错。
			if _, mergeErr := runIn(root,
				"-c", "user.name=Xingzhou Bot",
				"-c", "user.email=bot@xingzhou.local",
				"merge", "--no-edit", "--", "refs/heads/"+branch,
			); mergeErr != nil {
				_, _ = runIn(root, "merge", "--abort")
				return fmt.Errorf("主分支与协作分支存在冲突，请手动处理分支 %s：%w", branch, mergeErr)
			}
		}
	}

	return DiscardTeamWorktree(ctx, root, worktreePath, branch)
}

// DiscardTeamWorktree 安全移除协作隔离 worktree 并清理临时分支。
func DiscardTeamWorktree(ctx context.Context, repoDir, worktreePath, branch string) error {
	run := func(args ...string) error {
		cmd := LocalTool(ctx, "git", append([]string{"--literal-pathspecs", "-c", "core.quotePath=false"}, args...)...)
		cmd.Dir = repoDir
		out, err := cmd.CombinedOutput()
		if err != nil {
			msg := strings.TrimSpace(string(out))
			if msg == "" {
				msg = err.Error()
			}
			return errors.New(msg)
		}
		return nil
	}
	if worktreePath != "" {
		if err := run("worktree", "remove", "--force", worktreePath); err != nil {
			if _, statErr := os.Stat(worktreePath); statErr == nil {
				_ = os.RemoveAll(worktreePath)
				_ = run("worktree", "prune")
			}
		}
	}
	if branch != "" {
		_ = run("branch", "-D", "--", branch)
	}
	return nil
}
