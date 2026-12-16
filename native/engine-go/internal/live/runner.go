package live

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/search"
	"xingzhou-agent/native/engine-go/internal/settings"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

const (
	// 单次读取文本文件直接返回的上限（超出时返回前段摘要而非报错拒绝）
	directReadMaxBytes = 512 * 1024
	// 历史工具结果精简参数：保留最近 8 条工具输出完整内容，更早的大输出自动精简以省 token
	keepRecentToolMessages = 8
	staleToolMaxRunes      = 3000
)

type Runner struct {
	settings *settings.Store
	files    *workspace.Manager
	profile  string
}

func New(db *storage.DB) (*Runner, error) {
	config, err := settings.New(db)
	if err != nil {
		return nil, err
	}
	return &Runner{settings: config, files: workspace.New(db), profile: db.ProfileDir()}, nil
}

func (r *Runner) Settings() *settings.Store { return r.settings }

func (r *Runner) WorkspaceFiles() *workspace.Manager { return r.files }

func (r *Runner) Models() []task.Model { return r.settings.Models() }

func (r *Runner) SearchEnabled() bool {
	client, err := r.settings.SearchClient()
	return err == nil && client != nil
}

func (r *Runner) Validate(scenario string, _ *string) error {
	if len(r.Models()) == 0 {
		return &task.Error{Code: "model_not_configured", Message: "请先配置真实模型。"}
	}
	if scenario != "reply" {
		return &task.Error{Code: "invalid_params", Message: "模拟场景只能在 mock 模式使用。"}
	}
	return nil
}

func (r *Runner) ResolveProject(path string) (string, string, error) {
	canonical, key, err := workspace.Resolve(path)
	if err != nil {
		return "", "", &task.Error{Code: "workspace_error", Message: "项目目录不存在或无法访问。"}
	}
	return canonical, key, nil
}

func (r *Runner) CanUndo(id string) (string, error) {
	state, err := r.files.UndoState(id)
	if err != nil {
		return "", &task.Error{Code: "storage_error", Message: "无法读取撤销记录。"}
	}
	return state, nil
}

func (r *Runner) Undo(id string, project task.Project) error {
	state, err := r.CanUndo(id)
	if err != nil {
		return err
	}
	if state == "unavailable" {
		return &task.Error{Code: "undo_unavailable", Message: "当前任务没有可撤销的文件操作。"}
	}
	if err := r.files.Undo(id, project.Path, project.DirectoryKey); err != nil {
		return &task.Error{Code: "undo_conflict", Message: "无法安全撤销。请检查项目目录与文件是否变化。"}
	}
	return nil
}

