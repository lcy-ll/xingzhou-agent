// auto_review.go 实现「自动审查」权限模式下的确定性放行策略：仅自动放行项目内文件修改与安全命令，其余仍升级人工确认。
package live

import (
	"encoding/json"
	"strings"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

// autoReviewAllows 判断自动审查模式能否直接放行该工具调用；风险操作返回 false 走原审批流程。
func autoReviewAllows(input task.RunInput, call model.Function) bool {
	switch call.Name {
	case "write_file", "edit_file":
		var args struct {
			Path string `json:"path"`
		}
		if json.Unmarshal([]byte(call.Arguments), &args) != nil || input.Project == nil {
			return false
		}
		target, err := resolveLocalPath(input.Project, args.Path)
		if err != nil {
			return false
		}
		return isInsideDir(input.Project.Path, target) && !isSensitivePath(target)
	case "apply_patch":
		var args struct {
			Operations []struct {
				Action string `json:"action"`
				Path   string `json:"path"`
			} `json:"operations"`
		}
		if json.Unmarshal([]byte(call.Arguments), &args) != nil || len(args.Operations) == 0 || input.Project == nil {
			return false
		}
		for _, op := range args.Operations {
			target, err := resolveLocalPath(input.Project, op.Path)
			if err != nil || !isInsideDir(input.Project.Path, target) || isSensitivePath(target) {
				return false
			}
		}
		return true
	case "run_command":
		var args workspace.CommandInput
		if json.Unmarshal([]byte(call.Arguments), &args) != nil {
			return false
		}
		if strings.TrimSpace(args.Command) == "" {
			return false
		}
		if strings.TrimSpace(args.Cwd) != "" && input.Project != nil {
			target, err := resolveLocalPath(input.Project, args.Cwd)
			if err != nil || !isInsideDir(input.Project.Path, target) {
				return false
			}
		}
		line := strings.TrimSpace(args.Command)
		if len(args.Args) > 0 {
			line += " " + strings.Join(args.Args, " ")
		}
		return isAutoReviewSafeCommand(line)
	}
	return false
}

// isAutoReviewSafeCommand 按命令白名单与危险片段黑名单判断命令能否被自动审查放行。
func isAutoReviewSafeCommand(line string) bool {
	line = strings.TrimSpace(line)
	if line == "" {
		return false
	}
	lower := strings.ToLower(line)
	for _, bad := range []string{"sudo ", "rm ", "rmdir ", "chmod ", "chown ", "mkfs", "dd ", "shutdown", "reboot", "kill ", "pkill", "curl", "wget", "| sh", "| bash", "|sh", "|bash", "push --force", "push -f", "reset --hard", "clean -fd", "> /", ">>/", "$(", "`", ";", "&&", "||", "|", ">", "<", "&"} {
		if strings.Contains(lower, bad) {
			return false
		}
	}
	fields := strings.Fields(line)
	if len(fields) == 0 {
		return false
	}
	switch fields[0] {
	case "git":
		if len(fields) < 2 {
			return false
		}
		switch fields[1] {
		case "status", "diff", "log", "show", "branch", "add", "commit", "checkout", "switch", "stash", "rev-parse":
			return true
		}
		return false
	case "go", "cargo":
		if len(fields) < 2 {
			return false
		}
		switch fields[1] {
		case "test", "build", "vet", "run", "list", "version", "check", "fmt":
			return true
		}
		return false
	case "npm", "pnpm", "yarn", "bun":
		if len(fields) < 2 {
			return false
		}
		switch fields[1] {
		case "test", "run", "build", "lint", "exec", "install", "add", "ci":
			return true
		}
		return false
	case "ls", "cat", "head", "tail", "wc", "pwd", "echo", "rg", "grep", "find", "make", "node", "python", "python3", "tsc", "eslint", "pytest", "swift", "xcodebuild":
		return true
	}
	return false
}
