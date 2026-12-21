// permissions.go 判断工具调用是否需要用户显式审批，并构造可读的审批请求卡片。
package live

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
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
	if input.RequireApproval && input.AutoReview && input.Approve != nil && autoReviewAllows(input, call) {
		return nil, false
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
			Path       string         `json:"path"`
			Text       string         `json:"text"`
			OldText    string         `json:"oldText"`
			NewText    string         `json:"newText"`
			ReplaceAll bool           `json:"replaceAll"`
			Edits      []fileEditHunk `json:"edits"`
		}
		_ = json.Unmarshal([]byte(call.Arguments), &args)
		target, err := resolveLocalPath(input.Project, args.Path)
		if err != nil {
			target = args.Path
		}
		action := "写入本地文件"
		size := len(args.Text)
		preview := ""
		if call.Name == "edit_file" {
			action = "编辑本地文件"
			size = len(args.NewText)
			for _, h := range args.Edits {
				size += len(h.NewText)
			}
			preview = previewEditFile(target, args.Path, args.OldText, args.NewText, args.ReplaceAll, args.Edits)
		} else {
			preview = previewWriteFile(target, args.Path, args.Text)
		}
		return &task.ApprovalRequest{
			Tool:     call.Name,
			Action:   action,
			Target:   target,
			Detail:   fmt.Sprintf("目标路径：%s（%d 字节）", args.Path, size),
			Category: "write_file",
			Preview:  preview,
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
			Preview:  previewPatchOperations(input.Project, args.Operations),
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
			return &task.ApprovalRequest{
				Tool:     call.Name,
				Action:   "截图预览本机服务页面",
				Target:   strings.TrimSpace(args.Path),
				Detail:   "将使用无头浏览器访问该本机地址并截取画面发送给模型",
				Category: "local_read",
			}, true
		}
		target, err := resolveLocalPath(input.Project, args.Path)
		if err != nil {
			return nil, false
		}
		if call.Name != "git_status" && call.Name != "git_diff" && isSensitivePath(target) {
			return &task.ApprovalRequest{
				Tool:     call.Name,
				Action:   "访问敏感文件或目录",
				Target:   target,
				Detail:   "该路径涉及凭据或敏感元数据（如 .env / .ssh / .git）",
				Category: "sensitive_read",
				NoCache:  true,
			}, true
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
		allowTaskGrant := act != "eval"
		return &task.ApprovalRequest{
			Tool:           call.Name,
			Action:         action,
			Target:         target,
			Detail:         detail,
			Category:       cat,
			NoCache:        true,
			AllowTaskGrant: allowTaskGrant,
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

// resolveRealPath 解析目标路径的真实物理路径；若目标尚不存在，则沿父目录向上解析首个已存在目录后再拼接剩余部分。
func resolveRealPath(p string) string {
	return workspace.ResolveRealPath(p)
}

// isInsideDir 判断目标路径（解析符号链接后）是否位于基准目录内部（或等于基准目录），用于区分工作区内外访问。
func isInsideDir(base, target string) bool {
	realBase := resolveRealPath(base)
	realTarget := resolveRealPath(target)
	rel, err := filepath.Rel(realBase, realTarget)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

// sensitiveSegments 列出可能包含凭据、密钥或会话历史的文件/目录名（小写比较）。
var sensitiveSegments = map[string]bool{
	".ssh": true, ".git": true, ".aws": true, ".gnupg": true, ".kube": true, ".docker": true, ".azure": true,
	"keychains": true, ".netrc": true, "_netrc": true, ".npmrc": true, ".pypirc": true, ".git-credentials": true,
	".bash_history": true, ".zsh_history": true, "id_rsa": true, "id_dsa": true, "id_ecdsa": true, "id_ed25519": true,
	"credentials": true, "credentials.json": true, "ssh-secrets.json": true, "login.keychain-db": true,
	"service-account.json": true,
}

// sensitiveExts 列出凭据/密钥类文件扩展名。
var sensitiveExts = map[string]bool{
	".pem": true, ".key": true, ".p12": true, ".pfx": true, ".jks": true, ".keystore": true, ".kdbx": true, ".ppk": true,
}

// isSensitivePath 判断路径是否命中敏感凭据或元数据（.env、.ssh、云厂商凭据、密钥文件、浏览器/钥匙串目录等）。
func isSensitivePath(target string) bool {
	resolved := resolveRealPath(target)
	parts := strings.Split(filepath.ToSlash(strings.ToLower(resolved)), "/")
	for i, seg := range parts {
		if seg == "" {
			continue
		}
		if sensitiveSegments[seg] {
			return true
		}
		if seg == ".env" {
			return true
		}
		if strings.HasPrefix(seg, ".env.") &&
			seg != ".env.example" && seg != ".env.sample" && seg != ".env.template" && seg != ".env.dist" {
			return true
		}
		if i > 0 && parts[i-1] == ".config" && (seg == "gcloud" || seg == "gh") {
			return true
		}
		if sensitiveExts[filepath.Ext(seg)] {
			return true
		}
	}
	return false
}

// previewWriteFile 在审批前读取现有文件并生成写入后的 unified diff 预览（不落盘、不修改任何状态）。
func previewWriteFile(target, rawPath, text string) string {
	before, existed := readPreviewFile(target)
	if existed && before == "" && !isPlainEmptyFile(target) {
		return ""
	}
	kind := "created"
	if existed {
		kind = "modified"
	}
	return describePreview(rawPath, kind, before, text)
}

// previewEditFile 在内存中套用编辑块并生成 unified diff 预览；文件不存在或无法匹配时返回空预览。
func previewEditFile(target, rawPath, oldText, newText string, replaceAll bool, edits []fileEditHunk) string {
	before, existed := readPreviewFile(target)
	if !existed {
		return ""
	}
	hunks := edits
	if len(hunks) == 0 {
		if oldText == "" {
			return ""
		}
		hunks = []fileEditHunk{{OldText: oldText, NewText: newText, ReplaceAll: replaceAll}}
	}
	updated, _, _, err := applyHunksToText(before, hunks)
	if err != nil {
		return ""
	}
	return describePreview(rawPath, "modified", before, updated)
}

// previewPatchOperations 按顺序在内存中预演 apply_patch 的创建/修改/删除操作并拼出多文件差异预览。
func previewPatchOperations(project *task.Project, ops []patchOperation) string {
	if len(ops) == 0 {
		return ""
	}
	virtualContent := make(map[string]string)
	virtualDeleted := make(map[string]bool)
	var parts []string
	totalBytes := 0
	for _, op := range ops {
		target, err := resolveLocalPath(project, op.Path)
		if err != nil {
			continue
		}
		beforeText, existed := virtualContent[target]
		if !existed && !virtualDeleted[target] {
			beforeText, existed = readPreviewFile(target)
		}
		switch op.Action {
		case "create":
			if op.Text == nil {
				continue
			}
			kind := "created"
			before := ""
			if existed {
				kind = "modified"
				before = beforeText
			}
			virtualContent[target] = *op.Text
			virtualDeleted[target] = false
			if diff := describePreview(op.Path, kind, before, *op.Text); diff != "" {
				parts = append(parts, diff)
				totalBytes += len(diff)
			}
		case "update":
			if !existed || len(op.Edits) == 0 {
				continue
			}
			updated, _, _, err := applyHunksToText(beforeText, op.Edits)
			if err != nil {
				continue
			}
			virtualContent[target] = updated
			if diff := describePreview(op.Path, "modified", beforeText, updated); diff != "" {
				parts = append(parts, diff)
				totalBytes += len(diff)
			}
		case "delete":
			if !existed {
				continue
			}
			delete(virtualContent, target)
			virtualDeleted[target] = true
			if diff := describePreview(op.Path, "deleted", beforeText, ""); diff != "" {
				parts = append(parts, diff)
				totalBytes += len(diff)
			}
		}
		if totalBytes >= 32*1024 {
			parts = append(parts, "… 更多文件差异已省略\n")
			break
		}
	}
	return strings.Join(parts, "\n")
}

// readPreviewFile 读取可预览的 UTF-8 文本文件；返回是否存在。二进制、超限或目录不读取正文。
func readPreviewFile(target string) (string, bool) {
	info, err := os.Stat(target)
	if err != nil {
		return "", false
	}
	if info.IsDir() || info.Size() > 2*1024*1024 {
		return "", true
	}
	data, err := os.ReadFile(target)
	if err != nil || !utf8.Valid(data) || bytesContainsNUL(data) {
		return "", true
	}
	return string(data), true
}

// isPlainEmptyFile 区分「文件存在但为空」与「二进制/超限无法预览」的已存在文件。
func isPlainEmptyFile(target string) bool {
	info, err := os.Stat(target)
	return err == nil && !info.IsDir() && info.Size() == 0
}

// bytesContainsNUL 以 NUL 字节粗判二进制内容，避免把二进制文件塞进审批差异预览。
func bytesContainsNUL(data []byte) bool {
	for _, b := range data {
		if b == 0 {
			return true
		}
	}
	return false
}

// describePreview 基于前后文本生成与任务结果一致的 unified diff 预览文本。
func describePreview(rawPath, kind, before, after string) string {
	if !utf8.ValidString(before) || !utf8.ValidString(after) {
		return ""
	}
	return workspace.DescribeDiff(workspace.Change{Path: rawPath, Kind: kind, Before: before, After: after}).Text
}