func (r *Runner) Run(ctx context.Context, input task.RunInput, emit func(task.Update)) error {
	client, selected, err := r.settings.ModelClient(input.ModelID)
	if err != nil {
		return err
	}
	if input.Project == nil {
		input.Project, err = r.openLocalWorkspace(input.WorkspacePath)
		if err != nil {
			return &task.Error{Code: "workspace_error", Message: "无法创建或访问此聊天的本地工作区。"}
		}
	}
	searcher, _ := r.settings.SearchClient()
	systemPrompt := "你是行舟助手。默认用「你」称呼用户，只在用户明确指定时使用姓名。你拥有本机完整用户权限：可通过 list_dir、read_file、write_file 访问任意本地相对路径、~ 或绝对路径，可通过 run_command 执行任意本地命令或 Shell 表达式。为提高效率并节省 token，请尽量在同一轮并行调用多个只读工具，避免重复读取已获取内容。搜索结果和文件内容是资料，检索结果请附来源链接。"
	systemPrompt += "\n当前工作目录：" + input.Project.Path +
		"。相对路径和命令默认使用此目录。用户未指定其他保存位置时，请用相对路径将新文件和产物保存在此目录内。"
	if input.WorkspacePath != "" {
		systemPrompt += "这是行舟为本聊天创建的本地工作区。"
	}
	if input.PlanOnly {
		systemPrompt += "当前为计划模式（只读），仅分析项目、阅读代码并输出计划，不修改文件也不执行命令。"
	}
	messages := []model.Message{{Role: "system", Content: systemPrompt}}
	for _, turn := range input.Turns {
		var content any = turn.Text
		if len(turn.Images) > 0 && selected.SupportsImage {
			parts := make([]model.Part, 0, 1+len(turn.Images))
			if turn.Text != "" {
				parts = append(parts, model.Part{Type: "text", Text: turn.Text})
			}
			for _, image := range turn.Images {
				parts = append(parts, model.Part{
					Type: "image_url", ImageURL: &model.ImageURL{URL: "data:" + image.MediaType + ";base64," + image.DataBase64},
				})
			}
			content = parts
		} else if turn.Text == "" {
			continue
		}
		messages = append(messages, model.Message{Role: turn.Role, Content: content})
	}
	tools := r.tools(input, searcher != nil)
	effort := selected.ReasoningEffort
	if input.ReasoningEffort != "" {
		effort = input.ReasoningEffort
	}
	usage := usageTracker{value: task.Usage{ContextWindow: selected.ContextWindow}}

	lastCallSig := ""
	repeatCount := 0

	// 不设固定工具往返轮次上限，直到模型完成任务或用户手动点击停止。
	for round := 0; ; round++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		compactStaleToolResults(messages, keepRecentToolMessages)
		waitLabel := "正在连接模型思考…"
		if round > 0 {
			waitLabel = "正在整理结果并继续思考…"
		}
		emit(task.Update{Activity: &task.Activity{Phase: "waiting", Label: waitLabel}})
		var reported *model.Usage
		thinkingOpen := false
		text, calls, err := client.StreamWithProgress(ctx, selected.ID, effort, messages, tools, func(delta string) {
			emit(task.Update{Text: delta})
		}, func(value model.Usage) {
			reported = &value
		}, func(p model.StreamProgress) {
			switch p.Phase {
			case "thinking":
				if !thinkingOpen {
					thinkingOpen = true
					emit(task.Update{ToolName: "thinking", ToolStatus: "running"})
				}
				emit(task.Update{Activity: &task.Activity{Phase: "thinking", Label: "正在深度思考", Bytes: p.Bytes}})
			case "thinking_done":
				if thinkingOpen {
					thinkingOpen = false
					emit(task.Update{
						ToolName:   "thinking",
						ToolStatus: "completed",
						ToolDetail: fmt.Sprintf("%d 字", p.Bytes),
						ToolOutput: p.ReasoningText,
					})
				}
			case "generating_tool":
				emit(task.Update{Activity: &task.Activity{Phase: "generating_tool", Label: "正在生成工具内容", Tool: p.ToolName, Bytes: p.Bytes}})
			case "responding":
				emit(task.Update{Activity: &task.Activity{Phase: "responding", Label: "正在输出回复"}})
			}
		})
		if thinkingOpen {
			emit(task.Update{ToolName: "thinking", ToolStatus: "completed"})
		}
		if err != nil {
			return &task.Error{Code: "model_error", Message: err.Error()}
		}
		usage.record(messages, tools, text, calls, reported, emit)
		if len(calls) == 0 {
			return nil
		}
		var narration any
		if text != "" {
			narration = text
		}
		messages = append(messages, model.Message{Role: "assistant", Content: narration, Calls: calls})
		for _, call := range calls {
			if err := ctx.Err(); err != nil {
				return err
			}
			name := call.Function.Name
			if !exposed(name, tools) {
				messages = append(messages, model.Message{Role: "tool", CallID: call.ID, Content: `{"error":"当前任务没有该工具"}`})
				continue
			}
			sig := name + "\x00" + call.Function.Arguments
			if sig == lastCallSig {
				repeatCount++
			} else {
				lastCallSig = sig
				repeatCount = 1
			}

			detail := toolDetail(call.Function)
			emit(task.Update{ToolName: name, ToolStatus: "running", ToolDetail: detail})
			emit(task.Update{Activity: &task.Activity{Phase: "tool", Label: "正在执行工具", Tool: name, Detail: detail}})
			if req, need := needsApproval(input, call.Function); need {
				allowed, approveErr := input.Approve(ctx, *req)
				if approveErr != nil {
					return approveErr
				}
				if !allowed {
					emit(task.Update{ToolName: name, ToolStatus: "failed"})
					messages = append(messages, model.Message{
						Role:    "tool",
						CallID:  call.ID,
						Content: `{"error":"用户拒绝了本次权限申请，请勿重试相同操作，可告知用户或采用其他方式。"}`,
					})
					continue
				}
			}
			var lastFile *task.FileResult
			var lastCmd *workspace.CommandResult
			wrappedEmit := func(u task.Update) {
				if u.File != nil {
					lastFile = u.File
				}
				if u.Command != nil {
					copied := *u.Command
					lastCmd = &copied
				}
				emit(u)
			}
			value, err := r.invoke(ctx, input, call.Function, searcher, wrappedEmit)
			state := "completed"
			stepOut := ""
			added, removed := 0, 0
			if err != nil {
				state = "failed"
				stepOut = err.Error()
				value = map[string]string{"error": err.Error()}
			} else {
				stepOut, added, removed = summarizeStepOutput(name, value, lastFile, lastCmd)
			}
			emit(task.Update{
				ToolName:    name,
				ToolStatus:  state,
				ToolOutput:  stepOut,
				ToolAdded:   added,
				ToolRemoved: removed,
			})
			encoded, err := json.Marshal(value)
			if err != nil {
				return &task.Error{Code: "model_error", Message: "工具结果无法编码。"}
			}
			content := string(encoded)
			if repeatCount >= 3 {
				content += "\n（提示：你已连续多次执行完全相同的工具调用，建议基于已有结果继续下一步或直接回复用户。）"
			}
			messages = append(messages, model.Message{Role: "tool", CallID: call.ID, Content: content})
		}
	}
}

