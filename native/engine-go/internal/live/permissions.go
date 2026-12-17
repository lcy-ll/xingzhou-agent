// permissions.go 判断工具调用是否需要用户显式审批，并构造可读的审批请求卡片。
package live

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

// needsApproval 根据审批开关、工具类型与目标路径是否在工作区内，决定是否需要用户授权。
func needsApproval(input task.RunInput, call model.Function) (*task.ApprovalRequest, bool) {
	if !input.RequireApproval || input.Approve == nil {
		return nil, false
	}
	if strings.HasPrefix(call.Name, "mcp_") {
		return &task.ApprovalRequest{Tool: call.Name, Action: "调用外部工具", Target: call.Name, Category: call.Name, Detail: clipRunes(call.Arguments, 1200)}, true
	}
	switch call.Name {
	case "web_search":
		return nil, false
	case "write_file", "edit_file":
		var args struct {
			Path    string         `json:"path"`
			Text    string         `json:"text"`
			NewText string         `json:"newText"`
			Edits   []fileEditHunk `json:"edits"`
		}
		_ = json.Unmarshal([]byte(call.Arguments), &args)
		target, err := resolveLocalPath(input.Project, args.Path)
		if err != nil {
			target = args.Path
		}
		action := "写入本地文件"
		size := len(args.Text)
		if call.Name == "edit_file" {
			action = "编辑本地文件"
			size = len(args.NewText)
			for _, h := range args.Edits {
				size += len(h.NewText)
			}
		}
		return &task.ApprovalRequest{
			Tool:     call.Name,
			Action:   action,
			Target:   target,
			Detail:   fmt.Sprintf("目标路径：%s（%d 字节）", args.Path, size),
			Category: "write_file",
		}, true
	case "apply_patch":
		var args struct {
			Operations []patchOperation `json:"operations"`
		}
		_ = json.Unmarshal([]byte(call.Arguments), &args)
		paths := make([]string, 0, min(len(args.Operations), 6))
		for _, op := range args.Operations[:min(len(args.Operations), 6)] {
			paths = append(paths, op.Action+":"+op.Path)
		}
		return &task.ApprovalRequest{
			Tool:     call.Name,
			Action:   fmt.Sprintf("批量修改 %d 个文件", len(args.Operations)),
			Target:   strings.Join(paths, ", "),
			Detail:   "将按顺序原子写入/删除上述文件",
			Category: "write_file",
		}, true
	case "run_command":
		var args workspace.CommandInput
		_ = json.Unmarshal([]byte(call.Arguments), &args)
		cmdLine := strings.TrimSpace(args.Command)
		if len(args.Args) > 0 {
			cmdLine += " " + strings.Join(args.Args, " ")
		}
		detail := strings.TrimSpace(args.Purpose)
		if args.Cwd != "" {
			if detail != "" {
				detail += " · "
			}
			detail += "目录：" + args.Cwd
		}
		return &task.ApprovalRequest{
			Tool:     call.Name,
			Action:   "执行本地命令",
			Target:   cmdLine,
			Detail:   detail,
			Category: "run_command",
		}, true
	case "code_intelligence", "list_dir", "read_file", "grep_search", "find_files", "read_image", "git_status", "git_diff", "preview_screenshot", "explore_codebase":
		var args struct {
			Path string `json:"path"`
		}
		_ = json.Unmarshal([]byte(call.Arguments), &args)
		if call.Name == "preview_screenshot" && isLocalPreviewURL(args.Path) {
			return nil, false
		}
		target, err := resolveLocalPath(input.Project, args.Path)
		if err != nil {
			return nil, false
		}
		if input.Project != nil && isInsideDir(input.Project.Path, target) {
			return nil, false
		}
		action := "读取工作区外文件"
		switch call.Name {
		case "list_dir":
			action = "浏览工作区外目录"
		case "grep_search", "find_files", "explore_codebase":
			action = "搜索工作区外目录"
		case "read_image":
			action = "查看工作区外图片"
		case "git_status", "git_diff":
			action = "读取工作区外 Git 信息"
		case "preview_screenshot":
			action = "截图预览工作区外页面"
		}
		return &task.ApprovalRequest{
			Tool:     call.Name,
			Action:   action,
			Target:   target,
			Detail:   "该路径位于当前工作目录之外",
			Category: "local_read",
		}, true
	default:
		return nil, false
	}
}

// isInsideDir 判断目标路径是否位于基准目录内部（或等于基准目录），用于区分工作区内外读取。
func isInsideDir(base, target string) bool {
	rel, err := filepath.Rel(filepath.Clean(base), filepath.Clean(target))
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}
