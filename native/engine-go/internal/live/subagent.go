// 只读代码探索子 Agent：在上下文隔离、并发限流与心跳卡死检测下多轮检索代码并汇总结论回传主 Agent。
package live

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/settings"
	"xingzhou-agent/native/engine-go/internal/task"
)

const (
	maxSubagentRounds      = 8
	maxSubagentResultRunes = 10000
	maxConcurrentSubagents = 3
)

// 卡死检测参数（包级变量便于单测缩短验证时间）：
// 不设硬性总时长上限，只要模型流持续输出或工具在推进就不会误杀；仅在连续无活动时判定卡死。
var (
	subagentIdleTimeout  = 90 * time.Second
	subagentToolTimeout  = 30 * time.Second
	subagentWatchdogTick = 2 * time.Second
)

// 全局只读探索子 Agent 并发信号量，防止模型单轮派发过多子 Agent 触发上游 429 限流。
var subagentSem = make(chan struct{}, maxConcurrentSubagents)

// exploreCodebaseTool 构造 explore_codebase 只读探索工具的 JSON Schema 声明。
func exploreCodebaseTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "explore_codebase",
			Description: "启动一个上下文隔离的只读代码探索子 Agent，在独立上下文中并发检索并通读多个文件，仅将高密度结构化结论（精确路径、行号、核心类型/函数定义与调用链）回传主 Agent，避免海量读文件撑爆主上下文。适合跨多模块架构摸底或追踪复杂调用链；已知目标文件时请直接调用 grep_search / read_file。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"question": map[string]string{"type": "string", "description": "要查清的明确代码问题与希望返回的要点"},
					"path":     map[string]string{"type": "string", "description": "可选限定探索的子目录路径，默认 ."},
				},
				"required":             []string{"question"},
				"additionalProperties": false,
			},
		},
	}
}

// chooseSubagentOptions 为子 Agent 适度下调过高推理强度，兼顾探索速度与成本。
func chooseSubagentOptions(selected settings.Model, parent model.StreamOptions) model.StreamOptions {
	opts := parent
	switch opts.ReasoningEffort {
	case "high", "xhigh", "max":
		if len(selected.ReasoningLevels) == 0 {
			opts.ReasoningEffort = "low"
		} else if slices.Contains(selected.ReasoningLevels, "low") {
			opts.ReasoningEffort = "low"
		} else if slices.Contains(selected.ReasoningLevels, "medium") {
			opts.ReasoningEffort = "medium"
		}
	}
	return opts
}

// startStallWatchdog 监听子 Agent 活动心跳；仅当连续 idleTimeout 无任何流输出或工具进展时判定卡死并取消子上下文。
func startStallWatchdog(parent context.Context, idleTimeout, tick time.Duration) (context.Context, func(), *atomic.Bool, func()) {
	subCtx, cancel := context.WithCancel(parent)
	var lastActive atomic.Int64
	lastActive.Store(time.Now().UnixNano())
	var stalled atomic.Bool
	touch := func() {
		lastActive.Store(time.Now().UnixNano())
	}
	if idleTimeout <= 0 {
		return subCtx, touch, &stalled, cancel
	}
	if tick <= 0 || tick > idleTimeout/2 {
		tick = max(10*time.Millisecond, idleTimeout/4)
	}
	done := make(chan struct{})
	go func() {
		ticker := time.NewTicker(tick)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-subCtx.Done():
				return
			case <-ticker.C:
				if time.Since(time.Unix(0, lastActive.Load())) >= idleTimeout {
					stalled.Store(true)
					cancel()
					return
				}
			}
		}
	}()
	stop := func() {
		close(done)
		cancel()
	}
	return subCtx, touch, &stalled, stop
}