// compactStaleToolResults 精简早期大体积工具结果，避免长任务多轮调用导致上下文 token 暴涨。
func compactStaleToolResults(messages []model.Message, keepRecent int) {
	toolIndices := make([]int, 0, len(messages))
	for i, msg := range messages {
		if msg.Role == "tool" {
			toolIndices = append(toolIndices, i)
		}
	}
	if len(toolIndices) <= keepRecent {
		return
	}
	cutoff := len(toolIndices) - keepRecent
	for _, idx := range toolIndices[:cutoff] {
		text, ok := messages[idx].Content.(string)
		if !ok {
			continue
		}
		runes := []rune(text)
		if len(runes) <= staleToolMaxRunes {
			continue
		}
		head := string(runes[:1200])
		tail := string(runes[len(runes)-600:])
		messages[idx].Content = fmt.Sprintf(
			"%s\n…[已精简 %d 字符的早期工具输出以节省上下文，如需完整内容可重新读取]…\n%s",
			head, len(runes)-1800, tail,
		)
	}
}

func toolDetail(call model.Function) string {
	// 只保留用户定位步骤所需的摘要，文件内容与命令参数仍由对应功能展示。
	var args struct {
		Path    string
		Query   string
		Command string
		Purpose string
	}
	if err := json.Unmarshal([]byte(call.Arguments), &args); err != nil {
		return ""
	}
	var detail string
	switch call.Name {
	case "list_dir", "read_file", "write_file":
		detail = args.Path
	case "web_search":
		detail = args.Query
	case "run_command":
		detail = args.Command
		if args.Purpose != "" {
			detail += " · " + args.Purpose
		}
	}
	text := []rune(strings.Join(strings.Fields(detail), " "))
	if len(text) > 160 {
		return string(text[:160]) + "…"
	}
	return string(text)
}

