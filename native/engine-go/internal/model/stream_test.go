package model

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
)

func TestStreamContinuesWhileReceivingData(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		client := streamClient(t, 35*time.Minute, []streamFrame{
			{40 * time.Minute, ": ping\n\n"},
			{40 * time.Minute, "data: {\"choices\":[{\"delta\":{\"content\":\"第一段\"}}]}\n\n"},
			{40 * time.Minute, "data: {\"choices\":[{\"delta\":{\"content\":\"第二段\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"},
		})
		start := time.Now()
		var output strings.Builder
		text, _, err := client.Stream(t.Context(), "test-model", "xhigh", nil, nil,
			func(delta string) { output.WriteString(delta) }, func(Usage) {})
		if err != nil || text != "第一段第二段" || output.String() != text {
			t.Fatalf("长回复未完整返回: %q, %v", text, err)
		}
		if elapsed := time.Since(start); elapsed != 155*time.Minute {
			t.Fatalf("虚拟时间应跨过多次空闲周期: %s", elapsed)
		}
	})
}

func TestStreamTimesOutWithoutData(t *testing.T) {
	cases := []struct {
		name        string
		headerDelay time.Duration
		frames      []streamFrame
		output      string
	}{
		{name: "等待响应", headerDelay: 2 * time.Hour},
		{
			name: "回复中断流",
			frames: []streamFrame{
				{0, "data: {\"choices\":[{\"delta\":{\"content\":\"部分回复\"}}]}\n\n"},
				{2 * time.Hour, "data: [DONE]\n\n"},
			},
			output: "部分回复",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				client := streamClient(t, tc.headerDelay, tc.frames)
				start := time.Now()
				var output strings.Builder
				_, _, err := client.Stream(t.Context(), "test-model", "", nil, nil,
					func(delta string) { output.WriteString(delta) }, func(Usage) {})
				if !errors.Is(err, errStreamIdle) || time.Since(start) != streamIdleTimeout || output.String() != tc.output {
					t.Fatalf("空闲超时或部分回复处理错误: %v, %s, %q", err, time.Since(start), output.String())
				}
			})
		})
	}
}

func TestStreamCanBeStoppedBeforeIdleTimeout(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		client := streamClient(t, 0, []streamFrame{{2 * time.Hour, "data: [DONE]\n\n"}})
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		start := time.Now()
		time.AfterFunc(5*time.Minute, cancel)
		_, _, err := client.Stream(ctx, "test-model", "", nil, nil, func(string) {}, func(Usage) {})
		if !errors.Is(err, context.Canceled) || time.Since(start) != 5*time.Minute {
			t.Fatalf("停止操作未及时终止回复: %v, %s", err, time.Since(start))
		}
	})
}

type streamFrame struct {
	wait time.Duration
	data string
}

type testStreamBody struct {
	ctx    context.Context
	frames []streamFrame
	data   strings.Reader
}

func (b *testStreamBody) Read(p []byte) (int, error) {
	if b.data.Len() == 0 {
		if len(b.frames) == 0 {
			return 0, io.EOF
		}
		frame := b.frames[0]
		b.frames = b.frames[1:]
		if err := waitForStream(b.ctx, frame.wait); err != nil {
			return 0, err
		}
		b.data.Reset(frame.data)
	}
	return b.data.Read(p)
}

func (b *testStreamBody) Close() error { return nil }

type streamTransport func(*http.Request) (*http.Response, error)

func (f streamTransport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func streamClient(t *testing.T, headerDelay time.Duration, frames []streamFrame) *Client {
	t.Helper()
	client, err := New("https://example.com/v1", "")
	if err != nil {
		t.Fatal(err)
	}
	client.http.Transport = streamTransport(func(req *http.Request) (*http.Response, error) {
		req.Body.Close()
		if err := waitForStream(req.Context(), headerDelay); err != nil {
			return nil, err
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Body:       &testStreamBody{ctx: req.Context(), frames: frames},
		}, nil
	})
	return client
}

func waitForStream(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return context.Cause(ctx)
	case <-timer.C:
		return nil
	}
}

func TestStreamRetriesOnConnectionReset(t *testing.T) {
	prevDelay := retryBaseDelay
	retryBaseDelay = 5 * time.Millisecond
	t.Cleanup(func() { retryBaseDelay = prevDelay })

	client, err := New("https://example.com/v1", "sk-test")
	if err != nil {
		t.Fatal(err)
	}
	attempts := 0
	client.http.Transport = streamTransport(func(req *http.Request) (*http.Response, error) {
		req.Body.Close()
		attempts++
		if attempts == 1 {
			return nil, &net.OpError{Op: "read", Net: "tcp", Err: syscall.ECONNRESET}
		}
		sse := "data: {\"choices\":[{\"delta\":{\"content\":\"重试成功\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
			Body:       io.NopCloser(strings.NewReader(sse)),
		}, nil
	})
	text, _, err := client.Stream(t.Context(), "test-model", "", []Message{{Role: "user", Content: "hello"}}, nil, func(string) {}, func(Usage) {})
	if err != nil {
		t.Fatalf("连接重置后应重试成功，实际错误: %v", err)
	}
	if text != "重试成功" || attempts != 2 {
		t.Fatalf("重试结果异常：文本 %q，请求次数 %d", text, attempts)
	}
}

func TestStreamAllowsNilCallbacks(t *testing.T) {
	sse := "data: {\"choices\":[{\"delta\":{\"content\":\"无回调也能读\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":2,\"total_tokens\":3}}\n\ndata: [DONE]\n\n"
	text, _, _, err := readStream(strings.NewReader(sse), nil, nil, nil)
	if err != nil || text != "无回调也能读" {
		t.Fatalf("nil 回调应正常解析流：文本 %q，错误 %v", text, err)
	}
}

func TestResponsesStreamAllowsNilCallbacks(t *testing.T) {
	sse := "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"无回调\"}\n\nevent: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":1,\"output_tokens\":2,\"total_tokens\":3}}}\n\n"
	text, _, _, err := readResponsesStream(strings.NewReader(sse), nil, nil, nil)
	if err != nil || text != "无回调" {
		t.Fatalf("nil 回调应正常解析 Responses 流：文本 %q，错误 %v", text, err)
	}
}
