package bridge

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func buildTestEngine(t *testing.T) string {
	t.Helper()
	if existing := os.Getenv("XINGZHOU_ENGINE_BIN"); existing != "" {
		return existing
	}
	out := filepath.Join(t.TempDir(), "xingzhou-engine")
	goDir, err := filepath.Abs(filepath.Join("..", "..", "..", "engine-go"))
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("go", "build", "-trimpath", "-o", out, "./cmd/engine")
	cmd.Dir = goDir
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("编译测试引擎失败: %v\n%s", err, string(output))
	}
	return out
}

func TestBridgeMockLifecycleAndEvents(t *testing.T) {
	bin := buildTestEngine(t)

	var (
		mu       sync.Mutex
		events   []string
		finished = make(chan struct{}, 1)
	)
	client := NewClient(bin, "mock", "", nil, Callbacks{
		OnEvent: func(raw json.RawMessage) {
			var ev struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(raw, &ev) == nil {
				mu.Lock()
				events = append(events, ev.Type)
				mu.Unlock()
				if ev.Type == "task.finished" {
					select {
					case finished <- struct{}{}:
					default:
					}
				}
			}
		},
	})
	defer client.Stop()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	helloRaw, err := client.Start(ctx)
	if err != nil {
		t.Fatalf("握手失败: %v", err)
	}
	var hello struct {
		ProtocolVersion int    `json:"protocolVersion"`
		Mode            string `json:"mode"`
	}
	if err := json.Unmarshal(helloRaw, &hello); err != nil || hello.ProtocolVersion != 1 || hello.Mode != "mock" {
		t.Fatalf("握手响应异常: %s", string(helloRaw))
	}

	// 新建聊天并发送消息，验证流式事件推送到 OnEvent
	chatRaw, err := client.Call(ctx, "chat.create", json.RawMessage(`{"projectId":null}`))
	if err != nil {
		t.Fatalf("chat.create 失败: %v", err)
	}
	var chat struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(chatRaw, &chat)

	sendParams, _ := json.Marshal(map[string]any{
		"chatId":          chat.ID,
		"clientMessageId": "bridge-test-1",
		"text":            "测试桥接流式输出",
		"scenario":        "reply",
	})
	sendRaw, err := client.Call(ctx, "chat.send", sendParams)
	if err != nil {
		t.Fatalf("chat.send 失败: %v", err)
	}
	var sendRes struct {
		Task struct {
			ID string `json:"id"`
		} `json:"task"`
		LastSeq int `json:"lastSeq"`
	}
	_ = json.Unmarshal(sendRaw, &sendRes)

	subParams, _ := json.Marshal(map[string]any{
		"taskId":   sendRes.Task.ID,
		"afterSeq": sendRes.LastSeq,
	})
	if _, err := client.Call(ctx, "task.subscribe", subParams); err != nil {
		t.Fatalf("task.subscribe 失败: %v", err)
	}

	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("等待 task.finished 超时")
	}

	mu.Lock()
	got := append([]string{}, events...)
	mu.Unlock()
	if len(got) < 2 {
		t.Fatalf("预期收到多条流式事件，实际: %v", got)
	}
}
