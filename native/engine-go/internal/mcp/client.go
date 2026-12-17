// Package mcp 管理一次任务内的本地 stdio 工具。
package mcp

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os/exec"
	"regexp"
	"time"
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/settings"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

// client 维护单个本地 MCP stdio 子进程及其 JSON-RPC 读写句柄。
type client struct {
	cmd *exec.Cmd
	in  io.WriteCloser
	out *bufio.Scanner
	id  int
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

// close 关闭子进程标准输入并强制结束进程，避免任务结束后残留后台进程。
func (c *client) close() {
	c.in.Close()
	c.cmd.Process.Kill()
	c.cmd.Wait()
}

// exchange 发送一条 JSON-RPC 2.0 请求并等待同 ID 响应，期间自动应答服务端 ping。
func (c *client) exchange(method string, params any, out any) error {
	c.id++
	if err := json.NewEncoder(c.in).Encode(map[string]any{"jsonrpc": "2.0", "id": c.id, "method": method, "params": params}); err != nil {
		return err
	}
	for c.out.Scan() {
		var frame struct {
			ID     int
			Method string
			Result json.RawMessage
			Error  *struct{ Message string }
		}
		if err := json.Unmarshal(c.out.Bytes(), &frame); err != nil {
			return err
		}
		if frame.Method != "" {
			if frame.Method == "ping" {
				_ = json.NewEncoder(c.in).Encode(map[string]any{"jsonrpc": "2.0", "id": frame.ID, "result": struct{}{}})
			}
			continue
		}
		if frame.ID != c.id {
			continue
		}
		if frame.Error != nil {
			return fmt.Errorf("MCP %s: %s", method, frame.Error.Message)
		}
		return json.Unmarshal(frame.Result, out)
	}
	if err := c.out.Err(); err != nil {
		return err
	}
	return io.ErrUnexpectedEOF
}
// Call 通过 MCP tools/call 执行对应远端工具，优先返回结构化结果。
func (b Binding) Call(args string) (any, error) {
	var result struct {
		IsError           bool
		Content           []map[string]any
		StructuredContent any
	}
	if err := b.c.exchange("tools/call", map[string]any{"name": b.name, "arguments": json.RawMessage(args)}, &result); err != nil {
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
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	c := &client{cmd: cmd, in: in, out: bufio.NewScanner(out)}
	c.out.Buffer(nil, 8<<20)
	timer := time.AfterFunc(12*time.Second, func() { cmd.Process.Kill() })
	defer timer.Stop()
	tools, err := c.discover()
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
// discover 执行 MCP initialize 握手并分页拉取服务端暴露的全部工具定义。
func (c *client) discover() ([]tool, error) {
	var hello struct{ ProtocolVersion string }
	params := map[string]any{"protocolVersion": "2025-06-18", "capabilities": struct{}{}, "clientInfo": map[string]string{"name": "xingzhou", "version": "1"}}
	if err := c.exchange("initialize", params, &hello); err != nil {
		return nil, err
	}
	if err := json.NewEncoder(c.in).Encode(map[string]string{"jsonrpc": "2.0", "method": "notifications/initialized"}); err != nil {
		return nil, err
	}
	var all []tool
	query := map[string]string{}
	for {
		var list struct {
			Tools      []tool
			NextCursor string
		}
		if err := c.exchange("tools/list", query, &list); err != nil {
			return nil, err
		}
		all = append(all, list.Tools...)
		if list.NextCursor == "" {
			return all, nil
		}
		query["cursor"] = list.NextCursor
	}
}
