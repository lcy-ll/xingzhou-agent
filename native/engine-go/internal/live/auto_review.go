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
		return workspace.IsSafeAutoReviewCommand(line)
	}
	return false
}
