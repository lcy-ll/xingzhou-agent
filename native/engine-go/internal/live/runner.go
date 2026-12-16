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
	"sync"
	"time"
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
	db       *storage.DB
}

func New(db *storage.DB) (*Runner, error) {
	config, err := settings.New(db)
	if err != nil {
		return nil, err
	}
	return &Runner{settings: config, files: workspace.New(db), profile: db.ProfileDir(), db: db}, nil
}

func (r *Runner) Settings() *settings.Store { return r.settings }

// WorkspaceRoot 返回设置中配置的默认保存根目录；空字符串代表内置聊天工作区。
func (r *Runner) WorkspaceRoot() string { return r.settings.WorkspaceRoot() }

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
	systemPrompt := buildSystemPrompt(ctx, input, selected.SupportsImage)
	recovery, err := r.loadToolRecovery(input)
	if err != nil {
		return &task.Error{Code: "storage_error", Message: "无法读取历史操作记录，已停止继续执行。"}
	}
	if len(input.Recovery) > 0 {
		systemPrompt += recovery.prompt()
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
	tools := r.tools(input, searcher != nil, selected.SupportsImage)
	options := model.StreamOptions{ReasoningEffort: selected.ReasoningEffort, MaxOutputTokens: selected.MaxOutputTokens}
	if input.ReasoningEffort != "" {
		options.ReasoningEffort = input.ReasoningEffort
	}
	usage := usageTracker{value: task.Usage{ContextWindow: selected.ContextWindow}}
	mem := newWorkingMemory()
	turnStart := len(messages) - 1
	var trackMu sync.Mutex
	localBaselines := make(map[string]localFileBaseline)
	var baseMu sync.Mutex
	rt := &invokeRuntime{
		client:    client,
		selected:  selected,
		options:   options,
		searcher:  searcher,
		baselines: localBaselines,
		baseMu:    &baseMu,
	}

	lastCallSig := ""
	repeatCount := 0

	// 不设固定工具往返轮次上限，直到模型完成任务或用户手动点击停止。
	for round := 0; ; round++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		beforeTokens := estimatePrompt(messages, tools)
		beforeCount := len(messages)
		previousTurnStart := turnStart
		messages, turnStart = compactConversation(messages, tools, selected.ContextWindow, turnStart, mem)
		roundCompactions, roundPrunes := 0, 0
		if afterTokens := estimatePrompt(messages, tools); afterTokens < beforeTokens {
			if len(messages) < beforeCount || turnStart != previousTurnStart {
				roundCompactions = 1
			} else {
				roundPrunes = 1
			}
		}
		waitLabel := "正在连接模型思考…"
		if round > 0 {
			waitLabel = "正在整理结果并继续思考…"
		}
		emit(task.Update{Activity: &task.Activity{Phase: "waiting", Label: waitLabel}})
		requestStart := time.Now()
		var firstAt, thinkingStart, thinkingEnd time.Time
		markFirst := func() {
			if firstAt.IsZero() {
				firstAt = time.Now()
			}
		}
		var reported *model.Usage
		thinkingOpen := false
		onDelta := func(delta string) {
			markFirst()
			emit(task.Update{Text: delta})
		}
		onUsage := func(value model.Usage) {
			reported = &value
		}
		onProgress := func(p model.StreamProgress) {
			markFirst()
			switch p.Phase {
			case "thinking":
				if thinkingStart.IsZero() {
					thinkingStart = time.Now()
				}
				if !thinkingOpen {
					thinkingOpen = true
					emit(task.Update{ToolName: "thinking", ToolStatus: "running"})
				}
				emit(task.Update{Activity: &task.Activity{Phase: "thinking", Label: "正在深度思考", Bytes: p.Bytes}})
			case "thinking_done":
				if !thinkingStart.IsZero() && thinkingEnd.IsZero() {
					thinkingEnd = time.Now()
				}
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
		}
		var text, reasoning string
		var calls []model.Call
		if selected.UseResponsesAPI {
			text, calls, reasoning, err = client.StreamResponsesWithProgress(ctx, selected.ID, options, messages, tools, onDelta, onUsage, onProgress)
		} else {
			text, calls, reasoning, err = client.StreamWithProgress(ctx, selected.ID, options, messages, tools, onDelta, onUsage, onProgress)
		}
		if thinkingOpen {
			emit(task.Update{ToolName: "thinking", ToolStatus: "completed"})
		}
		if err != nil {
			return &task.Error{Code: "model_error", Message: err.Error()}
		}
		requestEnd := time.Now()
		durationMS := requestEnd.Sub(requestStart).Milliseconds()
		waitEnd := firstAt
		if waitEnd.IsZero() {
			waitEnd = requestEnd
		}
		waitMS := waitEnd.Sub(requestStart).Milliseconds()
		var thinkMS int64
		if !thinkingStart.IsZero() {
			end := thinkingEnd
			if end.IsZero() {
				end = requestEnd
			}
			thinkMS = end.Sub(thinkingStart).Milliseconds()
		}
		replyMS := durationMS - waitMS - thinkMS
		if replyMS < 0 {
			replyMS = 0
		}
		meta := roundMeta{
			DurationMS: durationMS, WaitMS: waitMS, ThinkMS: thinkMS, ReplyMS: replyMS,
			Compactions: roundCompactions, Prunes: roundPrunes,
		}
		usage.record(messages, tools, text, calls, reported, meta, emit)
		if len(calls) == 0 {
			return nil
		}
		var narration any
		if text != "" {
			narration = text
		}
		// 在同一轮工具往返内保留 reasoning_content，防止推理模型在工具返回后丢失前序思考上下文。
		messages = append(messages, model.Message{
			Role:             "assistant",
			Content:          narration,
			ReasoningContent: reasoning,
			Calls:            calls,
		})

		type callOutcome struct {
			msg model.Message
			img *injectedImage
			err error
		}
		outcomes := make([]callOutcome, len(calls))

		isParallelCandidate := func(call model.Call) bool {
			if !isParallelSafeReadTool(call.Function.Name) || !exposed(call.Function.Name, tools) {
				return false
			}
			_, need := needsApproval(input, call.Function)
			return !need
		}

		execOne := func(idx int, call model.Call) {
			name := call.Function.Name
			if !exposed(name, tools) {
				outcomes[idx] = callOutcome{msg: model.Message{Role: "tool", CallID: call.ID, Content: `{"error":"当前任务没有该工具"}`}}
				return
			}
			detail := toolDetail(call.Function)
			emit(task.Update{ToolName: name, ToolStatus: "running", ToolDetail: detail})
			effect := buildToolEffect(input.Project, call.Function)
			if receipt, found := recovery.match(effect); found {
				content, note := effectResult(receipt)
				emit(task.Update{ToolName: name, ToolStatus: "completed", ToolDetail: detail, ToolOutput: note})
				outcomes[idx].msg = model.Message{Role: "tool", CallID: call.ID, Content: content}
				return
			}
			emit(task.Update{Activity: &task.Activity{Phase: "tool", Label: "正在执行工具", Tool: name, Detail: detail}})
			if req, need := needsApproval(input, call.Function); need {
				allowed, approveErr := input.Approve(ctx, *req)
				if approveErr != nil {
					outcomes[idx].err = approveErr
					return
				}
				if !allowed {
					emit(task.Update{ToolName: name, ToolStatus: "failed"})
					outcomes[idx] = callOutcome{msg: model.Message{
						Role:    "tool",
						CallID:  call.ID,
						Content: `{"error":"用户拒绝了本次权限申请，请勿重试相同操作，可告知用户或采用其他方式。"}`,
					}}
					return
				}
			}
			if effect.kind != "" {
				if err := r.saveToolEffect(input.ID, effect, "started", nil); err != nil {
					outcomes[idx].err = err
					return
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
			value, img, stepFile, invokeErr := r.invoke(ctx, input, call.Function, rt, wrappedEmit)
			state := "completed"
			stepOut := ""
			added, removed := 0, 0
			if invokeErr != nil {
				state = "failed"
				stepOut = invokeErr.Error()
				value = map[string]string{"error": invokeErr.Error()}
			} else {
				summaryFile := lastFile
				if stepFile != nil {
					summaryFile = stepFile
				}
				stepOut, added, removed = summarizeStepOutput(name, value, summaryFile, lastCmd)
				if lastCmd != nil && (lastCmd.ExitCode != 0 || lastCmd.TimedOut || lastCmd.Cancelled) {
					state = "failed"
				}
			}
			// 同步记录实际工具结果，供长任务压缩时恢复进度。
			trackMu.Lock()
			switch name {
			case "read_file":
				if invokeErr == nil && detail != "" {
					mem.recordRead(detail)
				}
			case "write_file", "edit_file":
				if invokeErr == nil {
					p := detail
					kind := "modified"
					if lastFile != nil {
						p = lastFile.Path
						kind = lastFile.Change
						if lastFile.Added != nil && lastFile.Removed != nil {
							kind = fmt.Sprintf("%s +%d -%d", lastFile.Change, *lastFile.Added, *lastFile.Removed)
						}
					}
					mem.recordModify(p, kind)
				}
			case "apply_patch":
				if invokeErr == nil {
					if m, ok := value.(map[string]any); ok {
						if list, ok := m["files"].([]map[string]any); ok {
							for _, item := range list {
								p, _ := item["path"].(string)
								act, _ := item["action"].(string)
								addN, _ := item["added"].(int)
								remN, _ := item["removed"].(int)
								if p != "" {
									if act == "deleted" {
										mem.recordModify(p, "deleted")
									} else {
										mem.recordModify(p, fmt.Sprintf("%s +%d -%d", act, addN, remN))
									}
								}
							}
						}
					}
				}
			case "run_command":
				if lastCmd != nil {
					mem.recordCommand(lastCmd)
				}
			}
			trackMu.Unlock()
			emit(task.Update{
				ToolName:    name,
				ToolStatus:  state,
				ToolOutput:  stepOut,
				ToolAdded:   added,
				ToolRemoved: removed,
			})
			encoded, mErr := json.Marshal(value)
			if mErr != nil {
				encoded = []byte(`{"error":"工具结果无法编码"}`)
			}
			if effect.kind != "" {
				receiptState := "finished"
				if invokeErr != nil || (lastCmd != nil && (lastCmd.Cancelled || lastCmd.TimedOut)) {
					receiptState = "uncertain"
				}
				if err := r.saveToolEffect(input.ID, effect, receiptState, recordedEffectResult(string(encoded), lastCmd)); err != nil {
					outcomes[idx].err = err
					return
				}
			}
			outcomes[idx] = callOutcome{
				msg: model.Message{Role: "tool", CallID: call.ID, Content: string(encoded)},
				img: img,
			}
		}

		// 按依赖分段调度：连续的免审批只读工具子段自动并发执行，写操作/命令/审批项保持严格原顺序（避免读写混合轮次全部退化为串行，同时保证读-写-读顺序安全）。
		for i := 0; i < len(calls); {
			if err := ctx.Err(); err != nil {
				return err
			}
			if isParallelCandidate(calls[i]) {
				end := i + 1
				for end < len(calls) && isParallelCandidate(calls[end]) {
					end++
				}
				if end-i >= 2 {
					var wg sync.WaitGroup
					for idx := i; idx < end; idx++ {
						wg.Add(1)
						go func(pos int, c model.Call) {
							defer wg.Done()
							execOne(pos, c)
						}(idx, calls[idx])
					}
					wg.Wait()
					if err := ctx.Err(); err != nil {
						return err
					}
					for idx := i; idx < end; idx++ {
						if outcomes[idx].err != nil {
							return outcomes[idx].err
						}
					}
					lastCallSig = ""
					repeatCount = 0
					i = end
					continue
				}
			}

			call := calls[i]
			sig := call.Function.Name + "\x00" + call.Function.Arguments
			if sig == lastCallSig {
				repeatCount++
			} else {
				lastCallSig = sig
				repeatCount = 1
			}
			execOne(i, call)
			if outcomes[i].err != nil {
				return outcomes[i].err
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			if repeatCount >= 3 {
				if content, ok := outcomes[i].msg.Content.(string); ok {
					outcomes[i].msg.Content = content + "\n（提示：你已连续多次执行完全相同的工具调用，建议基于已有结果继续下一步或直接回复用户。）"
				}
			}
			i++
		}

		var visualParts []model.Part
		for _, out := range outcomes {
			if out.err != nil {
				return out.err
			}
			if out.msg.Role != "" {
				messages = append(messages, out.msg)
			}
			if out.img != nil && selected.SupportsImage {
				visualParts = append(visualParts,
					model.Part{Type: "text", Text: "以下是工具读取/截取的视觉画面：" + out.img.Path},
					model.Part{Type: "image_url", ImageURL: &model.ImageURL{URL: out.img.DataURL}},
				)
			}
		}
		if len(visualParts) > 0 {
			messages = append(messages, model.Message{Role: "user", Content: visualParts})
		}
	}
}

func isParallelSafeReadTool(name string) bool {
	switch name {
	case "list_dir", "read_file", "grep_search", "find_files", "read_image", "web_search", "git_status", "git_diff", "explore_codebase":
		return true
	default:
		return false
	}
}

// compactStaleToolResults 保留为兼容入口，默认按温和阈值精简超长早期工具输出。
func compactStaleToolResults(messages []model.Message, keepRecent int) {
	trimOversizedToolMessages(messages, keepRecent, staleToolMaxRunes)
}

func toolDetail(call model.Function) string {
	// 只保留用户定位步骤所需的摘要，文件内容与命令参数仍由对应功能展示。
	var args struct {
		Path       string
		Query      string
		Pattern    string
		Command    string
		Purpose    string
		Question   string
		Operations []struct {
			Action string
			Path   string
		}
	}
	if err := json.Unmarshal([]byte(call.Arguments), &args); err != nil {
		return ""
	}
	var detail string
	switch call.Name {
	case "list_dir", "read_file", "write_file", "edit_file", "read_image", "preview_screenshot":
		detail = args.Path
	case "apply_patch":
		if len(args.Operations) > 0 {
			paths := make([]string, 0, min(len(args.Operations), 4))
			for _, op := range args.Operations[:min(len(args.Operations), 4)] {
				if op.Path != "" {
					paths = append(paths, filepath.Base(op.Path))
				}
			}
			detail = fmt.Sprintf("%d 个文件 · %s", len(args.Operations), strings.Join(paths, ", "))
		}
	case "explore_codebase":
		detail = args.Question
		if args.Path != "" && args.Path != "." {
			detail += " · " + args.Path
		}
	case "git_status":
		detail = args.Path
		if detail == "" {
			detail = "."
		}
	case "git_diff":
		detail = args.Path
		if detail == "" {
			detail = "全部改动"
		}
	case "grep_search", "find_files":
		detail = args.Pattern
		if args.Path != "" && args.Path != "." {
			detail += " · " + args.Path
		}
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
	case "write_file", "edit_file":
		if file == nil {
			return "", 0, 0
		}
		if file.Added == nil || file.Removed == nil {
			return clip(file.Diff, 2400), 0, 0
		}
		return clip(file.Diff, 2400), *file.Added, *file.Removed
	case "apply_patch":
		if m, ok := value.(map[string]any); ok {
			addN, _ := m["totalAdded"].(int)
			remN, _ := m["totalRemoved"].(int)
			var lines []string
			if list, ok := m["files"].([]map[string]any); ok {
				for _, item := range list {
					p, _ := item["path"].(string)
					act, _ := item["action"].(string)
					a, _ := item["added"].(int)
					r, _ := item["removed"].(int)
					if act == "deleted" {
						lines = append(lines, "删除 "+p)
					} else {
						lines = append(lines, fmt.Sprintf("%s %s (+%d -%d)", act, p, a, r))
					}
				}
			}
			return clip(strings.Join(lines, "\n"), 2200), addN, remN
		}
	case "explore_codebase":
		if m, ok := value.(map[string]any); ok {
			rounds, _ := m["rounds"].(int)
			summary, _ := m["summary"].(string)
			files, _ := m["filesRead"].([]string)
			header := fmt.Sprintf("探索 %d 轮 · 阅读 %d 个文件", rounds, len(files))
			if strings.TrimSpace(summary) != "" {
				return clip(header+"\n"+summary, 2400), 0, 0
			}
			return header, 0, 0
		}
	case "grep_search":
		if m, ok := value.(map[string]any); ok {
			if list, ok := m["matches"].([]string); ok && len(list) > 0 {
				return clip(strings.Join(list, "\n"), 2200), 0, 0
			}
			return "未找到匹配项", 0, 0
		}
	case "find_files":
		if m, ok := value.(map[string]any); ok {
			if list, ok := m["files"].([]string); ok && len(list) > 0 {
				return clip(strings.Join(list, "\n"), 2000), 0, 0
			}
			return "未找到匹配文件", 0, 0
		}
	case "read_image", "preview_screenshot":
		if m, ok := value.(map[string]any); ok {
			if w, okW := m["width"]; okW {
				return fmt.Sprintf("%vx%v · %v · %v 字节", w, m["height"], m["mediaType"], m["sizeBytes"]), 0, 0
			}
			return fmt.Sprintf("%v · %v 字节", m["mediaType"], m["sizeBytes"]), 0, 0
		}
	case "git_status":
		if m, ok := value.(map[string]any); ok {
			if isRepo, _ := m["isGitRepo"].(bool); !isRepo {
				return "非 Git 仓库", 0, 0
			}
			var lines []string
			if br, _ := m["branch"].(string); br != "" {
				lines = append(lines, "分支："+br)
			}
			if dirty, ok := m["dirtyFiles"].([]string); ok && len(dirty) > 0 {
				lines = append(lines, strings.Join(dirty[:min(len(dirty), 20)], "\n"))
			} else {
				lines = append(lines, "工作区干净")
			}
			if stat, _ := m["diffStat"].(string); stat != "" {
				lines = append(lines, stat)
			}
			return clip(strings.Join(lines, "\n"), 2200), 0, 0
		}
	case "git_diff":
		if m, ok := value.(map[string]any); ok {
			if diff, _ := m["diff"].(string); strings.TrimSpace(diff) != "" {
				return clip(diff, 2400), 0, 0
			}
			return "无差异", 0, 0
		}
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
	case "list_dir", "read_file", "grep_search", "find_files", "read_image", "git_status", "git_diff", "preview_screenshot", "explore_codebase":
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

func (r *Runner) tools(input task.RunInput, canSearch, supportsImage bool) []model.Tool {
	var tools []model.Tool
	if canSearch {
		tools = append(tools, definition("web_search", "使用公开关键词联网查找网页，引用返回的来源。", "query"))
	}
	tools = append(tools,
		findFilesTool(),
		grepSearchTool(),
		definition("list_dir", "列出本机目录内容。支持当前工作目录的相对路径（根目录为 .）、~ 或绝对路径。", "path"),
		readFileTool(),
		gitStatusTool(),
		gitDiffTool(),
		exploreCodebaseTool(),
	)
	if supportsImage {
		tools = append(tools, readImageTool(), previewScreenshotTool())
	}
	if !input.PlanOnly {
		tools = append(tools,
			editFileTool(),
			applyPatchTool(),
			definition("write_file", "新建文件或整文件覆写本机文本文件（自动创建父目录）。修改已有代码优先使用 edit_file 或 apply_patch。", "path", "text"),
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

type invokeRuntime struct {
	client    *model.Client
	selected  settings.Model
	options   model.StreamOptions
	searcher  *search.Client
	baselines map[string]localFileBaseline
	baseMu    *sync.Mutex
}

func (r *Runner) invoke(
	ctx context.Context,
	input task.RunInput,
	call model.Function,
	rt *invokeRuntime,
	emit func(task.Update),
) (any, *injectedImage, *task.FileResult, error) {
	if rt == nil {
		rt = &invokeRuntime{}
	}
	if call.Name == "run_command" {
		res, err := r.runCommand(ctx, input, call.Arguments, emit)
		return res, nil, nil, err
	}
	var args struct {
		Path          string           `json:"path"`
		Text          *string          `json:"text"`
		OldText       string           `json:"oldText"`
		NewText       string           `json:"newText"`
		ReplaceAll    bool             `json:"replaceAll"`
		Edits         []fileEditHunk   `json:"edits"`
		Operations    []patchOperation `json:"operations"`
		StartLine     int              `json:"startLine"`
		EndLine       int              `json:"endLine"`
		Pattern       string           `json:"pattern"`
		Glob          string           `json:"glob"`
		CaseSensitive bool             `json:"caseSensitive"`
		ContextLines  int              `json:"contextLines"`
		Query         string           `json:"query"`
		Question      string           `json:"question"`
		Staged        bool             `json:"staged"`
		Width         int              `json:"width"`
		Height        int              `json:"height"`
		WaitMs        int              `json:"waitMs"`
	}
	if err := json.Unmarshal([]byte(call.Arguments), &args); err != nil {
		return nil, nil, nil, errors.New("工具参数无效")
	}
	if call.Name == "web_search" {
		results, err := rt.searcher.Search(ctx, args.Query)
		if err != nil {
			return nil, nil, nil, err
		}
		for _, result := range results {
			emit(task.Update{Source: &task.Source{Title: result.Title, URL: result.URL}})
		}
		return results, nil, nil, nil
	}
	if call.Name == "preview_screenshot" {
		if !rt.selected.SupportsImage {
			return nil, nil, nil, errors.New("当前模型不支持视觉图片输入")
		}
		meta, img, err := runPreviewScreenshot(ctx, input.Project, args.Path, args.Width, args.Height, args.WaitMs)
		return meta, img, nil, err
	}
	if call.Name == "explore_codebase" {
		res, err := runExploreSubagent(ctx, rt.client, rt.selected, rt.options, input.Project, args.Question, args.Path, emit)
		return res, nil, nil, err
	}
	if call.Name == "apply_patch" {
		res, err := r.runApplyPatch(ctx, input, args.Operations, rt.baselines, rt.baseMu, emit)
		return res, nil, nil, err
	}
	if call.Name == "git_diff" {
		baseDir := ""
		if input.Project != nil {
			baseDir = input.Project.Path
		}
		if baseDir == "" {
			return nil, nil, nil, errors.New("当前任务缺少工作目录")
		}
		res, err := runGitDiff(ctx, baseDir, args.Path, args.Staged)
		return res, nil, nil, err
	}

	target, err := resolveLocalPath(input.Project, args.Path)
	if err != nil {
		return nil, nil, nil, err
	}
	switch call.Name {
	case "list_dir":
		entries, err := listLocalDir(target)
		return entries, nil, nil, err
	case "read_file":
		res, err := readLocalFileNumbered(target, args.StartLine, args.EndLine)
		if err != nil {
			return nil, nil, nil, err
		}
		res["path"] = args.Path
		return res, nil, nil, nil
	case "grep_search":
		res, err := runGrepSearchWithContext(ctx, target, args.Pattern, args.Glob, args.CaseSensitive, args.ContextLines)
		return res, nil, nil, err
	case "find_files":
		res, err := runFindFiles(ctx, target, args.Pattern)
		return res, nil, nil, err
	case "git_status":
		res, err := runGitStatus(ctx, target)
		return res, nil, nil, err
	case "read_image":
		if !rt.selected.SupportsImage {
			return nil, nil, nil, errors.New("当前模型不支持视觉图片输入")
		}
		meta, img, err := readLocalImage(target, args.Path)
		return meta, img, nil, err
	case "edit_file":
		res, stepFile, err := r.applyEditFileBatch(
			ctx, input, args.Path, target, args.OldText, args.NewText, args.ReplaceAll, args.Edits, rt.baselines, rt.baseMu, emit,
		)
		return res, nil, stepFile, err
	case "write_file":
		if args.Text == nil {
			return nil, nil, nil, errors.New("写入参数缺少 text")
		}
		change, stepFile, err := r.writeWithJournalFallback(ctx, input, args.Path, target, *args.Text, rt.baselines, rt.baseMu, emit)
		if err != nil {
			return nil, nil, nil, err
		}
		return map[string]string{"path": change.Path, "change": change.Kind}, nil, stepFile, nil
	default:
		return nil, nil, nil, errors.New("未知工具")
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
