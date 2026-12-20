// codex.go 实现 Codex CLI（app-server 模式）的模型拉取、线程执行与审批交互。
package agentcli

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"xingzhou-agent/native/engine-go/internal/task"
)

// openCodex 启动 Codex app-server 子进程并完成 initialize / initialized 握手。
func openCodex(ctx context.Context, cfg Config, cwd string) (*wire, error) {
	w, err := start(ctx, cfg, cwd, "app-server")
	if err != nil {
		return nil, err
	}
	err = w.call("initialize", fields{"clientInfo": fields{"name": "xingzhou", "title": "行舟", "version": "1.0"}}, nil, nil)
	if err == nil {
		err = w.send(fields{"method": "initialized"})
	}
	if err != nil {
		w.close()
		return nil, err
	}
	return w, nil
}

// codexModels 分页拉取 Codex 可用模型列表，过滤隐藏项并提取合法推理档位。
func codexModels(ctx context.Context, cfg Config, cwd string) ([]Model, error) {
	w, err := openCodex(ctx, cfg, cwd)
	if err != nil {
		return nil, err
	}
	defer w.close()
	var models []Model
	params := fields{"limit": 100, "includeHidden": false}
	for {
		var page struct {
			Data []struct {
				Model, DisplayName        string
				Hidden                    bool
				SupportedReasoningEfforts []struct{ ReasoningEffort string }
			}
			NextCursor string
		}
		if err := w.call("model/list", params, &page, nil); err != nil {
			return nil, err
		}
		for _, item := range page.Data {
			if item.Hidden {
				continue
			}
			m := Model{ID: item.Model, Name: item.DisplayName}
			for _, level := range item.SupportedReasoningEfforts {
				if level.ReasoningEffort != "" && task.ValidReasoningEffort(level.ReasoningEffort) {
					m.Effort = append(m.Effort, level.ReasoningEffort)
				}
			}
			models = append(models, m)
		}
		if page.NextCursor == "" || page.NextCursor == params["cursor"] {
			return models, nil
		}
		params["cursor"] = page.NextCursor
	}
}

// runCodex 按审批与只读策略创建临时 Codex 线程，循环驱动每轮对话与追加指令。
func runCodex(ctx context.Context, cfg Config, selected Model, input task.RunInput, emit func(task.Update)) error {
	w, err := openCodex(ctx, cfg, input.Project.Path)
	if err != nil {
		return err
	}
	defer w.close()
	sandbox, approval := "workspace-write", "never"
	if input.PlanOnly || input.RequireApproval {
		sandbox = "read-only"
	}
	if input.RequireApproval && !input.PlanOnly {
		approval = "on-request"
	}
	var result struct{ Thread struct{ ID string } }
	if err := w.call("thread/start", fields{
		"cwd": input.Project.Path, "model": selected.ID, "ephemeral": true, "sandbox": sandbox,
		"approvalPolicy": approval, "approvalsReviewer": "user",
	}, &result, nil); err != nil {
		return err
	}
	if result.Thread.ID == "" {
		return errors.New("Codex 未返回会话 ID")
	}
	handler := codexEvents{wire: w, input: input, emit: emit, ctx: ctx}
	for prompt := instruction(input); prompt != ""; prompt = nextPrompt(input) {
		params := fields{"threadId": result.Thread.ID, "input": []fields{{"type": "text", "text": prompt}}}
		if input.ReasoningEffort != "" {
			params["effort"] = input.ReasoningEffort
		}
		if err := w.call("turn/start", params, nil, handler.accept); err != nil {
			return err
		}
		for !handler.done {
			f, _, err := w.next()
			if err != nil {
				return err
			}
			if err := handler.accept(f); err != nil {
				return err
			}
		}
		handler.done = false
	}
	return nil
}

type codexEvents struct {
	wire  *wire
	input task.RunInput
	emit  func(task.Update)
	ctx   context.Context
	done  bool
}

// accept 处理 Codex 推送的文本增量、工具完成事件、审批请求与轮次结束信号。
func (h *codexEvents) accept(f frame) error {
	switch f.Method {
	case "item/agentMessage/delta":
		var data struct{ Delta string }
		if err := json.Unmarshal(f.Params, &data); err != nil {
			return err
		}
		if data.Delta != "" {
			h.emit(task.Update{Text: data.Delta})
		}
	case "item/completed":
		var data struct {
			Item struct {
				Type, Command, Status string
				Changes               []struct{ Path string }
			}
		}
		if err := json.Unmarshal(f.Params, &data); err != nil {
			return err
		}
		switch item := data.Item; item.Type {
		case "commandExecution":
			h.emit(task.Update{ToolName: "run_command", ToolStatus: cliToolStatus(item.Status), ToolDetail: item.Command})
		case "fileChange":
			var paths []string
			for _, file := range item.Changes {
				paths = append(paths, file.Path)
			}
			h.emit(task.Update{ToolName: "write_file", ToolStatus: cliToolStatus(item.Status), ToolDetail: strings.Join(paths, ", ")})
		}
	case "item/commandExecution/requestApproval", "item/fileChange/requestApproval":
		return h.approve(f)
	case "turn/completed":
		var data struct {
			Turn struct {
				Status string
				Error  *struct{ Message string }
			}
		}
		if err := json.Unmarshal(f.Params, &data); err != nil {
			return err
		}
		if data.Turn.Status != "completed" {
			if data.Turn.Error != nil {
				return errors.New(data.Turn.Error.Message)
			}
			return errors.New("Codex 此轮未完成：" + data.Turn.Status)
		}
		h.done = true
	default:
		return h.wire.reject(f)
	}
	return nil
}

// approve 将 Codex 的命令或文件改动审批请求转发给用户，并回传 accept/decline 决策。
func (h *codexEvents) approve(f frame) error {
	var details struct{ Command, Reason, Cwd, GrantRoot string }
	if err := json.Unmarshal(f.Params, &details); err != nil {
		return err
	}
	decision := "decline"
	if h.input.RequireApproval && !h.input.PlanOnly {
		tool, action, target := "run_command", "允许 Codex 执行命令", details.Command
		if f.Method == "item/fileChange/requestApproval" {
			tool, action, target = "write_file", "允许 Codex 修改文件", details.GrantRoot
		}
		if target == "" {
			target = h.input.Project.Path
		}
		ctx := h.ctx
		if ctx == nil {
			ctx = h.wire.ctx
		}
		accepted, err := h.input.Approve(ctx, task.ApprovalRequest{
			Tool: tool, Action: action, Target: target, Detail: details.Reason, Category: "command",
		})
		if err != nil {
			return err
		}
		if accepted {
			decision = "accept"
		}
	}
	return h.wire.send(fields{"id": f.ID, "result": fields{"decision": decision}})
}

// cliToolStatus 将 Codex 工具执行状态归一化为 completed 或 failed。
func cliToolStatus(status string) string {
	switch status {
	case "failed", "declined":
		return "failed"
	default:
		return "completed"
	}
}