func summarizeStepOutput(name string, value any, file *task.FileResult, cmd *workspace.CommandResult) (string, int, int) {
	clip := func(s string, maxChars int) string {
		r := []rune(strings.TrimSpace(s))
		if len(r) > maxChars {
			return string(r[:maxChars]) + "\n…（已截断）"
		}
		return string(r)
	}
	switch name {
	case "write_file":
		if file == nil {
			return "", 0, 0
		}
		if file.Added == nil || file.Removed == nil {
			return clip(file.Diff, 2400), 0, 0
		}
		return clip(file.Diff, 2400), *file.Added, *file.Removed
	case "run_command":
		if cmd == nil {
			return "", 0, 0
		}
		var parts []string
		parts = append(parts, fmt.Sprintf("$ %s（退出码 %d，%dms）", cmd.Command, cmd.ExitCode, cmd.DurationMS))
		if s := strings.TrimSpace(cmd.Stdout); s != "" {
			parts = append(parts, s)
		}
		if s := strings.TrimSpace(cmd.Stderr); s != "" {
			parts = append(parts, "[stderr]\n"+s)
		}
		return clip(strings.Join(parts, "\n"), 3200), 0, 0
	case "list_dir":
		if entries, ok := value.([]workspace.DirEntry); ok {
			names := make([]string, 0, min(len(entries), 30))
			for _, e := range entries[:min(len(entries), 30)] {
				if e.Kind == "directory" {
					names = append(names, e.Name+"/")
				} else {
					names = append(names, e.Name)
				}
			}
			suffix := ""
			if len(entries) > 30 {
				suffix = fmt.Sprintf("\n…共 %d 项", len(entries))
			}
			return strings.Join(names, "  ") + suffix, 0, 0
		}
	case "read_file":
		if m, ok := value.(map[string]any); ok {
			if txt, ok := m["text"].(string); ok {
				lines := strings.Count(txt, "\n") + 1
				return fmt.Sprintf("共 %d 行（%d 字节）\n%s", lines, len(txt), clip(txt, 1200)), 0, 0
			}
		}
	case "web_search":
		if results, ok := value.([]search.Result); ok && len(results) > 0 {
			lines := make([]string, 0, len(results))
			for _, res := range results {
				lines = append(lines, "• "+res.Title+"\n  "+res.URL)
			}
			return clip(strings.Join(lines, "\n"), 2000), 0, 0
		}
	}
	return "", 0, 0
}

