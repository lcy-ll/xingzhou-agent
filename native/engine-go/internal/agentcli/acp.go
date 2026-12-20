// acp.go 实现 ACP（Agent Client Protocol）本地 CLI 协议的会话建立、模型发现与多轮执行。
package agentcli

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"

	"xingzhou-agent/native/engine-go/internal/task"
)

type acpOption struct {
	Value, Name string
	Options     []acpOption
}

type acpSession struct {
	SessionID     string
	ConfigOptions []struct {
		ID, Category, Type string
		Options            []acpOption
	}
	Models *struct {
		AvailableModels []struct{ ModelID, Name string }
	}
}

// openACP 启动 ACP 子进程并完成 initialize 握手与 session/new 会话创建。
func openACP(ctx context.Context, cfg Config, cwd string) (*wire, acpSession, error) {
	w, err := start(ctx, cfg, cwd)
	if err != nil {
		return nil, acpSession{}, err
	}
	var session acpSession
	err = w.call("initialize", fields{"protocolVersion": 1, "clientCapabilities": fields{}, "clientInfo": fields{
		"name": "xingzhou", "title": "行舟", "version": "1.0",
	}}, nil, nil)
	if err == nil {
		err = w.call("session/new", fields{"cwd": cwd, "mcpServers": []any{}}, &session, nil)
	}
	if err == nil && session.SessionID == "" {
		err = errors.New("ACP 未返回会话 ID")
	}
	if err != nil {
		w.close()
		return nil, acpSession{}, err
	}
	return w, session, nil
}

// modelOptions 从会话配置项或可用模型列表中提取可选模型及对应配置 ID。
func (s acpSession) modelOptions() (string, []Model) {
	var models []Model
	for _, config := range s.ConfigOptions {
		if config.Type != "select" || (config.Category != "model" && config.ID != "model") {
			continue
		}
		for _, option := range config.Options {
			if len(option.Options) > 0 {
				for _, nested := range option.Options {
					models = append(models, Model{ID: nested.Value, Name: nested.Name})
				}
			} else {
				models = append(models, Model{ID: option.Value, Name: option.Name})
			}
		}
		return config.ID, models
	}
	if s.Models != nil {
		for _, option := range s.Models.AvailableModels {
			models = append(models, Model{ID: option.ModelID, Name: option.Name})
		}
	}
	return "", models
}

// acpModels 通过临时 ACP 会话探测 CLI 返回的可用模型列表。
func acpModels(ctx context.Context, cfg Config, cwd string) ([]Model, error) {
	w, session, err := openACP(ctx, cfg, cwd)
	if err != nil {
		return nil, err
	}
	defer w.close()
	_, models := session.modelOptions()
	return models, nil
}

// runACP 使用 ACP 协议设置目标模型并按轮次发送指令，直至所有追加指令完成。
func runACP(ctx context.Context, cfg Config, selected Model, input task.RunInput, emit func(task.Update)) error {
	w, session, err := openACP(ctx, cfg, input.Project.Path)
	if err != nil {
		return err
	}
	defer w.close()
	handler := acpEvents{wire: w, input: input, emit: emit, sessionID: session.SessionID, ctx: ctx}
	optionID, _ := session.modelOptions()
	method := "session/set_model"
	params := fields{"sessionId": session.SessionID, "modelId": selected.ID}
	if optionID != "" {
		method = "session/set_config_option"
		params = fields{"sessionId": session.SessionID, "configId": optionID, "value": selected.ID}
	}
	if err := w.call(method, params, nil, handler.accept); err != nil {
		return err
	}
	for prompt := instruction(input); prompt != ""; prompt = nextPrompt(input) {
		var result struct{ StopReason string }
		if err := w.call("session/prompt", fields{
			"sessionId": session.SessionID, "prompt": []fields{{"type": "text", "text": prompt}},
		}, &result, handler.accept); err != nil {
			return err
		}
		switch result.StopReason {
		case "end_turn":
		case "max_tokens":
			return errors.New("此 CLI 已达到单轮输出限制")
		default:
			return errors.New("ACP 此轮未完成：" + result.StopReason)
		}
	}
	return nil
}

type acpEvents struct {
	wire      *wire
	input     task.RunInput
	emit      func(task.Update)
	ctx       context.Context
	sessionID string
}

// accept 处理 ACP 服务端推送的流式消息、工具状态更新与权限审批请求。
func (h acpEvents) accept(f frame) error {
	switch f.Method {
	case "session/update":
		var data struct {
			SessionID string
			Update    struct {
				SessionUpdate, Title, Kind, Status string
				Content                            struct{ Type, Text string }
			}
		}
		if err := json.Unmarshal(f.Params, &data); err != nil {
			return err
		}
		if data.SessionID != h.sessionID {
			return nil
		}
		u := data.Update
		switch u.SessionUpdate {
		case "agent_message_chunk":
			if u.Content.Type == "text" && u.Content.Text != "" {
				h.emit(task.Update{Text: u.Content.Text})
			}
		case "tool_call":
			h.emit(task.Update{ToolName: "local_cli", ToolStatus: "running", ToolDetail: u.Title})
		case "tool_call_update":
			if u.Status == "completed" || u.Status == "failed" {
				h.emit(task.Update{ToolName: "local_cli", ToolStatus: u.Status, ToolDetail: u.Title})
			}
		}
	case "session/request_permission":
		var data struct {
			SessionID string
			ToolCall  struct{ Title, Kind string }
			Options   []struct{ OptionID, Kind string }
		}
		if err := json.Unmarshal(f.Params, &data); err != nil {
			return err
		}
		outcome := fields{"outcome": "cancelled"}
		for _, option := range data.Options {
			if option.Kind != "allow_once" || data.SessionID != h.sessionID {
				continue
			}
			allowed := !h.input.RequireApproval
			if !allowed {
				ctx := h.ctx
				if ctx == nil {
					ctx = h.wire.ctx
				}
				var err error
				allowed, err = h.input.Approve(ctx, task.ApprovalRequest{
					Tool: "local_cli", Action: data.ToolCall.Title, Category: "command",
					Target: filepath.Clean(h.input.Project.Path),
				})
				if err != nil {
					return err
				}
			}
			if allowed {
				outcome = fields{"outcome": "selected", "optionId": option.OptionID}
			}
			break
		}
		return h.wire.send(fields{"id": f.ID, "result": fields{"outcome": outcome}})
	default:
		return h.wire.reject(f)
	}
	return nil
}
