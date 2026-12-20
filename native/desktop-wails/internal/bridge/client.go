// Go 引擎子进程桥接客户端：通过 stdio JSON Lines 协议完成握手、请求转发、事件分发与生命周期管理。
package bridge

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// 协议版本号与单帧最大字节数上限（18 MiB）。
const (
	ProtocolVersion = 1
	MaxFrameBytes   = 18 * 1024 * 1024
)

// CallError 封装 Go 引擎返回的协议错误码与中文提示。
type CallError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Error 实现 error 接口，优先返回引擎给出的中文错误提示。
func (e *CallError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return fmt.Sprintf("引擎返回错误（%s）", e.Code)
}

// Callbacks 用于将引擎推送事件、连接状态和 stderr 日志转发给上层外壳。
type Callbacks struct {
	OnConnected         func(hello json.RawMessage)
	OnDisconnected      func(reason string)
	OnEvent             func(event json.RawMessage)
	OnSubscriptionError func(taskID string, errPayload json.RawMessage)
	OnStderr            func(line string)
}

type pendingCall struct {
	ch chan callOutcome
}

type callOutcome struct {
	result json.RawMessage
	err    error
}

// Client 管理单个常驻 xingzhou-engine 子进程及其 JSON Lines 双向管道。
type Client struct {
	binaryPath string
	mode       string
	dataDir    string
	extraEnv   map[string]string
	callbacks  Callbacks

	mu        sync.Mutex
	startMu   sync.Mutex
	cmd       *exec.Cmd
	done      chan struct{}
	stdin     io.WriteCloser
	helloRaw  json.RawMessage
	stopping  bool
	pending   map[string]*pendingCall
	reqSeq    atomic.Uint64
	writeMu   sync.Mutex
	stderrBuf []string
}

// NewClient 创建引擎进程桥接客户端。
func NewClient(binaryPath, mode, dataDir string, extraEnv map[string]string, cb Callbacks) *Client {
	if mode == "live" || mode == "" {
		mode = "core"
	}
	return &Client{
		binaryPath: binaryPath,
		mode:       mode,
		dataDir:    dataDir,
		extraEnv:   extraEnv,
		callbacks:  cb,
		pending:    make(map[string]*pendingCall),
	}
}

// ResolveEngineBinary 按打包态优先、开发态兜底定位 xingzhou-engine 二进制。
func ResolveEngineBinary(explicit string) (string, error) {
	if explicit != "" {
		abs, err := filepath.Abs(explicit)
		if err == nil && fileExists(abs) {
			return abs, nil
		}
		return "", fmt.Errorf("未找到指定的引擎二进制：%s", explicit)
	}
	if envBin := os.Getenv("XINGZHOU_ENGINE_BIN"); envBin != "" {
		abs, err := filepath.Abs(envBin)
		if err == nil && fileExists(abs) {
			return abs, nil
		}
	}
	// 打包态：位于 .app/Contents/MacOS/xingzhou-engine
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		for _, candidate := range []string{
			filepath.Join(exeDir, "xingzhou-engine"),
			filepath.Join(exeDir, "..", "Resources", "bin", "xingzhou-engine"),
		} {
			if fileExists(candidate) {
				return filepath.Clean(candidate), nil
			}
		}
	}
	// 开发态：向上查找 native/engine-go/dist/xingzhou-engine
	cwd, _ := os.Getwd()
	for _, rel := range []string{
		filepath.Join(cwd, "..", "engine-go", "dist", "xingzhou-engine"),
		filepath.Join(cwd, "native", "engine-go", "dist", "xingzhou-engine"),
	} {
		if abs, err := filepath.Abs(rel); err == nil && fileExists(abs) {
			return abs, nil
		}
	}
	return "", errors.New("未找到 xingzhou-engine，请先编译 native/engine-go")
}

// fileExists 检查路径是否存在且为常规文件（非目录）。
func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

