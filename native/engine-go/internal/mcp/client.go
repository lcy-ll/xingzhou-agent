// Package mcp 管理一次任务内的本地 stdio 工具。
package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os/exec"
	"regexp"
	"strconv"
	"sync"
	"syscall"
	"time"
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/settings"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

// mcpCallTimeout 限制单次 MCP 工具调用时长；超时或调用方取消时终止子进程以解除阻塞读取。
var mcpCallTimeout = 2 * time.Minute

const maxDiscoverPages = 20

// client 维护单个本地 MCP stdio 子进程及其 JSON-RPC 读写句柄。
type client struct {
	cmd     *exec.Cmd
	in      io.WriteCloser
	outFile io.Closer
	out     *bufio.Scanner
	id      int
	mu      sync.Mutex
	closed  sync.Once
}

// Binding 将注册给模型的工具名绑定到对应的 MCP 子进程和远端原始工具名。
type Binding struct {
	c    *client
	name string
}

// Session 管理单次任务内连接的所有 MCP 服务及汇总后的模型工具定义。
type Session struct {
	clients []*client
	Tools   []model.Tool
	ByName  map[string]Binding
}

// Close 关闭并清理本会话启动的所有 MCP 子进程。
func (s *Session) Close() {
	for _, c := range s.clients {
		c.close()
	}
}

// close 先向进程组发强杀信号并关闭 stdio 管道（不预先抢占 c.mu，避免与阻塞中的 exchange 死锁），再等待子进程回收。
func (c *client) close() {
	c.closed.Do(func() {
		c.killProcess()
		if c.in != nil {
			_ = c.in.Close()
		}
		if c.outFile != nil {
			_ = c.outFile.Close()
		}
		_ = c.cmd.Wait()
	})
}

// killProcess 在关闭、调用超时或取消时终止整个 MCP 进程组（含 npx/uvx 等孙进程），让阻塞中的管道读取立即返回。
func (c *client) killProcess() {
	if c.cmd != nil && c.cmd.Process != nil {
		if err := syscall.Kill(-c.cmd.Process.Pid, syscall.SIGKILL); err != nil {
			_ = c.cmd.Process.Kill()
		}
	}
}

// rawIDMatches 比较 JSON-RPC 响应 ID 与当前请求的数值 ID，兼容服务端按规范回显字符串 ID。
func rawIDMatches(raw json.RawMessage, expected string) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return false
	}
	if string(trimmed) == expected {
		return true
	}
	var text string
	return json.Unmarshal(trimmed, &text) == nil && text == expected
}

// exchange 发送一条 JSON-RPC 2.0 请求并等待同 ID 响应，期间自动应答服务端 ping。
// 调用期间持有互斥锁串行化读写；ctx 取消或超时会终止子进程并解除阻塞读取。
func (c *client) exchange(ctx context.Context, method string, params any, out any) error {
	if ctx == nil {
		ctx = context.Background()
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("MCP %s 已取消或超时: %w", method, err)
	}
	c.id++
	reqID := c.id
	expectedID := strconv.Itoa(reqID)
	if err := json.NewEncoder(c.in).Encode(map[string]any{"jsonrpc": "2.0", "id": reqID, "method": method, "params": params}); err != nil {
		return err
	}
	stopWatch := make(chan struct{})
	defer close(stopWatch)
	go func() {
		select {
		case <-ctx.Done():
			c.killProcess()
		case <-stopWatch:
		}
	}()
	for c.out.Scan() {
		var frame struct {
			ID     json.RawMessage
			Method string
			Result json.RawMessage
			Error  *struct{ Message string }
		}
		if err := json.Unmarshal(c.out.Bytes(), &frame); err != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return fmt.Errorf("MCP %s 已取消或超时: %w", method, ctxErr)
			}
			return err
		}
		if frame.Method != "" {
			if frame.Method == "ping" && len(frame.ID) > 0 {
				_ = json.NewEncoder(c.in).Encode(map[string]any{"jsonrpc": "2.0", "id": frame.ID, "result": struct{}{}})
			}
			continue
		}
		if !rawIDMatches(frame.ID, expectedID) {
			continue
		}
		if frame.Error != nil {
			return fmt.Errorf("MCP %s: %s", method, frame.Error.Message)
		}
		return json.Unmarshal(frame.Result, out)
	}
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("MCP %s 已取消或超时: %w", method, err)
	}
	if err := c.out.Err(); err != nil {
		return err
	}
	return io.ErrUnexpectedEOF
}

