// Package live 实现真实模型与本地 CLI 的任务运行器，编排流式对话、工具循环、MCP、上下文压缩与故障回退。
package live

import (
	"context"

	"fmt"
	"strings"
	"sync"
	"time"
	"xingzhou-agent/native/engine-go/internal/agentcli"
	"xingzhou-agent/native/engine-go/internal/computer"
	"xingzhou-agent/native/engine-go/internal/geminidock"
	"xingzhou-agent/native/engine-go/internal/mcp"
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/settings"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

const (
	// 单次读取文本文件直接返回的上限（超出时返回前段摘要而非报错拒绝）
	directReadMaxBytes = 512 * 1024
	// 历史工具结果精简参数：保留最近 4 条工具输出完整内容，更早的大输出自动精简以省 token
	keepRecentToolMessages = 4
	staleToolMaxRunes      = 1600
)

// Runner 封装真实任务执行所需的设置存储、工作区撤销日志与持久化数据库句柄。
type Runner struct {
	settings *settings.Store
	files    *workspace.Manager
	profile  string
	db       *storage.DB
}

// New 初始化真实任务运行器，加载全局配置并绑定工作区文件管理器。
func New(db *storage.DB) (*Runner, error) {
	config, err := settings.New(db)
	if err != nil {
		return nil, err
	}
	return &Runner{settings: config, files: workspace.New(db), profile: db.ProfileDir(), db: db}, nil
}

// Settings 返回运行器持有的全局配置存储。
func (r *Runner) Settings() *settings.Store { return r.settings }

// WorkspaceRoot 返回设置中配置的默认保存根目录；空字符串代表内置聊天工作区。
func (r *Runner) WorkspaceRoot() string { return r.settings.WorkspaceRoot() }

// WorkspaceFiles 返回带撤销日志的项目工作区文件管理器。
func (r *Runner) WorkspaceFiles() *workspace.Manager { return r.files }

// Models 返回当前全部可用模型列表（含提供商、环境变量及本地 CLI 模型）。
func (r *Runner) Models() []task.Model { return r.settings.Models() }

// SearchEnabled 报告联网搜索功能当前是否已启用且配置可用。
func (r *Runner) SearchEnabled() bool {
	client, err := r.settings.SearchClient()
	return err == nil && client != nil
}

// Validate 校验真实模式下任务启动前提：至少已配置一个模型且场景为 reply。
func (r *Runner) Validate(scenario string, _ *string) error {
	if len(r.Models()) == 0 {
		return &task.Error{Code: "model_not_configured", Message: "请先配置真实模型。"}
	}
	if scenario != "reply" {
		return &task.Error{Code: "invalid_params", Message: "模拟场景只能在 mock 模式使用。"}
	}
	return nil
}

// ResolveProject 解析并校验用户选择的项目目录，返回规范路径与目录标识键。
func (r *Runner) ResolveProject(path string) (string, string, error) {
	canonical, key, err := workspace.Resolve(path)
	if err != nil {
		return "", "", &task.Error{Code: "workspace_error", Message: "项目目录不存在或无法访问。"}
	}
	return canonical, key, nil
}

// CanUndo 查询指定任务的文件操作是否处于可撤销状态。
func (r *Runner) CanUndo(id string) (string, error) {
	state, err := r.files.UndoState(id)
	if err != nil {
		return "", &task.Error{Code: "storage_error", Message: "无法读取撤销记录。"}
	}
	return state, nil
}

// Undo 校验撤销状态并回滚指定任务对项目文件产生的修改。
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

// Run 执行一次完整的模型或本地 CLI 任务，循环驱动流式生成、工具调用、备用回退与追加指令处理。
func (r *Runner) Run(ctx context.Context, input task.RunInput, emit func(task.Update)) error {
	if input.ModelID == geminidock.ModelID {
		return geminidock.Run(ctx, input, emit)
	}
	if cfg, selected, ok := r.settings.CLIModel(input.ModelID); ok {
		if input.Project == nil {
			return &task.Error{Code: "invalid_params", Message: "本地 CLI 需绑定项目后运行。"}
		}
		if len(input.Recovery) > 0 {
			return &task.Error{Code: "unsupported", Message: "本地 CLI 的操作无法逐项恢复，请发送一条新指令，让 Bot 按项目当前状态继续。"}
		}
		return agentcli.Run(ctx, cfg, selected, input, emit)
	}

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
	cfg, err := r.settings.Agent()
	if err != nil {
		return err
	}
	memoryScopePath := ""
	if input.Project != nil {
		memoryScopePath = input.Project.Path
	}
	systemPrompt := buildSystemPromptFull(ctx, input, selected.SupportsImage, renderSoul(input, cfg), r.memoryPromptText(memoryScopePath), computerAccessFrom(cfg))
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
	var tools []model.Tool
	var external mcp.Session
	defer external.Close()
	if !input.DisableTools {
		tools = r.toolsFor(input, searcher != nil, selected.SupportsImage, computerAccessFrom(cfg))
		for _, srv := range cfg.Servers {
			if !srv.Enabled || input.PlanOnly {
				continue
			}
			if err := external.Connect(ctx, srv, input.Project.Path); err != nil {
				emit(task.Update{ToolName: "mcp_" + srv.Name, ToolStatus: "failed", ToolOutput: err.Error()})
			}
		}
		tools = append(tools, external.Tools...)
	}

	options := model.StreamOptions{ReasoningEffort: selected.ReasoningEffort, MaxOutputTokens: selected.MaxOutputTokens}
	if input.ReasoningEffort != "" {
		options.ReasoningEffort = input.ReasoningEffort
	}
	usage := usageTracker{value: task.Usage{ContextWindow: selected.ContextWindow}}
	mem := newWorkingMemory()
	turnStart := len(messages) - 1
	localBaselines := make(map[string]localFileBaseline)
	var baseMu sync.Mutex
	rt := &invokeRuntime{
		external:           external.ByName,
		client:             client,
		selected:           selected,
		options:            options,
		searcher:           searcher,
		baselines:          localBaselines,
		baseMu:             &baseMu,
		blockedApps:        cfg.BlockedApps,
		snapshots:          &computer.SnapshotStore{},
		browserEvalEnabled: cfg.AllowBrowserEval(),
		access:             computerAccessFrom(cfg),
	}

	if cfg.Helper != "" {
		if helper, e := r.route(cfg.Helper); e == nil {
			rt.helper = &helper
			if len(input.Turns) == 1 && input.Title != nil && input.Turns[0].Text != "" {
				go func() {
					title := helper.summarize(ctx, "为这条用户请求生成 16 字以内的简短中文标题。仅输出标题。", clipRunes(input.Turns[0].Text, 600))
					if title != "" {
						input.Title(clipRunes(title, 24))
					}
				}()
			}
			if len(input.Turns) > 0 {
				turn := input.Turns[0]
				if strings.HasPrefix(turn.Text, "[早期对话工作记忆摘要") {
					if text := helper.summarize(ctx, "提炼早期对话目标、用户偏好和未完成事项。保留文件路径。", turn.Text); text != "" {
						messages[1].Content = "[早期对话摘要] " + text
					}
				}
			}
		}
	}
	batch := toolBatch{runner: r, input: input, runtime: rt, emit: emit, memory: mem, recovery: recovery}

	// 不设固定工具往返轮次上限，直到模型完成任务或用户手动点击停止。
	for round := 0; ; round++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		if input.Steering != nil {
			for _, item := range input.Steering(false) {
				messages = append(messages, model.Message{Role: "user", Content: item})
			}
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
		current := route{client, selected, options}
		text, calls, reasoning, err = current.stream(ctx, messages, tools, onDelta, onUsage, onProgress)
		if input.BotName == "" && model.CanFallback(err) && cfg.Fallback != "" && cfg.Fallback != input.ModelID {
			backup, loadErr := r.route(cfg.Fallback)
			if loadErr == nil && (backup.selected.SupportsImage || !hasPictures(messages)) {
				cfg.Fallback = ""
				emit(task.Update{Activity: &task.Activity{Phase: "waiting", Label: "切换备用模型 " + backup.selected.Name}})
				client, selected, options = backup.client, backup.selected, backup.options
				rt.client, rt.selected, rt.options = client, selected, options
				tools = append(r.toolsFor(input, searcher != nil, selected.SupportsImage, computerAccessFrom(cfg)), external.Tools...)
				usage.value.ContextWindow = selected.ContextWindow
				messages, turnStart = compactConversation(messages, tools, selected.ContextWindow, turnStart, mem)
				text, calls, reasoning, err = backup.stream(ctx, messages, tools, onDelta, onUsage, onProgress)
			}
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
			if input.Steering == nil {
				return nil
			}
			items := input.Steering(true)
			if len(items) == 0 {
				return nil
			}
			messages = append(messages, model.Message{Role: "assistant", Content: text, ReasoningContent: reasoning},
				model.Message{Role: "user", Content: strings.Join(items, "\n")})
			emit(task.Update{Text: "\n\n"})
			continue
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

		outcomes, err := batch.execute(ctx, tools, calls)
		if err != nil {
			return err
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