// runExploreSubagent 在独立上下文、并发限流与心跳卡死检测下运行多轮只读检索子 Agent，汇总精炼结论回传主模型。
func runExploreSubagent(
	ctx context.Context,
	client *model.Client,
	selected settings.Model,
	parentOptions model.StreamOptions,
	project *task.Project,
	question, rawPath string,
	emit func(task.Update),
) (map[string]any, error) {
	q := strings.TrimSpace(question)
	if q == "" {
		return nil, errors.New("question 不能为空")
	}
	if client == nil {
		return nil, errors.New("子 Agent 缺少可用模型客户端")
	}
	rootDir, err := resolveLocalPath(project, rawPath)
	if err != nil {
		return nil, err
	}
	subProject := &task.Project{Path: rootDir}

	// 排队等待并发槽位时不扣活动计时，仅响应用户手动停止（父 ctx 取消）。
	select {
	case subagentSem <- struct{}{}:
		defer func() { <-subagentSem }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	subCtx, touch, stalled, stopWatchdog := startStallWatchdog(ctx, subagentIdleTimeout, subagentWatchdogTick)
	defer stopWatchdog()

	subTools := []model.Tool{
		findFilesTool(),
		grepSearchTool(),
		definition("list_dir", "列出目录内容（相对路径基于当前探索根目录）。", "path"),
		readFileTool(),
		gitStatusTool(),
		gitDiffTool(),
	}

	sysPrompt := fmt.Sprintf(
		"你是行舟内置的只读代码探索子 Agent，当前探索根目录：`%s`。\n"+
			"职责：用并行只读工具（优先 `grep_search` 带 `contextLines` 与 `find_files`，再按需分段 `read_file`）迅速查清主 Agent 提出的问题，并输出紧凑、高信噪比的结构化工程结论。\n"+
			"输出要求：\n"+
			"1. 直接列出关键结论、精确文件路径与行号（`path:line`）、核心结构体/函数签名与调用链。\n"+
			"2. 只陈述实际读到的代码事实，不要猜测，不要写大段修改代码，总轮次控制在 3-6 轮内迅速收敛。",
		rootDir,
	)

	messages := []model.Message{
		{Role: "system", Content: sysPrompt},
		{Role: "user", Content: q},
	}
	subOpts := chooseSubagentOptions(selected, parentOptions)

	var filesRead []string
	seenRead := make(map[string]bool)
	var readMu sync.Mutex
	recordRead := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		readMu.Lock()
		if !seenRead[p] {
			seenRead[p] = true
			filesRead = append(filesRead, p)
		}
		readMu.Unlock()
	}

	var finalAnswer string
	roundsUsed := 0
	onDelta := func(string) { touch() }
	onUsage := func(model.Usage) { touch() }
	onProgress := func(model.StreamProgress) { touch() }

	for round := 0; round < maxSubagentRounds; round++ {
		if err := subCtx.Err(); err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			break
		}
		touch()
		roundsUsed = round + 1
		emit(task.Update{Activity: &task.Activity{
			Phase:  "tool",
			Label:  "子 Agent 探索代码库",
			Tool:   "explore_codebase",
			Detail: fmt.Sprintf("第 %d 轮 · %s", roundsUsed, clipRunes(q, 48)),
		}})

		var text, reasoning string
		var calls []model.Call
		if selected.UseResponsesAPI {
			text, calls, reasoning, err = client.StreamResponsesWithProgress(subCtx, selected.ID, subOpts, messages, subTools, onDelta, onUsage, onProgress)
		} else {
			text, calls, reasoning, err = client.StreamWithProgress(subCtx, selected.ID, subOpts, messages, subTools, onDelta, onUsage, onProgress)
		}
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if stalled.Load() {
				if len(filesRead) > 0 {
					finalAnswer = fmt.Sprintf("探索子 Agent 连续无响应（判定为卡死已自动中止），此前已查阅 %d 个文件：%s。请基于以上路径直接核实。",
						len(filesRead), strings.Join(filesRead, ", "))
					break
				}
				return nil, errors.New("探索子 Agent 连续无响应，判定为卡死已中止")
			}
			return nil, fmt.Errorf("探索子 Agent 执行失败: %w", err)
		}
		touch()
		if strings.TrimSpace(text) != "" {
			finalAnswer = strings.TrimSpace(text)
		}
		if len(calls) == 0 {
			break
		}
		var narration any
		if text != "" {
			narration = text
		}
		messages = append(messages, model.Message{
			Role:             "assistant",
			Content:          narration,
			ReasoningContent: reasoning,
			Calls:            calls,
		})

		results := make([]model.Message, len(calls))
		var wg sync.WaitGroup
		for i, c := range calls {
			wg.Add(1)
			go func(idx int, call model.Call) {
				defer wg.Done()
				touch()
				toolCtx, cancelTool := context.WithTimeout(subCtx, subagentToolTimeout)
				resVal, execErr := invokeReadOnlySubagentTool(toolCtx, subProject, call.Function, recordRead)
				cancelTool()
				touch()
				if execErr != nil {
					resVal = map[string]string{"error": execErr.Error()}
				}
				encoded, mErr := json.Marshal(resVal)
				if mErr != nil {
					encoded = []byte(`{"error":"工具结果编码失败"}`)
				}
				results[idx] = model.Message{Role: "tool", CallID: call.ID, Content: string(encoded)}
			}(i, c)
		}
		wg.Wait()
		touch()
		messages = append(messages, results...)

		// 临近上限前提醒子 Agent 收敛汇报
		if round == maxSubagentRounds-2 {
			messages = append(messages, model.Message{
				Role:    "user",
				Content: "请立即汇总已查到的文件路径、行号与核心结论，不要再发起新的工具调用。",
			})
		}
	}

	if stalled.Load() {
		if len(filesRead) > 0 {
			finalAnswer = fmt.Sprintf("探索子 Agent 连续无响应（判定为卡死已自动中止），此前已查阅 %d 个文件：%s。请基于以上路径直接核实。",
				len(filesRead), strings.Join(filesRead, ", "))
		} else {
			return nil, errors.New("探索子 Agent 连续无响应，判定为卡死已中止")
		}
	} else if finalAnswer == "" {
		finalAnswer = "探索子 Agent 已达到探索轮次上限，尚未产出文字结论，请改用 grep_search / read_file 直接查阅。"
	}
	return map[string]any{
		"summary":   clipRunes(finalAnswer, maxSubagentResultRunes),
		"rounds":    roundsUsed,
		"filesRead": filesRead,
	}, nil
}