// Start 启动子进程并完成协议 v1 握手；并发调用串行执行，避免返回尚未赋值的握手结果。
func (c *Client) Start(ctx context.Context) (json.RawMessage, error) {
	c.startMu.Lock()
	defer c.startMu.Unlock()
	c.mu.Lock()
	if c.cmd != nil {
		raw := c.helloRaw
		c.mu.Unlock()
		return raw, nil
	}
	c.stopping = false
	c.helloRaw = nil

	args := []string{"--mode", c.mode}
	if c.dataDir != "" {
		args = append(args, "--data-dir", c.dataDir)
	}
	cmd := exec.Command(c.binaryPath, args...)
	if len(c.extraEnv) > 0 {
		env := os.Environ()
		for k, v := range c.extraEnv {
			env = append(env, fmt.Sprintf("%s=%s", k, v))
		}
		cmd.Env = env
	}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		c.mu.Unlock()
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stdin.Close()
		c.mu.Unlock()
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		stdin.Close()
		c.mu.Unlock()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		c.mu.Unlock()
		return nil, fmt.Errorf("无法启动引擎进程：%w", err)
	}

	done := make(chan struct{})
	c.cmd = cmd
	c.done = done
	c.stdin = stdin
	c.mu.Unlock()

	// 等 stdout/stderr 读到 EOF 后再调用 cmd.Wait 回收进程，避免管道未读完时丢失尾部输出。
	var readers sync.WaitGroup
	readers.Add(2)
	go c.readStdout(stdout, &readers)
	go c.readStderr(stderr, &readers)
	go c.waitExit(cmd, done, &readers)

	helloCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	helloRaw, err := c.callRaw(helloCtx, "hello", json.RawMessage(`{"protocolVersion":1}`), true)
	if err != nil {
		c.Stop()
		return nil, err
	}
	c.mu.Lock()
	c.helloRaw = helloRaw
	c.mu.Unlock()

	if c.callbacks.OnConnected != nil {
		c.callbacks.OnConnected(helloRaw)
	}
	return helloRaw, nil
}

// HelloResult 返回当前连接的握手响应快照（未连接时为 nil）。
func (c *Client) HelloResult() json.RawMessage {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.helloRaw
}

// Restart 优雅停机后重新拉起引擎进程。
func (c *Client) Restart(ctx context.Context) (json.RawMessage, error) {
	c.Stop()
	return c.Start(ctx)
}

// Stop 关闭写端触发 Go 引擎优雅退出，超时后强制结束。
func (c *Client) Stop() {
	c.mu.Lock()
	c.stopping = true
	cmd := c.cmd
	done := c.done
	stdin := c.stdin
	c.cmd = nil
	c.done = nil
	c.stdin = nil
	c.helloRaw = nil
	c.failAllPendingLocked(&CallError{Code: "disconnected", Message: "引擎连接已关闭。"})
	c.mu.Unlock()

	if stdin != nil {
		_ = stdin.Close()
	}
	if cmd != nil && done != nil {
		select {
		case <-done:
		case <-time.After(1500 * time.Millisecond):
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
			<-done
		}
	}
}

// Call 发送协议请求并等待 JSON 响应。
func (c *Client) Call(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error) {
	return c.callRaw(ctx, method, params, false)
}

// callRaw 序列化单条 JSON Lines 请求写入引擎 stdin，并阻塞等待对应响应或超时。
func (c *Client) callRaw(ctx context.Context, method string, params json.RawMessage, isHello bool) (json.RawMessage, error) {
	c.mu.Lock()
	if c.cmd == nil || c.stdin == nil {
		c.mu.Unlock()
		return nil, &CallError{Code: "disconnected", Message: "引擎未运行，请点击重新连接。"}
	}
	if !isHello && len(c.helloRaw) == 0 {
		c.mu.Unlock()
		return nil, &CallError{Code: "handshake_required", Message: "引擎尚未完成握手。"}
	}
	reqID := fmt.Sprintf("w-%d", c.reqSeq.Add(1))
	pending := &pendingCall{ch: make(chan callOutcome, 1)}
	c.pending[reqID] = pending
	stdin := c.stdin
	c.mu.Unlock()

	envelope := struct {
		ID     string          `json:"id"`
		Method string          `json:"method"`
		Params json.RawMessage `json:"params,omitempty"`
	}{
		ID:     reqID,
		Method: method,
	}
	if len(params) > 0 && string(params) != "null" {
		envelope.Params = params
	}
	line, err := json.Marshal(envelope)
	if err != nil {
		c.removePending(reqID)
		return nil, err
	}
	line = append(line, '\n')
	if len(line) > MaxFrameBytes {
		c.removePending(reqID)
		return nil, &CallError{Code: "capacity_exceeded", Message: "请求体积超过 18 MiB 单帧上限。"}
	}

	c.writeMu.Lock()
	_, writeErr := stdin.Write(line)
	c.writeMu.Unlock()
	if writeErr != nil {
		c.removePending(reqID)
		return nil, &CallError{Code: "disconnected", Message: "写入引擎管道失败。"}
	}

	select {
	case outcome := <-pending.ch:
		return outcome.result, outcome.err
	case <-ctx.Done():
		c.removePending(reqID)
		return nil, &CallError{Code: "timeout", Message: fmt.Sprintf("请求 %s 超时。", method)}
	}
}

// readStdout 持续按行读取引擎 stdout，并将每帧数据交由 handleFrame 分发。
func (c *Client) readStdout(stdout io.Reader, readers *sync.WaitGroup) {
	defer readers.Done()
	reader := bufio.NewReaderSize(stdout, 256*1024)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			c.handleFrame(line)
		}
		if err != nil {
			break
		}
	}
}