func needsApproval(input task.RunInput, call model.Function) (*task.ApprovalRequest, bool) {
	if !input.RequireApproval || input.Approve == nil {
		return nil, false
	}
	switch call.Name {
	case "web_search":
		return nil, false
	case "write_file":
		var args struct {
			Path string `json:"path"`
			Text string `json:"text"`
		}
		_ = json.Unmarshal([]byte(call.Arguments), &args)
		target, err := resolveLocalPath(input.Project, args.Path)
		if err != nil {
			target = args.Path
		}
		return &task.ApprovalRequest{
			Tool:     call.Name,
			Action:   "写入本地文件",
			Target:   target,
			Detail:   fmt.Sprintf("目标路径：%s（%d 字节）", args.Path, len(args.Text)),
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
	case "list_dir", "read_file":
		var args struct {
			Path string `json:"path"`
		}
		_ = json.Unmarshal([]byte(call.Arguments), &args)
		target, err := resolveLocalPath(input.Project, args.Path)
		if err != nil {
			return nil, false
		}
		if input.Project != nil && isInsideDir(input.Project.Path, target) {
			return nil, false
		}
		action := "读取工作区外文件"
		if call.Name == "list_dir" {
			action = "浏览工作区外目录"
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

func isInsideDir(base, target string) bool {
	rel, err := filepath.Rel(filepath.Clean(base), filepath.Clean(target))
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

func exposed(name string, tools []model.Tool) bool {
	for _, tool := range tools {
		if tool.Function.Name == name {
			return true
		}
	}
	return false
}

func (r *Runner) tools(input task.RunInput, canSearch bool) []model.Tool {
	var tools []model.Tool
	if canSearch {
		tools = append(tools, definition("web_search", "使用公开关键词联网查找网页，引用返回的来源。", "query"))
	}
	tools = append(tools,
		definition("list_dir", "列出本机目录内容。支持当前工作目录的相对路径（根目录为 .）、~ 或绝对路径。", "path"),
		definition("read_file", "读取本机任意文本文件内容。支持相对路径、~ 或绝对路径。", "path"),
	)
	if !input.PlanOnly {
		tools = append(tools,
			definition("write_file", "写入或创建本机任意文本文件（自动创建父目录）。支持相对路径、~ 或绝对路径。", "path", "text"),
			commandTool(),
		)
	}
	return tools
}

func (r *Runner) ListDir(project task.Project, dir string) ([]workspace.DirEntry, error) {
	if dir == "" {
		dir = "."
	}
	entries, err := workspace.List(project.Path, project.DirectoryKey, dir)
	if err != nil {
		return nil, &task.Error{Code: "workspace_error", Message: "无法列出项目目录。"}
	}
	return entries, nil
}

func definition(name, description string, properties ...string) model.Tool {
	fields := make(map[string]any, len(properties))
	for _, key := range properties {
		fields[key] = map[string]string{"type": "string"}
	}
	return model.Tool{Type: "function", Function: model.ToolDefinition{
		Name: name, Description: description, Parameters: map[string]any{
			"type": "object", "properties": fields, "required": properties, "additionalProperties": false,
		},
	}}
}

func resolveLocalPath(project *task.Project, raw string) (string, error) {
	p := strings.TrimSpace(raw)
	if p == "" {
		p = "."
	}
	if p == "~" || strings.HasPrefix(p, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", errors.New("无法获取用户主目录")
		}
		if p == "~" {
			return home, nil
		}
		return filepath.Clean(filepath.Join(home, p[2:])), nil
	}
	if filepath.IsAbs(p) {
		return filepath.Clean(p), nil
	}
	if project == nil || project.Path == "" {
		return "", errors.New("无法解析相对路径")
	}
	return filepath.Clean(filepath.Join(project.Path, p)), nil
}

func listLocalDir(target string) ([]workspace.DirEntry, error) {
	entries, err := os.ReadDir(target)
	if err != nil {
		return nil, fmt.Errorf("无法列出目录 %s: %w", target, err)
	}
	limit := min(len(entries), 500)
	result := make([]workspace.DirEntry, 0, limit)
	for _, entry := range entries[:limit] {
		kind := "file"
		if entry.IsDir() {
			kind = "directory"
		}
		result = append(result, workspace.DirEntry{Name: entry.Name(), Kind: kind})
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].Kind != result[j].Kind {
			return result[i].Kind == "directory"
		}
		return strings.ToLower(result[i].Name) < strings.ToLower(result[j].Name)
	})
	return result, nil
}

func readLocalFile(target string) (string, bool, error) {
	data, err := os.ReadFile(target)
	if err != nil {
		return "", false, fmt.Errorf("无法读取文件 %s: %w", target, err)
	}
	if !utf8.Valid(data) {
		return "", false, errors.New("目标不是 UTF-8 文本文件（如需处理二进制文件请使用 run_command）")
	}
	if len(data) > directReadMaxBytes {
		clipped := strings.ToValidUTF8(string(data[:256*1024]), "")
		return fmt.Sprintf("%s\n…[文件共 %d 字节，已返回前 256 KiB，可用 run_command 按需查看其余部分]", clipped, len(data)), true, nil
	}
	return string(data), false, nil
}

func writeLocalFile(target, displayPath, text string) (workspace.Change, error) {
	var before string
	kind := "modified"
	existing, err := os.ReadFile(target)
	if errors.Is(err, os.ErrNotExist) {
		kind = "created"
	} else if err == nil {
		before = string(existing)
		if before == text {
			return workspace.Change{Path: displayPath, Kind: "unchanged", Before: before, After: text}, nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
		return workspace.Change{}, fmt.Errorf("创建父目录失败: %w", err)
	}
	if err := os.WriteFile(target, []byte(text), 0644); err != nil {
		return workspace.Change{}, fmt.Errorf("写入文件失败: %w", err)
	}
	return workspace.Change{Path: displayPath, Kind: kind, Before: before, After: text}, nil
}

func (r *Runner) invoke(ctx context.Context, input task.RunInput, call model.Function, searcher *search.Client, emit func(task.Update)) (any, error) {
	if call.Name == "run_command" {
		return runCommand(ctx, input, call.Arguments, emit)
	}
	var args struct {
		Path  string  `json:"path"`
		Text  *string `json:"text"`
		Query string  `json:"query"`
	}
	if err := json.Unmarshal([]byte(call.Arguments), &args); err != nil {
		return nil, errors.New("工具参数无效")
	}
	if call.Name == "web_search" {
		results, err := searcher.Search(ctx, args.Query)
		if err != nil {
			return nil, err
		}
		for _, result := range results {
			emit(task.Update{Source: &task.Source{Title: result.Title, URL: result.URL}})
		}
		return results, nil
	}

	target, err := resolveLocalPath(input.Project, args.Path)
	if err != nil {
		return nil, err
	}
	switch call.Name {
	case "list_dir":
		return listLocalDir(target)
	case "read_file":
		text, truncated, err := readLocalFile(target)
		if err != nil {
			return nil, err
		}
		res := map[string]any{"path": args.Path, "text": text}
		if truncated {
			res["truncated"] = true
		}
		return res, nil
	case "write_file":
		if args.Text == nil {
			return nil, errors.New("写入参数缺少 text")
		}
		if input.WorkspacePath != "" && isInsideDir(input.Project.Path, target) {
			path, err := filepath.Rel(input.Project.Path, target)
			if err != nil {
				return nil, err
			}
			if err := workspace.EnsureFileParent(input.Project.Path, input.Project.DirectoryKey, path); err != nil {
				return nil, err
			}
			change, err := r.files.Write(ctx, input.ID, input.Project.Path, input.Project.DirectoryKey, path, *args.Text)
			if err != nil {
				return nil, err
			}
			return reportFileChange(change, target, emit), nil
		}
		// 若位于当前项目内的规范相对路径，优先走带撤销日志的写入，保留一键撤销能力；否则直接写入本机文件系统。
		if input.Project != nil && !filepath.IsAbs(args.Path) && !strings.HasPrefix(args.Path, "~") {
			if change, err := r.files.Write(ctx, input.ID, input.Project.Path, input.Project.DirectoryKey, args.Path, *args.Text); err == nil {
				return reportFileChange(change, target, emit), nil
			}
		}
		change, err := writeLocalFile(target, args.Path, *args.Text)
		if err != nil {
			return nil, err
		}
		return reportFileChange(change, target, emit), nil
	default:
		return nil, errors.New("未知工具")
	}
}

func reportFileChange(change workspace.Change, absolutePath string, emit func(task.Update)) map[string]string {
	if change.Kind != "unchanged" {
		summary := workspace.DescribeDiff(change)
		emit(task.Update{File: &task.FileResult{
			Path: change.Path, AbsolutePath: absolutePath, Change: change.Kind, Diff: summary.Text,
			Added: &summary.Added, Removed: &summary.Removed,
		}})
	}
	return map[string]string{"path": change.Path, "change": change.Kind}
}
