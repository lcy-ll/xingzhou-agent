// responses.go 实现 OpenAI Responses API（/responses）的请求转换与 SSE 流式事件解析。
package model

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"time"
)

// StreamResponsesWithProgress 通过 OpenAI Responses API（/responses）执行流式对话与工具调用。
func (c *Client) StreamResponsesWithProgress(
	ctx context.Context,
	id string,
	options StreamOptions,
	messages []Message,
	tools []Tool,
	emit func(string),
	usage func(Usage),
	progress func(StreamProgress),
) (string, []Call, string, error) {
	instructions, input := buildResponsesInput(messages)
	body := map[string]any{
		"model":  id,
		"input":  input,
		"stream": true,
	}
	if instructions != "" {
		body["instructions"] = instructions
	}
	if len(tools) > 0 {
		body["tools"] = buildResponsesTools(tools)
	}
	if options.ReasoningEffort != "" {
		body["reasoning"] = map[string]any{"effort": options.ReasoningEffort}
	}
	if options.MaxOutputTokens > 0 {
		body["max_output_tokens"] = options.MaxOutputTokens
	}

	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	idle := time.AfterFunc(streamIdleTimeout, func() { cancel(errStreamIdle) })
	defer idle.Stop()
	received := func() { idle.Reset(streamIdleTimeout) }

	endpoint := c.base + "/responses"
	response, err := c.sendWithRetry(ctx, endpoint, body, received)
	if err != nil {
		return "", nil, "", err
	}
	defer response.Body.Close()

	reader := streamActivityReader{Reader: response.Body, received: received}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		diagnostic, _ := io.ReadAll(io.LimitReader(reader, 8*1024))
		if cause := context.Cause(ctx); cause != nil {
			return "", nil, "", cause
		}
		return "", nil, "", formatHTTPError(response.StatusCode, diagnostic)
	}

	text, calls, reasoning, err := readResponsesStream(reader, emit, usage, progress)
	if cause := context.Cause(ctx); cause != nil {
		return "", nil, "", cause
	}
	return text, calls, reasoning, err
}

// buildResponsesTools 将通用函数工具声明转换为 Responses API 扁平格式。
func buildResponsesTools(tools []Tool) []map[string]any {
	out := make([]map[string]any, 0, len(tools))
	for _, t := range tools {
		out = append(out, map[string]any{
			"type":        "function",
			"name":        t.Function.Name,
			"description": t.Function.Description,
			"parameters":  t.Function.Parameters,
		})
	}
	return out
}

// buildResponsesInput 将通用消息列表拆分为 Responses API 的 instructions 与 input 数组。
func buildResponsesInput(messages []Message) (string, []any) {
	var sysParts []string
	input := make([]any, 0, len(messages))
	for _, msg := range messages {
		switch msg.Role {
		case "system":
			if s, ok := msg.Content.(string); ok && strings.TrimSpace(s) != "" {
				sysParts = append(sysParts, s)
			}
		case "user":
			switch content := msg.Content.(type) {
			case string:
				if content != "" {
					input = append(input, map[string]any{
						"type": "message",
						"role": "user",
						"content": []map[string]any{
							{"type": "input_text", "text": content},
						},
					})
				}
			case []Part:
				parts := make([]map[string]any, 0, len(content))
				for _, p := range content {
					if p.ImageURL != nil && p.ImageURL.URL != "" {
						parts = append(parts, map[string]any{
							"type":      "input_image",
							"image_url": p.ImageURL.URL,
						})
					} else if p.Text != "" {
						parts = append(parts, map[string]any{
							"type": "input_text",
							"text": p.Text,
						})
					}
				}
				if len(parts) > 0 {
					input = append(input, map[string]any{
						"type":    "message",
						"role":    "user",
						"content": parts,
					})
				}
			}
		case "assistant":
			if s, ok := msg.Content.(string); ok && s != "" {
				input = append(input, map[string]any{
					"type": "message",
					"role": "assistant",
					"content": []map[string]any{
						{"type": "output_text", "text": s},
					},
				})
			}
			for _, call := range msg.Calls {
				input = append(input, map[string]any{
					"type":      "function_call",
					"call_id":   call.ID,
					"name":      call.Function.Name,
					"arguments": call.Function.Arguments,
				})
			}
		case "tool":
			output := ""
			if s, ok := msg.Content.(string); ok {
				output = s
			} else if raw, err := json.Marshal(msg.Content); err == nil {
				output = string(raw)
			}
			input = append(input, map[string]any{
				"type":    "function_call_output",
				"call_id": msg.CallID,
				"output":  output,
			})
		}
	}
	return strings.Join(sysParts, "\n\n"), input
}

