// computer_agent.go 提供 computer_use 委托工具：用独立上下文的多轮视觉/无障碍子 Agent 执行电脑操控任务并汇总汇报。
package live

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"xingzhou-agent/native/engine-go/internal/computer"
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
)

const (
	computerSubagentDefaultSteps = 12
	computerSubagentMaxSteps     = 20
	computerSubagentResultRunes  = 4000
)

// computerAgentSem 限制同一时间仅运行一个电脑操控子任务，避免多个会话争抢真实鼠标键盘。
var computerAgentSem = make(chan struct{}, 1)

// computerUseTool 构造 computer_use 电脑操控子任务工具的 JSON Schema 声明。
func computerUseTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "computer_use",
			Description: "启动上下文隔离的电脑操控子 Agent：根据自然语言目标自动完成多步桌面应用或浏览器操作（观察界面、截图定位、点击/输入/快捷键并逐步验证），只把最终结果摘要回传主模型。适合「打开某应用搜索/填写/设置」等多步桌面或网页任务；单步精准操作可直接调用 desktop_inspect / desktop_action / browser_control。运行期间右下角会显示实时画面与停止按钮。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"goal":     map[string]string{"type": "string", "description": "要完成的电脑操作目标：写清目标应用、操作意图和成功标准"},
					"app":      map[string]string{"type": "string", "description": "可选目标应用名或 BundleID（如 Safari、Finder、微信）；留空由子 Agent 先查看当前前台窗口"},
					"maxSteps": map[string]any{"type": "integer", "description": "最多执行的关键操作步骤数（默认 12，上限 20）"},
				},
				"required":             []string{"goal"},
				"additionalProperties": false,
			},
		},
	}
}

// buildComputerSubagentPrompt 生成电脑操控子 Agent 的系统提示，约束其先看再动、逐步验证并安全停手。
func buildComputerSubagentPrompt(goal, app string, maxSteps int, supportsImage bool, access computerAccess) string {
	var b strings.Builder
	b.WriteString("你是行舟内置的电脑操控子 Agent，运行在用户本机 macOS 上，通过桌面无障碍与截屏工具完成主 Agent 委托的操作目标。\n")
	b.WriteString("目标：" + goal + "\n")
	if app != "" {
		b.WriteString("目标应用提示：" + app + "\n")
	}
	b.WriteString("工作方法：\n")
	b.WriteString("1. 每次操作前先观察：桌面应用优先调用 desktop_inspect 查看窗口和控件树（视觉模型可传 annotateScreenshot:true 同时拿到带编号红框截图），必要时调用 desktop_screenshot；网页任务优先使用 browser_control 的 snapshot/click/fill/press。\n")
	b.WriteString("2. 优先使用 desktop_inspect 返回的 elementId 或 browser_control snapshot 的 ref 点击/输入，不要盲猜坐标；每次只做一个关键动作，动作后重新观察确认界面变化。\n")
	b.WriteString("3. 若连续两次同一操作失败、目标窗口不存在或被黑名单拦截，停止重试并如实汇报障碍；不要假装已完成或编造界面状态。\n")
	b.WriteString("4. 遇到支付、转账、删除重要数据、发送正式消息、修改系统安全设置或输入密码等高风险动作，不要自行执行，停止并汇报需要用户确认。\n")
	if !supportsImage {
		b.WriteString("5. 当前模型不支持图片输入，不能调用 desktop_screenshot；请仅依赖 desktop_inspect 的控件树与 elementId 操作。\n")
	} else {
		b.WriteString("5. 不要重复截取完全相同的画面；动作后的观察优先用 desktop_inspect 或一次必要截图。\n")
	}
	if !access.action {
		b.WriteString("当前未开启桌面键鼠操控，只能使用只读巡检；如任务需要点击/输入，请直接汇报需要用户开启该能力。\n")
	}
	b.WriteString(fmt.Sprintf("步骤预算：最多执行 %d 个关键操作步骤。完成后用简洁中文总结：执行了哪些操作、最终界面状态与结果、仍未完成或需要用户处理的事项。\n", maxSteps))
	return b.String()
}

