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
// 电脑与浏览器操控始终需要逐次确认，不受「允许完全访问」开关跳过，且不允许记住授权。
func needsApproval(input task.RunInput, call model.Function) (*task.ApprovalRequest, bool) {
	if req, need, handled := computerApproval(call); handled {
		return req, need
	}
	if req, need, handled := delegateApproval(input, call); handled {
		return req, need
	}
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

// delegateApproval 为跨 Bot 委派构造逐次审批请求：即使开启「允许完全访问」也必须由用户确认，
// 卡片明确展示目标 Bot 与所用模型，避免模型静默把任务派给用户未预期的较弱模型。
func delegateApproval(input task.RunInput, call model.Function) (*task.ApprovalRequest, bool, bool) {
	if call.Name != "delegate_bot" {
		return nil, false, false
	}
	var args struct {
		Bot      string `json:"bot"`
		Goal     string `json:"goal"`
		ReadOnly *bool  `json:"readOnly"`
	}
	_ = json.Unmarshal([]byte(call.Arguments), &args)
	ref := strings.TrimSpace(args.Bot)
	target := ref
	modelName := "未知模型"
	for _, bot := range input.ProjectBots {
		if strings.EqualFold(bot.ChatID, ref) || strings.EqualFold(bot.Name, ref) {
			target = bot.Name
			if bot.ChatID != "" {
				target += "（" + bot.ChatID + "）"
			}
			if bot.ModelName != "" {
				modelName = bot.ModelName
			}
			break
		}
	}
	if target == "" {
		target = "未指定目标 Bot"
	}
	readOnly := true
	if args.ReadOnly != nil {
		readOnly = *args.ReadOnly
	}
	mode := "只读协作（不能改代码）"
	if !readOnly {
		mode = "编辑协作（可修改代码）"
	}
	return &task.ApprovalRequest{
		Tool:     call.Name,
		Action:   "委派其他 Bot 协作",
		Target:   target,
		Detail:   fmt.Sprintf("目标模型：%s · 模式：%s\n任务：%s", modelName, mode, clipRunes(strings.TrimSpace(args.Goal), 240)),
		Category: "delegate_bot",
		NoCache:  true,
	}, true, true
}

// computerApproval 为电脑/浏览器操控构造逐次审批请求，并标记 NoCache 防止本会话缓存或完全访问模式绕过。
func computerApproval(call model.Function) (*task.ApprovalRequest, bool, bool) {
	switch call.Name {
	case "desktop_inspect":
		var args struct {
			App                string `json:"app"`
			AnnotateScreenshot bool   `json:"annotateScreenshot"`
		}
		_ = json.Unmarshal([]byte(call.Arguments), &args)
		target := args.App
		if target == "" {
			target = "当前前台窗口"
		}
		action := "读取桌面窗口与控件树"
		detail := "只读查看桌面内容，不会触发键鼠操控；不会附带截图（随时可按 ⌘⇧Esc 急停）"
		if args.AnnotateScreenshot {
			action = "巡检桌面并截屏"
			detail = "将读取窗口控件树并截取当前桌面画面，作为图片发送给当前模型服务；只读，不触发键鼠操控（随时可按 ⌘⇧Esc 急停）"
		}
		return &task.ApprovalRequest{
			Tool:           call.Name,
			Action:         action,
			Target:         target,
			Detail:         detail,
			Category:       "desktop_read",
			NoCache:        true,
			AllowTaskGrant: true,
		}, true, true
	case "desktop_screenshot":
		var args struct {
			App        string `json:"app"`
			FullScreen bool   `json:"fullScreen"`
		}
		_ = json.Unmarshal([]byte(call.Arguments), &args)
		target := args.App
		if target == "" {
			if args.FullScreen {
				target = "主显示器全屏"
			} else {
				target = "当前前台窗口"
			}
		}
		return &task.ApprovalRequest{
			Tool:           call.Name,
			Action:         "截取桌面画面并发送给模型",
			Target:         target,
			Detail:         "将截取桌面/窗口画面并作为图片发送给当前模型服务；只读，不触发键鼠操控（随时可按 ⌘⇧Esc 急停）",
			Category:       "desktop_read",
			NoCache:        true,
			AllowTaskGrant: true,
		}, true, true
	case "desktop_action":
		var args struct {
			Action     string   `json:"action"`
			App        string   `json:"app"`
			ElementID  int      `json:"elementId"`
			X          *int     `json:"x"`
			Y          *int     `json:"y"`
			Text       string   `json:"text"`
			Keys       []string `json:"keys"`
			PressEnter bool     `json:"pressEnter"`
			ClearFirst bool     `json:"clearFirst"`
		}
		_ = json.Unmarshal([]byte(call.Arguments), &args)
		if strings.EqualFold(strings.TrimSpace(args.Action), "wait") {
			return nil, false, true
		}
		target := args.Action
		if args.App != "" {
			target += " · " + args.App
		}
		if args.ElementID > 0 {
			target += fmt.Sprintf(" #%d", args.ElementID)
		} else if args.X != nil && args.Y != nil {
			target += fmt.Sprintf(" (%d,%d)", *args.X, *args.Y)
		}
		var details []string
		if args.Text != "" {
			details = append(details, "输入："+clipRunes(args.Text, 80))
		}
		if args.PressEnter {
			details = append(details, "输入后按回车提交")
		}
		if args.ClearFirst {
			details = append(details, "输入前全选清空")
		}
		if len(args.Keys) > 0 {
			details = append(details, "快捷键："+strings.Join(args.Keys, "+"))
		}
		details = append(details, "执行期间随时可按 ⌘⇧Esc 紧急中止")
		return &task.ApprovalRequest{
			Tool:           call.Name,
			Action:         "操控本机桌面（键鼠/应用）",
			Target:         target,
			Detail:         strings.Join(details, " · "),
			Category:       "desktop_control",
			NoCache:        true,
			AllowTaskGrant: true,
		}, true, true
	case "browser_control":
		var args struct {
			Action   string `json:"action"`
			URL      string `json:"url"`
			Ref      int    `json:"ref"`
			Selector string `json:"selector"`
			Text     string `json:"text"`
			Script   string `json:"script"`
		}
		_ = json.Unmarshal([]byte(call.Arguments), &args)
		act := strings.ToLower(strings.TrimSpace(args.Action))
		isRead := act == "tabs" || act == "snapshot" || act == "screenshot"
		action := "操控本机浏览器"
		cat := "browser_control"
		detail := "通过本机 Chrome CDP 执行"
		if isRead {
			action = "读取浏览器页面信息"
			cat = "browser_read"
		}
		if act == "eval" {
			action = "执行浏览器自定义脚本（eval）"
		}
		target := act
		if args.URL != "" {
			target += " · " + args.URL
		} else if args.Ref > 0 {
			target += fmt.Sprintf(" · ref #%d", args.Ref)
		} else if args.Selector != "" {
			target += " · " + args.Selector
		}
		if args.Text != "" {
			detail = "填充文本：" + clipRunes(args.Text, 80)
		} else if args.Script != "" {
			detail = "脚本：" + clipRunes(args.Script, 100)
		} else if act == "eval" {
			detail = "将在当前页面执行自定义 JavaScript（高风险）"
		}
		return &task.ApprovalRequest{
			Tool:           call.Name,
			Action:         action,
			Target:         target,
			Detail:         detail,
			Category:       cat,
			NoCache:        true,
			AllowTaskGrant: true,
		}, true, true
	case "computer_use":
		var args struct {
			Goal string `json:"goal"`
			App  string `json:"app"`
		}
		_ = json.Unmarshal([]byte(call.Arguments), &args)
		target := clipRunes(strings.TrimSpace(args.Goal), 120)
		if args.App != "" {
			target = args.App + " · " + target
		}
		if target == "" {
			target = "桌面/浏览器任务"
		}
		return &task.ApprovalRequest{
			Tool:           call.Name,
			Action:         "委托电脑操控子任务",
			Target:         target,
			Detail:         "子代理将自动巡检桌面、截屏、点击/输入并逐步验证；画面会发送给当前模型，全程显示实时预览，可随时停止或用 ⌘⇧Esc 急停",
			Category:       "desktop_control",
			NoCache:        true,
			AllowTaskGrant: true,
		}, true, true
	default:
		return nil, false, false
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