// Call 通过 MCP tools/call 执行对应远端工具，优先返回结构化结果；超时或 ctx 取消时终止子进程。
func (b Binding) Call(ctx context.Context, args string) (any, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	callCtx, cancel := context.WithTimeout(ctx, mcpCallTimeout)
	defer cancel()
	var result struct {
		IsError           bool
		Content           []map[string]any
		StructuredContent any
	}
	if err := b.c.exchange(callCtx, "tools/call", map[string]any{"name": b.name, "arguments": json.RawMessage(args)}, &result); err != nil {
		return nil, err
	}
	if result.IsError {
		return nil, fmt.Errorf("MCP %s: %v", b.name, result.Content)
	}
	if result.StructuredContent != nil {
		return result.StructuredContent, nil
	}
	return result.Content, nil
}

type tool struct {
	Name, Description string
	InputSchema       map[string]any
}

var invalidName = regexp.MustCompile("[^a-zA-Z0-9_-]")

// Connect 启动一个本地 MCP stdio 服务并在 12 秒超时内完成握手与工具注册。
func (s *Session) Connect(ctx context.Context, server settings.Server, dir string) error {
	cmd := workspace.LocalTool(ctx, server.Command, server.Args...)
	cmd.Dir = dir
	cmd.Env = append(cmd.Env, "PWD="+dir)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		_ = in.Close()
		return err
	}
	if err := cmd.Start(); err != nil {
		_ = in.Close()
		_ = out.Close()
		return err
	}
	c := &client{cmd: cmd, in: in, outFile: out, out: bufio.NewScanner(out)}
	c.out.Buffer(nil, 8<<20)
	timer := time.AfterFunc(12*time.Second, c.killProcess)
	defer timer.Stop()
	tools, err := c.discover(ctx)
	if err != nil {
		c.close()
		return err
	}
	s.clients = append(s.clients, c)
	if s.ByName == nil {
		s.ByName = map[string]Binding{}
	}
	for _, t := range tools {
		name := "mcp_" + server.Name + "_" + invalidName.ReplaceAllString(t.Name, "_")
		if len(name) > 64 || s.ByName[name].c != nil {
			name = fmt.Sprintf("mcp_%s_%d_%s", server.Name, len(s.ByName), invalidName.ReplaceAllString(t.Name, "_"))
			name = name[:min(64, len(name))]
		}
		s.Tools = append(s.Tools, model.Tool{Type: "function", Function: model.ToolDefinition{Name: name, Description: "[" + server.Name + "] " + t.Description, Parameters: t.InputSchema}})
		s.ByName[name] = Binding{c, t.Name}
	}
	return nil
}

// discover 执行 MCP initialize 握手并分页拉取服务端暴露的全部工具定义（限制最大页数并防止 cursor 死循环）。
func (c *client) discover(ctx context.Context) ([]tool, error) {
	var hello struct{ ProtocolVersion string }
	params := map[string]any{"protocolVersion": "2025-06-18", "capabilities": struct{}{}, "clientInfo": map[string]string{"name": "xingzhou", "version": "1"}}
	if err := c.exchange(ctx, "initialize", params, &hello); err != nil {
		return nil, err
	}
	c.mu.Lock()
	err := json.NewEncoder(c.in).Encode(map[string]string{"jsonrpc": "2.0", "method": "notifications/initialized"})
	c.mu.Unlock()
	if err != nil {
		return nil, err
	}
	var all []tool
	query := map[string]string{}
	seenCursors := map[string]bool{}
	for page := 0; page < maxDiscoverPages; page++ {
		var list struct {
			Tools      []tool
			NextCursor string
		}
		if err := c.exchange(ctx, "tools/list", query, &list); err != nil {
			return nil, err
		}
		all = append(all, list.Tools...)
		if list.NextCursor == "" || seenCursors[list.NextCursor] {
			return all, nil
		}
		seenCursors[list.NextCursor] = true
		query["cursor"] = list.NextCursor
	}
	return all, nil
}