// computerSubagentToolAllowed 限制子 Agent 只能调用当前已开启的电脑/浏览器工具，防止越权调用主 Agent 其他工具。
func computerSubagentToolAllowed(name string, supportsImage bool, access computerAccess) bool {
	switch name {
	case "desktop_inspect":
		return true
	case "desktop_screenshot":
		return supportsImage
	case "desktop_action":
		return access.action
	case "browser_control":
		return access.browser
	default:
		return false
	}
}

// runComputerSubagent 在独立上下文与步骤预算内循环观察、操作和验证，将最终摘要回传主模型。
func (r *Runner) runComputerSubagent(ctx context.Context, input task.RunInput, rawArgs string, rt *invokeRuntime, emit func(task.Update)) (map[string]any, error) {
	var args struct {
		Goal     string `json:"goal"`
		App      string `json:"app"`
		MaxSteps int    `json:"maxSteps"`
	}
	if err := json.Unmarshal([]byte(rawArgs), &args); err != nil {
		return nil, errors.New("computer_use 参数无效")
	}
	goal := strings.TrimSpace(args.Goal)
	if goal == "" {
		return nil, errors.New("computer_use 需要提供非空 goal")
	}
	if rt == nil || rt.client == nil {
		return nil, errors.New("电脑操控子 Agent 缺少可用模型客户端")
	}
	access := rt.access
	if !access.action && !access.browser {
		return nil, errors.New("当前未开启桌面键鼠操控或浏览器操控，请在「设置 → 智能体 → 电脑操控」中开启后再试")
	}
	maxSteps := args.MaxSteps
	if maxSteps <= 0 {
		maxSteps = computerSubagentDefaultSteps
	}
	if maxSteps > computerSubagentMaxSteps {
		maxSteps = computerSubagentMaxSteps
	}

	// 同一时间只允许一个电脑操控子任务，避免多会话同时抢占真实鼠标键盘。
	select {
	case computerAgentSem <- struct{}{}:
		defer func() { <-computerAgentSem }()
	default:
		return nil, errors.New("已有其他任务正在操作电脑，请等待当前电脑操控结束")
	}

	subCtx, touch, stalled, stopWatchdog := startStallWatchdog(ctx, subagentIdleTimeout, subagentWatchdogTick)
	defer stopWatchdog()

	subTools := []model.Tool{desktopInspectTool()}
	if rt.selected.SupportsImage {
		subTools = append(subTools, desktopScreenshotTool())
	}
	if access.action {
		subTools = append(subTools, desktopActionTool())
	}
	if access.browser {
		subTools = append(subTools, browserControlTool())
	}

	subRT := *rt
	subRT.snapshots = &computer.SnapshotStore{}
	subRT.options = chooseSubagentOptions(rt.selected, rt.options)

	messages := []model.Message{
		{Role: "system", Content: buildComputerSubagentPrompt(goal, strings.TrimSpace(args.App), maxSteps, rt.selected.SupportsImage, access)},
		{Role: "user", Content: goal},
	}
	onDelta := func(string) { touch() }
	onUsage := func(model.Usage) { touch() }
	onProgress := func(model.StreamProgress) { touch() }

	stepsUsed := 0
	finalText := ""
	denied := false
	outerRounds := maxSteps + 3
	for round := 0; round < outerRounds; round++ {
		if err := subCtx.Err(); err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			break
		}
		touch()
		emit(task.Update{Activity: &task.Activity{
			Phase:  "tool",
			Label:  "正在操作电脑",
			Tool:   "computer_use",
			Detail: fmt.Sprintf("第 %d 步 · %s", round+1, clipRunes(goal, 48)),
		}})

		var text, reasoning string
		var calls []model.Call
		var err error
		if rt.selected.UseResponsesAPI {
			text, calls, reasoning, err = rt.client.StreamResponsesWithProgress(subCtx, rt.selected.ID, subRT.options, messages, subTools, onDelta, onUsage, onProgress)
		} else {
			text, calls, reasoning, err = rt.client.StreamWithProgress(subCtx, rt.selected.ID, subRT.options, messages, subTools, onDelta, onUsage, onProgress)
		}
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if stalled.Load() {
				if finalText == "" {
					finalText = fmt.Sprintf("电脑操控子 Agent 连续无响应，已自动中止（已完成 %d 步）。", stepsUsed)
				}
				break
			}
			return nil, fmt.Errorf("电脑操控子 Agent 执行失败: %w", err)
		}
		touch()
		if strings.TrimSpace(text) != "" {
			finalText = strings.TrimSpace(text)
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

		if stepsUsed >= maxSteps {
			// 预算已用完但仍收到工具调用：不再执行，停止并返回当前汇报。
			break
		}

		var toolMsgs []model.Message
		var visualParts []model.Part
		for _, call := range calls {
			if err := subCtx.Err(); err != nil {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				denied = true
				break
			}
			name := call.Function.Name
			funcName := call.Function
			if !computerSubagentToolAllowed(name, rt.selected.SupportsImage, access) {
				toolMsgs = append(toolMsgs, model.Message{
					Role:    "tool",
					CallID:  call.ID,
					Content: `{"error":"当前电脑操控子任务没有该工具或该能力未开启"}`,
				})
				continue
			}
			if stepsUsed >= maxSteps {
				toolMsgs = append(toolMsgs, model.Message{
					Role:    "tool",
					CallID:  call.ID,
					Content: `{"error":"已达到电脑操控步骤预算，请直接总结当前结果"}`,
				})
				continue
			}
			if req, need := needsApproval(input, funcName); need {
				if input.Approve == nil {
					denied = true
					break
				}
				allowed, approveErr := input.Approve(subCtx, *req)
				if approveErr != nil {
					if ctx.Err() != nil {
						return nil, ctx.Err()
					}
					return nil, approveErr
				}
				if !allowed {
					denied = true
					break
				}
			}
			stepsUsed++
			detail := toolDetail(funcName)
			emit(task.Update{ToolName: name, ToolStatus: "running", ToolDetail: detail})
			val, img, _, invokeErr := r.invoke(subCtx, input, funcName, &subRT, emit)
			touch()
			if invokeErr != nil {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				emit(task.Update{ToolName: name, ToolStatus: "failed", ToolDetail: detail, ToolOutput: invokeErr.Error()})
				val = map[string]string{"error": invokeErr.Error()}
			} else {
				stepOut, _, _ := summarizeStepOutput(name, val, nil, nil)
				emit(task.Update{ToolName: name, ToolStatus: "completed", ToolDetail: detail, ToolOutput: stepOut})
			}
			encoded, mErr := json.Marshal(val)
			if mErr != nil {
				encoded = []byte(`{"error":"电脑操控工具结果编码失败"}`)
			}
			toolMsgs = append(toolMsgs, model.Message{Role: "tool", CallID: call.ID, Content: string(encoded)})
			if img != nil && rt.selected.SupportsImage {
				visualParts = append(visualParts,
					model.Part{Type: "text", Text: "以下是工具读取/截取的当前界面画面：" + img.Path},
					model.Part{Type: "image_url", ImageURL: &model.ImageURL{URL: img.DataURL}},
				)
			}
		}
		messages = append(messages, toolMsgs...)
		if len(visualParts) > 0 {
			messages = append(messages, model.Message{Role: "user", Content: visualParts})
		}
		if denied {
			break
		}
		if stepsUsed >= maxSteps && len(toolMsgs) > 0 {
			messages = append(messages, model.Message{
				Role:    "user",
				Content: fmt.Sprintf("已达到 %d 步电脑操控预算，请不要再调用工具，立即用简洁中文总结已完成操作、当前界面状态与未完成事项。", maxSteps),
			})
		}
	}

	if stalled.Load() && finalText == "" {
		finalText = fmt.Sprintf("电脑操控子 Agent 连续无响应，已自动中止（已完成 %d 步）。", stepsUsed)
	}
	if denied && finalText == "" {
		finalText = "用户拒绝了电脑操控授权，任务已停止。"
	}
	if strings.TrimSpace(finalText) == "" {
		finalText = fmt.Sprintf("电脑操控子任务已完成 %d 步，但未返回文字总结。", stepsUsed)
	}
	return map[string]any{
		"summary": clipRunes(strings.TrimSpace(finalText), computerSubagentResultRunes),
		"steps":   stepsUsed,
	}, nil
}