// invokeReadOnlySubagentTool 在子 Agent 内执行白名单限制的只读代码检索与 Git 查询工具。
func invokeReadOnlySubagentTool(ctx context.Context, project *task.Project, call model.Function, onRead func(string)) (any, error) {
	var args struct {
		Path          string `json:"path"`
		StartLine     int    `json:"startLine"`
		EndLine       int    `json:"endLine"`
		Pattern       string `json:"pattern"`
		Glob          string `json:"glob"`
		CaseSensitive bool   `json:"caseSensitive"`
		ContextLines  int    `json:"contextLines"`
		Staged        bool   `json:"staged"`
	}
	if err := json.Unmarshal([]byte(call.Arguments), &args); err != nil {
		return nil, errors.New("工具参数无效")
	}
	if call.Name == "git_diff" {
		if strings.TrimSpace(args.Path) != "" && strings.TrimSpace(args.Path) != "." {
			diffTarget, err := resolveLocalPath(project, args.Path)
			if err != nil || !isInsideDir(project.Path, diffTarget) {
				return nil, errors.New("只读子 Agent 不允许访问探索目录之外的路径")
			}
		}
		return runGitDiff(ctx, project.Path, args.Path, args.Staged)
	}
	target, err := resolveLocalPath(project, args.Path)
	if err != nil {
		return nil, err
	}
	if !isInsideDir(project.Path, target) {
		return nil, errors.New("只读子 Agent 不允许访问探索目录之外的路径")
	}
	if call.Name != "git_status" && isSensitivePath(target) {
		return nil, errors.New("只读子 Agent 不允许访问敏感文件或目录")
	}
	switch call.Name {
	case "list_dir":
		return listProjectDir(project, target)
	case "read_file":
		res, err := readProjectFile(project, target, args.Path, args.StartLine, args.EndLine)
		if err != nil {
			return nil, err
		}
		if onRead != nil {
			onRead(args.Path)
		}
		return res, nil
	case "grep_search":
		return runGrepSearchInProject(ctx, project, target, args.Pattern, args.Glob, args.CaseSensitive, args.ContextLines)
	case "find_files":
		return runFindFiles(ctx, target, args.Pattern)
	case "git_status":
		return runGitStatus(ctx, target)
	default:
		return nil, errors.New("只读子 Agent 不允许调用该工具")
	}
}
