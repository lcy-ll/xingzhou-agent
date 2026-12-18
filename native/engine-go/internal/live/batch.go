// batch.go 负责单轮模型返回的多条工具调用的并发/串行分段调度、审批、幂等恢复与进度记录。
package live

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

// callOutcome 记录单条工具调用执行后回传给模型的消息、可选图片注入与致命错误。
type callOutcome struct {
	msg model.Message
	img *injectedImage
	err error
}

// toolBatch 维护单次任务内工具批次执行所需的运行态、工作记忆与连续重复调用检测。
type toolBatch struct {
	runner      *Runner
	input       task.RunInput
	runtime     *invokeRuntime
	emit        func(task.Update)
	memory      *workingMemory
	recovery    toolRecovery
	lastCallSig string
	repeatCount int
}

// execute 执行单轮全部工具调用：连续免审批只读工具并发执行，其余保持原顺序并记录工作记忆与恢复回执。
func (b *toolBatch) execute(ctx context.Context, tools []model.Tool, calls []model.Call) ([]callOutcome, error) {
	r, input, rt, emit := b.runner, b.input, b.runtime, b.emit
	mem, recovery := b.memory, b.recovery
	var trackMu sync.Mutex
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
			if input.Approve == nil {
				// 电脑操控等强制审批工具缺少审批回调时直接拒绝执行，绝不静默放行。
				emit(task.Update{ToolName: name, ToolStatus: "failed"})
				outcomes[idx] = callOutcome{msg: model.Message{
					Role:    "tool",
					CallID:  call.ID,
					Content: `{"error":"缺少用户审批回调，已拒绝执行需要授权的工具"}`,
				}}
				return
			}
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
				if report, ok := value.(map[string]any); ok {
					mem.recordDiagnostics(p, report)
				}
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
		case "ask_user":
			if answer, ok := value.(string); invokeErr == nil && ok {
				mem.recordDecision(detail, answer)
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
			return nil, err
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
					return nil, err
				}
				for idx := i; idx < end; idx++ {
					if outcomes[idx].err != nil {
						return nil, outcomes[idx].err
					}
				}
				b.lastCallSig = ""
				b.repeatCount = 0
				i = end
				continue
			}
		}

		call := calls[i]
		sig := call.Function.Name + "\x00" + call.Function.Arguments
		if sig == b.lastCallSig {
			b.repeatCount++
		} else {
			b.lastCallSig = sig
			b.repeatCount = 1
		}
		execOne(i, call)
		if outcomes[i].err != nil {
			return nil, outcomes[i].err
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if b.repeatCount >= 3 {
			if content, ok := outcomes[i].msg.Content.(string); ok {
				outcomes[i].msg.Content = content + "\n（提示：你已连续多次执行完全相同的工具调用，建议基于已有结果继续下一步或直接回复用户。）"
			}
		}
		i++
	}

	return outcomes, nil
}
