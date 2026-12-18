package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/settings"
)

// TestHelperMCPProcess 作为测试用的极简 MCP stdio 服务进程。
func TestHelperMCPProcess(t *testing.T) {
	if os.Getenv("XZ_MCP_HELPER") != "1" {
		return
	}
	scanner := bufio.NewScanner(os.Stdin)
	writer := bufio.NewWriter(os.Stdout)
	send := func(value any) {
		raw, _ := json.Marshal(value)
		_, _ = writer.Write(raw)
		_ = writer.WriteByte('\n')
		_ = writer.Flush()
	}
	for scanner.Scan() {
		var req struct {
			ID     json.RawMessage
			Method string
		}
		if json.Unmarshal(scanner.Bytes(), &req) != nil || len(req.ID) == 0 {
			continue
		}
		switch req.Method {
		case "initialize":
			send(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"protocolVersion": "2025-06-18"}})
		case "tools/list":
			send(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
				"tools": []map[string]any{{
					"name":        "echo",
					"description": "echo",
					"inputSchema": map[string]any{"type": "object"},
				}},
			}})
		case "tools/call":
			var params struct {
				Name      string          `json:"name"`
				Arguments json.RawMessage `json:"arguments"`
			}
			_ = json.Unmarshal(mustField(scanner.Bytes(), "params"), &params)
			if strings.Contains(string(params.Arguments), "hang") {
				// 不回应工具调用，模拟卡死的 MCP 服务。
				continue
			}
			// 先发一条字符串 ID 的服务端 ping 请求，只有客户端按原 ID 正确应答才返回成功。
			send(map[string]any{"jsonrpc": "2.0", "id": "srv-ping-1", "method": "ping"})
			if !scanner.Scan() {
				os.Exit(0)
			}
			var pong struct {
				ID json.RawMessage
			}
			if json.Unmarshal(scanner.Bytes(), &pong) != nil || !bytes.Equal(bytes.TrimSpace(pong.ID), []byte(`"srv-ping-1"`)) {
				send(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"isError": true, "content": []any{}}})
				continue
			}
			send(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
				"structuredContent": map[string]any{"ok": true},
			}})
		}
	}
	os.Exit(0)
}

// mustField 从 JSON 对象中提取指定字段的原始值。
func mustField(raw []byte, key string) json.RawMessage {
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil {
		return nil
	}
	return fields[key]
}

func connectHelper(t *testing.T) *Session {
	t.Helper()
	t.Setenv("XZ_MCP_HELPER", "1")
	session := &Session{}
	server := settings.Server{
		Name:    "helper",
		Command: os.Args[0],
		Args:    []string{"-test.run=TestHelperMCPProcess"},
		Enabled: true,
	}
	// 子进程由 CommandContext 绑定到该 ctx，必须等会话关闭后再取消，否则会提前终止测试服务。
	ctx, cancel := context.WithCancel(context.Background())
	if err := session.Connect(ctx, server, t.TempDir()); err != nil {
		cancel()
		t.Fatalf("连接测试 MCP 失败: %v", err)
	}
	t.Cleanup(func() {
		session.Close()
		cancel()
	})
	return session
}

func TestCallHandlesStringServerRequestID(t *testing.T) {
	session := connectHelper(t)
	key := ""
	for name := range session.ByName {
		if strings.HasSuffix(name, "_echo") {
			key = name
		}
	}
	if key == "" {
		t.Fatalf("未发现 echo 工具: %v", session.ByName)
	}
	result, err := session.ByName[key].Call(context.Background(), `{"x":1}`)
	if err != nil {
		t.Fatalf("调用 echo 失败: %v", err)
	}
	obj, ok := result.(map[string]any)
	if !ok || obj["ok"] != true {
		t.Fatalf("echo 返回值异常: %#v", result)
	}
}

func TestCallTimeoutKillsHungServer(t *testing.T) {
	prev := mcpCallTimeout
	mcpCallTimeout = 120 * time.Millisecond
	t.Cleanup(func() { mcpCallTimeout = prev })

	session := connectHelper(t)
	key := ""
	for name := range session.ByName {
		if strings.HasSuffix(name, "_echo") {
			key = name
		}
	}
	if key == "" {
		t.Fatalf("未发现 echo 工具: %v", session.ByName)
	}
	start := time.Now()
	_, err := session.ByName[key].Call(context.Background(), `{"hang":true}`)
	if err == nil || !strings.Contains(err.Error(), "超时") {
		t.Fatalf("卡死调用应返回超时错误，实际: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("超时取消耗时过长: %v", elapsed)
	}
	// 取消后子进程应已被终止，Close 能立即完成并回收。
	done := make(chan struct{})
	go func() {
		session.Close()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("超时后关闭 MCP 会话仍被阻塞")
	}
}
