// pi.go 实现 Pi CLI（RPC 无会话模式）的模型发现、指令发送与事件流处理。
package agentcli

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"

	"xingzhou-agent/native/engine-go/internal/task"
)

// piModels 启动 Pi RPC 进程并拉取可用模型列表，按 provider/id 组合唯一标识。
func piModels(ctx context.Context, cfg Config, cwd string) ([]Model, error) {
	w, err := start(ctx, cfg, cwd, "--mode", "rpc", "--no-session")
	if err != nil {
		return nil, err
	}
	defer w.close()
	var data struct {
		Models []struct{ ID, Provider, Name string }
	}
	if err := piCall(w, fields{"type": "get_available_models"}, &data, nil); err != nil {
		return nil, err
	}
	var models []Model
	for _, m := range data.Models {
		models = append(models, Model{ID: m.Provider + "/" + m.ID, Name: m.Name + " · " + m.Provider})
	}
	return models, nil
}

// runPi 切换目标模型并按轮次发送用户指令与追加指令，直至代理稳定结束。
func runPi(ctx context.Context, cfg Config, selected Model, input task.RunInput, emit func(task.Update)) error {
	w, err := start(ctx, cfg, input.Project.Path, "--mode", "rpc", "--no-session")
	if err != nil {
		return err
	}
	defer w.close()
	provider, id, _ := strings.Cut(selected.ID, "/")
	if err := piCall(w, fields{"type": "set_model", "provider": provider, "modelId": id}, nil, nil); err != nil {
		return err
	}
	events := piEvents{wire: w, emit: emit}
	for prompt := instruction(input); prompt != ""; prompt = nextPrompt(input) {
		var response struct{ Disposition string }
		if err := piCall(w, fields{"type": "prompt", "message": prompt}, &response, events.accept); err != nil {
			return err
		}
		for !events.done && response.Disposition != "handled" {
			_, raw, err := w.next()
			if err != nil {
				return err
			}
			if err := events.accept(raw); err != nil {
				return err
			}
		}
		if events.err != "" {
			return errors.New(events.err)
		}
		events.done = false
	}
	return nil
}

// piCall 发送带自增 ID 的 Pi RPC 命令并等待匹配响应，期间将服务端事件交给 event 处理。
func piCall(w *wire, command fields, out any, event func(json.RawMessage) error) error {
	return piCallCtx(w.ctx, w, command, out, event)
}

// piCallCtx 与 piCall 相同，但等待响应与事件时响应单轮上下文取消。
func piCallCtx(ctx context.Context, w *wire, command fields, out any, event func(json.RawMessage) error) error {
	w.id++
	wantID := strconv.Quote(strconv.Itoa(w.id))
	command["id"] = strconv.Itoa(w.id)
	if err := w.send(command); err != nil {
		return err
	}
	for {
		f, raw, err := w.nextCtx(ctx)
		if err != nil {
			return err
		}
		if f.Type == "response" && string(f.ID) == wantID {
			var result struct {
				Success bool
				Error   string
			}
			if err := json.Unmarshal(raw, &result); err != nil {
				return err
			}
			if !result.Success {
				return errors.New(result.Error)
			}
			if out != nil && len(f.Data) != 0 {
				return json.Unmarshal(f.Data, out)
			}
			return nil
		}
		if event != nil {
			if err := event(raw); err != nil {
				return err
			}
		}
	}
}

type piEvents struct {
	wire *wire
	emit func(task.Update)
	done bool
	err  string
}

// accept 处理 Pi 推送的文本增量、错误终止、工具结束及交互弹窗自动取消应答。
func (h *piEvents) accept(raw json.RawMessage) error {
	var evt struct {
		Type, ToolName, Method string
		ID                     json.RawMessage
		IsError                bool
		AssistantMessageEvent  struct{ Type, Delta string }
		Message                struct{ Role, StopReason, ErrorMessage string }
	}
	if err := json.Unmarshal(raw, &evt); err != nil {
		return err
	}
	switch evt.Type {
	case "message_update":
		if delta := evt.AssistantMessageEvent; delta.Type == "text_delta" && delta.Delta != "" {
			h.emit(task.Update{Text: delta.Delta})
		}
	case "message_end":
		if msg := evt.Message; msg.Role == "assistant" {
			h.err = msg.ErrorMessage
			if msg.StopReason == "error" && h.err == "" {
				h.err = "Pi 模型调用失败"
			}
		}
	case "tool_execution_start":
		h.emit(task.Update{ToolName: evt.ToolName, ToolStatus: "running"})
	case "tool_execution_end":
		status := "completed"
		if evt.IsError {
			status = "failed"
		}
		h.emit(task.Update{ToolName: evt.ToolName, ToolStatus: status})
	case "agent_settled":
		h.done = true
	case "extension_ui_request":
		switch evt.Method {
		case "select", "confirm", "input", "editor":
			return h.wire.send(fields{"type": "extension_ui_response", "id": evt.ID, "cancelled": true, "confirmed": false})
		}
	}
	return nil
}