// readStderr 读取引擎 stderr 日志，缓存最近 200 行并透传给上层回调。
func (c *Client) readStderr(stderr io.Reader, readers *sync.WaitGroup) {
	defer readers.Done()
	scanner := bufio.NewScanner(stderr)
	scanner.Buffer(make([]byte, 16*1024), 256*1024)
	for scanner.Scan() {
		line := scanner.Text()
		c.mu.Lock()
		if len(c.stderrBuf) >= 200 {
			c.stderrBuf = c.stderrBuf[1:]
		}
		c.stderrBuf = append(c.stderrBuf, line)
		c.mu.Unlock()
		if c.callbacks.OnStderr != nil {
			c.callbacks.OnStderr(line)
		}
	}
}

// waitExit 等待管道读完并回收子进程，清理连接状态、唤醒挂起请求并通知上层断连。
func (c *Client) waitExit(cmd *exec.Cmd, done chan struct{}, readers *sync.WaitGroup) {
	readers.Wait()
	err := cmd.Wait()
	close(done)
	c.mu.Lock()
	if c.stopping || c.cmd != cmd {
		c.mu.Unlock()
		return
	}
	c.cmd = nil
	c.stdin = nil
	c.helloRaw = nil
	reason := "Go 引擎进程已退出，可点击重新连接恢复。"
	if err != nil {
		reason = fmt.Sprintf("Go 引擎异常退出（%v），可点击重新连接恢复。", err)
		// 把引擎 stderr 的最后几行附在提示里，界面和日志可直接看到崩溃原因。
		if tail := stderrTail(c.stderrBuf, 3); tail != "" {
			reason = fmt.Sprintf("Go 引擎异常退出（%v）：%s。可点击重新连接恢复。", err, tail)
		}
	}
	c.failAllPendingLocked(&CallError{Code: "disconnected", Message: reason})
	c.mu.Unlock()

	if c.callbacks.OnDisconnected != nil {
		c.callbacks.OnDisconnected(reason)
	}
}

// handleFrame 解析引擎下发的 JSON 帧，按类型分别路由响应、实时事件与订阅错误。
func (c *Client) handleFrame(line []byte) {
	var frame struct {
		Type   string          `json:"type"`
		ID     string          `json:"id"`
		TaskID string          `json:"taskId"`
		Result json.RawMessage `json:"result"`
		Event  json.RawMessage `json:"event"`
		Error  *CallError      `json:"error"`
		RawErr json.RawMessage `json:"-"`
	}
	if err := json.Unmarshal(line, &frame); err != nil {
		return
	}
	switch frame.Type {
	case "response":
		p := c.removePending(frame.ID)
		if p == nil {
			return
		}
		if frame.Error != nil {
			p.ch <- callOutcome{err: frame.Error}
		} else {
			p.ch <- callOutcome{result: frame.Result}
		}
	case "event":
		if c.callbacks.OnEvent != nil && len(frame.Event) > 0 {
			c.callbacks.OnEvent(frame.Event)
		}
	case "subscription_error":
		if c.callbacks.OnSubscriptionError != nil {
			errBytes, _ := json.Marshal(frame.Error)
			c.callbacks.OnSubscriptionError(frame.TaskID, errBytes)
		}
	}
}

// removePending 从挂起请求表中取出并删除指定请求 ID 对应的等待通道。
func (c *Client) removePending(id string) *pendingCall {
	c.mu.Lock()
	defer c.mu.Unlock()
	p := c.pending[id]
	delete(c.pending, id)
	return p
}

// stderrTail 提取崩溃摘要：优先取 panic/fatal 行及其后一行，否则取最后 n 行，合并为单行并截断。
func stderrTail(lines []string, n int) string {
	if len(lines) == 0 || n <= 0 {
		return ""
	}
	picked := make([]string, 0, n)
	for i, line := range lines {
		lower := strings.ToLower(line)
		if strings.HasPrefix(lower, "panic:") || strings.HasPrefix(lower, "fatal error:") {
			picked = append(picked, line)
			for j := i + 1; j < len(lines) && len(picked) < n; j++ {
				if text := strings.TrimSpace(lines[j]); text != "" {
					picked = append(picked, text)
				}
			}
			break
		}
	}
	if len(picked) == 0 {
		start := len(lines) - n
		if start < 0 {
			start = 0
		}
		for _, line := range lines[start:] {
			if text := strings.TrimSpace(line); text != "" {
				picked = append(picked, text)
			}
		}
	}
	joined := strings.Join(picked, " | ")
	if len(joined) > 240 {
		joined = joined[:240] + "…"
	}
	return joined
}

// failAllPendingLocked 在锁内批量结束所有挂起请求，向其投递指定错误。
func (c *Client) failAllPendingLocked(err error) {
	for id, p := range c.pending {
		delete(c.pending, id)
		p.ch <- callOutcome{err: err}
	}
}