type responsesEvent struct {
	Type        string `json:"type"`
	Delta       string `json:"delta"`
	Arguments   string `json:"arguments"`
	ItemID      string `json:"item_id"`
	OutputIndex int    `json:"output_index"`
	Item        *struct {
		ID        string `json:"id"`
		Type      string `json:"type"`
		CallID    string `json:"call_id"`
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"item"`
	Response *struct {
		Status            string `json:"status"`
		IncompleteDetails struct {
			Reason string `json:"reason"`
		} `json:"incomplete_details"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
		Usage *struct {
			Details      *CacheDetails `json:"input_tokens_details"`
			InputTokens  int           `json:"input_tokens"`
			OutputTokens int           `json:"output_tokens"`
			TotalTokens  int           `json:"total_tokens"`
		} `json:"usage"`
		Output []struct {
			ID        string `json:"id"`
			Type      string `json:"type"`
			CallID    string `json:"call_id"`
			Name      string `json:"name"`
			Arguments string `json:"arguments"`
		} `json:"output"`
	} `json:"response"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
	Message string `json:"message"`
}

// readResponsesStream 解析 Responses API 的 SSE 事件流，聚合文本、思考摘要、用量与工具调用。
func readResponsesStream(reader io.Reader, emit func(string), usage func(Usage), progress func(StreamProgress)) (string, []Call, string, error) {
	if emit == nil {
		emit = func(string) {}
	}
	if usage == nil {
		usage = func(Usage) {}
	}
	if progress == nil {
		progress = func(StreamProgress) {}
	}
	scan := bufio.NewScanner(reader)
	scan.Buffer(make([]byte, 4096), 1024*1024)

	gate := textGate{}
	var text strings.Builder
	var raw strings.Builder
	var pending strings.Builder
	var lastFlush time.Time
	var lastProgress time.Time
	var lastPhase string
	var reasoningBuf strings.Builder
	var reasoningFull strings.Builder
	reasoningRunes := 0
	reasoningFlushed := false
	toolArgBytes := 0
	finished := false
	done := false
	var finishErr error

	// 保持 function_call 顺序，支持按 item_id 或 output_index 增量拼接参数。
	var calls []Call
	byItemID := make(map[string]int)
	byOutIdx := make(map[int]int)
	ensureCallSlot := func(itemID string, outIdx int) (*Call, error) {
		if itemID != "" {
			if idx, ok := byItemID[itemID]; ok {
				return &calls[idx], nil
			}
		}
		if idx, ok := byOutIdx[outIdx]; ok {
			if itemID != "" {
				byItemID[itemID] = idx
			}
			return &calls[idx], nil
		}
		if len(calls) >= 16 {
			return nil, errors.New("模型工具调用超出单轮上限")
		}
		idx := len(calls)
		calls = append(calls, Call{Type: "function"})
		if itemID != "" {
			byItemID[itemID] = idx
		}
		byOutIdx[outIdx] = idx
		return &calls[idx], nil
	}

	flushReasoning := func() {
		if progress == nil || reasoningFlushed || reasoningBuf.Len() == 0 {
			return
		}
		reasoningFlushed = true
		progress(StreamProgress{
			Phase:         "thinking_done",
			Bytes:         reasoningRunes,
			ReasoningText: strings.TrimSpace(reasoningBuf.String()),
		})
	}
	notifyProgress := func(phase, toolName string, count int) {
		if progress == nil {
			return
		}
		now := time.Now()
		if phase != lastPhase || now.Sub(lastProgress) >= 850*time.Millisecond {
			lastPhase = phase
			lastProgress = now
			progress(StreamProgress{Phase: phase, ToolName: toolName, Bytes: count})
		}
	}
	flush := func() {
		if pending.Len() > 0 {
			emit(pending.String())
			pending.Reset()
			lastFlush = time.Now()
		}
	}
	defer flush()
	appendText := func(s string) {
		if s != "" {
			text.WriteString(s)
			pending.WriteString(s)
			if pending.Len() >= 1024 || time.Since(lastFlush) >= 60*time.Millisecond {
				flush()
			}
		}
	}

	handleEvent := func(data string) error {
		if data == "[DONE]" {
			finished = true
			done = true
			return nil
		}
		var ev responsesEvent
		if err := json.Unmarshal([]byte(data), &ev); err != nil {
			return errors.New("模型返回无法处理的 Responses 流式事件")
		}
		switch ev.Type {
		case "error":
			msg := ev.Message
			if ev.Error != nil && ev.Error.Message != "" {
				msg = ev.Error.Message
			}
			if msg == "" {
				msg = "Responses 接口返回错误"
			}
			return errors.New(msg)
		case "response.failed":
			msg := "模型任务执行失败"
			if ev.Response != nil && ev.Response.Error != nil && ev.Response.Error.Message != "" {
				msg = ev.Response.Error.Message
			}
			return errors.New(msg)
		case "response.reasoning_summary_text.delta", "response.reasoning_text.delta":
			if ev.Delta != "" {
				reasoningRunes += len([]rune(ev.Delta))
				if reasoningFull.Len() < 32*1024 {
					rem := 32*1024 - reasoningFull.Len()
					if len(ev.Delta) > rem {
						reasoningFull.WriteString(strings.ToValidUTF8(ev.Delta[:rem], ""))
					} else {
						reasoningFull.WriteString(ev.Delta)
					}
				}
				if reasoningBuf.Len() < 8*1024 {
					rem := 8*1024 - reasoningBuf.Len()
					if len(ev.Delta) > rem {
						reasoningBuf.WriteString(strings.ToValidUTF8(ev.Delta[:rem], ""))
					} else {
						reasoningBuf.WriteString(ev.Delta)
					}
				}
				notifyProgress("thinking", "", reasoningRunes)
			}
		case "response.output_text.delta":
			if ev.Delta != "" {
				if text.Len()+len(ev.Delta) > 256*1024 {
					return errors.New("模型文本输出超过单轮上限")
				}
				flushReasoning()
				notifyProgress("responding", "", text.Len()+len(ev.Delta))
				appendText(gate.push(ev.Delta))
			}
		case "response.output_item.added":
			if ev.Item != nil && ev.Item.Type == "function_call" {
				flushReasoning()
				slot, err := ensureCallSlot(ev.Item.ID, ev.OutputIndex)
				if err != nil {
					return err
				}
				if ev.Item.CallID != "" {
					slot.ID = ev.Item.CallID
				} else if slot.ID == "" && ev.Item.ID != "" {
					slot.ID = ev.Item.ID
				}
				if ev.Item.Name != "" {
					slot.Function.Name = ev.Item.Name
				}
				if ev.Item.Arguments != "" && slot.Function.Arguments == "" {
					slot.Function.Arguments = ev.Item.Arguments
				}
				notifyProgress("generating_tool", slot.Function.Name, toolArgBytes)
			}
		case "response.function_call_arguments.delta":
			flushReasoning()
			slot, err := ensureCallSlot(ev.ItemID, ev.OutputIndex)
			if err != nil {
				return err
			}
			slot.Function.Arguments += ev.Delta
			toolArgBytes += len(ev.Delta)
			if len(slot.Function.Arguments) > 512*1024 {
				return errors.New("模型工具参数超过上限")
			}
			notifyProgress("generating_tool", slot.Function.Name, toolArgBytes)
		case "response.function_call_arguments.done":
			slot, err := ensureCallSlot(ev.ItemID, ev.OutputIndex)
			if err != nil {
				return err
			}
			if ev.Arguments != "" && slot.Function.Arguments == "" {
				slot.Function.Arguments = ev.Arguments
			}
		case "response.output_item.done":
			if ev.Item != nil && ev.Item.Type == "function_call" {
				slot, err := ensureCallSlot(ev.Item.ID, ev.OutputIndex)
				if err != nil {
					return err
				}
				if ev.Item.CallID != "" {
					slot.ID = ev.Item.CallID
				} else if slot.ID == "" && ev.Item.ID != "" {
					slot.ID = ev.Item.ID
				}
				if ev.Item.Name != "" {
					slot.Function.Name = ev.Item.Name
				}
				if ev.Item.Arguments != "" && slot.Function.Arguments == "" {
					slot.Function.Arguments = ev.Item.Arguments
				}
			}
		case "response.completed", "response.incomplete":
			finished = true
			if ev.Type == "response.incomplete" || (ev.Response != nil && ev.Response.Status == "incomplete") {
				finishErr = errors.New("模型提供商返回了未完成的回复。")
				if ev.Response != nil {
					switch ev.Response.IncompleteDetails.Reason {
					case "max_output_tokens":
						finishErr = errOutputLimit
					case "content_filter":
						finishErr = errContentFiltered
					}
				}
			}
			if ev.Response != nil {
				if u := ev.Response.Usage; u != nil && u.InputTokens >= 0 && u.OutputTokens >= 0 && u.TotalTokens >= 0 {
					usage(Usage{
						Details:    u.Details,
						Prompt:     u.InputTokens,
						Completion: u.OutputTokens,
						Total:      u.TotalTokens,
					})
				}
				// 兜底提取未通过 delta 推送的 function_call 项。
				if len(calls) == 0 {
					for i, item := range ev.Response.Output {
						if item.Type == "function_call" {
							slot, err := ensureCallSlot(item.ID, i)
							if err != nil {
								return err
							}
							slot.ID = item.CallID
							if slot.ID == "" {
								slot.ID = item.ID
							}
							slot.Function.Name = item.Name
							slot.Function.Arguments = item.Arguments
						}
					}
				}
			}
		}
		return nil
	}

	for scan.Scan() {
		line := scan.Text()
		if line == "" && raw.Len() > 0 {
			if err := handleEvent(raw.String()); err != nil {
				return "", nil, "", err
			}
			raw.Reset()
			if done {
				break
			}
		}
		if data, ok := strings.CutPrefix(line, "data:"); ok {
			if raw.Len() > 0 {
				raw.WriteByte('\n')
			}
			raw.WriteString(strings.TrimPrefix(data, " "))
			if raw.Len() > 1024*1024 {
				return "", nil, "", errors.New("模型事件超过上限")
			}
		}
	}
	if raw.Len() > 0 {
		if err := handleEvent(raw.String()); err != nil {
			return "", nil, "", err
		}
	}
	if scan.Err() != nil || !finished {
		return "", nil, "", errors.New("模型回复中途断开")
	}
	if !gatedTail(gate.tail) {
		appendText(gate.tail)
	}
	flushReasoning()
	if finishErr != nil {
		return text.String(), nil, "", finishErr
	}
	for _, call := range calls {
		if call.ID == "" || call.Function.Name == "" {
			return "", nil, "", errors.New("模型返回不完整的工具调用")
		}
	}
	return text.String(), calls, reasoningFull.String(), nil
}
