package model

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestResponsesIncompleteDoesNotReturnToolCalls(t *testing.T) {
	stream := strings.NewReader(`data: {"type":"response.output_text.delta","delta":"部分回复"}

data: {"type":"response.output_item.done","item":{"type":"function_call","call_id":"c1","name":"write_file","arguments":"{}"}}

data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}

`)
	var streamed strings.Builder
	_, calls, _, err := readResponsesStream(stream, func(delta string) { streamed.WriteString(delta) }, func(Usage) {}, nil)
	if !errors.Is(err, errOutputLimit) || len(calls) != 0 || streamed.String() != "部分回复" {
		t.Fatalf("未完整结束的回复应只保留已输出的文字，实际得到 %q, %v, %v", streamed.String(), calls, err)
	}
}

func TestStreamRetryOnTransientHTTPStatuses(t *testing.T) {
	prevDelay := retryBaseDelay
	retryBaseDelay = 5 * time.Millisecond
	t.Cleanup(func() { retryBaseDelay = prevDelay })

	var attempts atomic.Int32
	client, err := New("https://example.com/v1", "sk-test")
	if err != nil {
		t.Fatal(err)
	}
	client.http.Transport = streamTransport(func(req *http.Request) (*http.Response, error) {
		req.Body.Close()
		n := attempts.Add(1)
		switch n {
		case 1:
			return &http.Response{
				StatusCode: http.StatusTooManyRequests,
				Header:     http.Header{},
				Body:       io.NopCloser(strings.NewReader(`{"error":{"message":"rate limit"}}`)),
			}, nil
		case 2:
			return &http.Response{
				StatusCode: http.StatusBadGateway,
				Header:     http.Header{},
				Body:       io.NopCloser(strings.NewReader(`bad gateway`)),
			}, nil
		default:
			sse := "data: {\"choices\":[{\"delta\":{\"content\":\"重试成功\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
				Body:       io.NopCloser(strings.NewReader(sse)),
			}, nil
		}
	})

	var streamed strings.Builder
	text, _, err := client.Stream(t.Context(), "test-model", "", []Message{{Role: "user", Content: "hello"}}, nil, func(d string) {
		streamed.WriteString(d)
	}, func(Usage) {})
	if err != nil {
		t.Fatalf("429/502 退避重试应恢复成功，实际错误: %v", err)
	}
	if text != "重试成功" || streamed.String() != "重试成功" {
		t.Fatalf("输出不匹配: %q / %q", text, streamed.String())
	}
	if attempts.Load() != 3 {
		t.Fatalf("预期请求 3 次，实际 %d 次", attempts.Load())
	}
}

func TestStreamDoesNotRetry401AndExtractsErrorDetail(t *testing.T) {
	var attempts atomic.Int32
	client, err := New("https://example.com/v1", "bad-key")
	if err != nil {
		t.Fatal(err)
	}
	client.http.Transport = streamTransport(func(req *http.Request) (*http.Response, error) {
		req.Body.Close()
		attempts.Add(1)
		return &http.Response{
			StatusCode: http.StatusUnauthorized,
			Header:     http.Header{},
			Body:       io.NopCloser(strings.NewReader(`{"error":{"message":"invalid api key"}}`)),
		}, nil
	})
	_, _, err = client.Stream(t.Context(), "test-model", "", []Message{{Role: "user", Content: "hi"}}, nil, func(string) {}, func(Usage) {})
	if err == nil || !strings.Contains(err.Error(), "invalid api key") {
		t.Fatalf("应返回带具体原因的 401 错误，实际: %v", err)
	}
	if attempts.Load() != 1 {
		t.Fatalf("401 不应触发重试，实际请求 %d 次", attempts.Load())
	}
}

func TestStreamResponsesAPIStreamingAndToolCalls(t *testing.T) {
	var capturedPath string
	var capturedBody map[string]any
	client, err := New("https://example.com/v1/responses", "sk-test")
	if err != nil {
		t.Fatal(err)
	}
	client.http.Transport = streamTransport(func(req *http.Request) (*http.Response, error) {
		capturedPath = req.URL.Path
		raw, _ := io.ReadAll(req.Body)
		req.Body.Close()
		_ = json.Unmarshal(raw, &capturedBody)
		sse := strings.Join([]string{
			`event: response.reasoning_summary_text.delta`,
			`data: {"type":"response.reasoning_summary_text.delta","delta":"先定位函数定义"}`,
			``,
			`event: response.output_text.delta`,
			`data: {"type":"response.output_text.delta","delta":"我来查一下。"}`,
			``,
			`event: response.output_item.added`,
			`data: {"type":"response.output_item.added","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_42","name":"grep_search","arguments":""}}`,
			``,
			`event: response.function_call_arguments.delta`,
			`data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":1,"delta":"{\"pattern\":\"foo\"}"}`,
			``,
			`event: response.output_item.done`,
			`data: {"type":"response.output_item.done","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_42","name":"grep_search","arguments":"{\"pattern\":\"foo\"}"}}`,
			``,
			`event: response.completed`,
			`data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":120,"output_tokens":35,"total_tokens":155}}}`,
			``,
		}, "\n") + "\n"
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
			Body:       io.NopCloser(strings.NewReader(sse)),
		}, nil
	})

	msgs := []Message{
		{Role: "system", Content: "系统规则"},
		{Role: "user", Content: "查找 foo"},
		{Role: "assistant", Calls: []Call{{ID: "prev_1", Type: "function", Function: Function{Name: "list_dir", Arguments: `{"path":"."}`}}}},
		{Role: "tool", CallID: "prev_1", Content: `[]`},
	}
	tools := []Tool{{
		Type: "function",
		Function: ToolDefinition{
			Name:        "grep_search",
			Description: "搜索代码",
			Parameters:  map[string]any{"type": "object"},
		},
	}}

	var outText strings.Builder
	var gotUsage Usage
	var thinkingDone string
	text, calls, reasoning, err := client.StreamResponsesWithProgress(
		t.Context(), "gpt-5", StreamOptions{ReasoningEffort: "high", MaxOutputTokens: 12000}, msgs, tools,
		func(d string) { outText.WriteString(d) },
		func(u Usage) { gotUsage = u },
		func(p StreamProgress) {
			if p.Phase == "thinking_done" {
				thinkingDone = p.ReasoningText
			}
		},
	)
	if err != nil {
		t.Fatalf("Responses API 流式调用失败: %v", err)
	}
	if capturedPath != "/v1/responses" {
		t.Fatalf("请求路径应为 /v1/responses，实际 %q", capturedPath)
	}
	if capturedBody["max_output_tokens"] != float64(12000) {
		t.Fatalf("输出上限未正确传入: %#v", capturedBody["max_output_tokens"])
	}
	if capturedBody["instructions"] != "系统规则" {
		t.Fatalf("instructions 未正确传入: %#v", capturedBody["instructions"])
	}
	if text != "我来查一下。" || outText.String() != text {
		t.Fatalf("文本增量解析异常: %q", text)
	}
	if reasoning != "先定位函数定义" || thinkingDone != "先定位函数定义" {
		t.Fatalf("思考摘要解析异常: %q / %q", reasoning, thinkingDone)
	}
	if len(calls) != 1 || calls[0].ID != "call_42" || calls[0].Function.Name != "grep_search" || calls[0].Function.Arguments != `{"pattern":"foo"}` {
		t.Fatalf("工具调用解析异常: %#v", calls)
	}
	if gotUsage.Prompt != 120 || gotUsage.Completion != 35 || gotUsage.Total != 155 {
		t.Fatalf("用量解析异常: %#v", gotUsage)
	}
}
