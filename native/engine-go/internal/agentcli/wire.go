// wire.go 提供本地 CLI 子进程的生命周期管理与基于 stdio 的 JSON 行协议收发封装。
package agentcli

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"time"

	"xingzhou-agent/native/engine-go/internal/workspace"
)

type fields = map[string]any

// frame 表示从本地 CLI stdout 读取的一帧 JSON 消息，兼容 JSON-RPC 与 Pi RPC 字段。
type frame struct {
	ID     json.RawMessage
	Method string
	Params json.RawMessage
	Result json.RawMessage
	Error  *struct{ Message string }
	Type   string
	Data   json.RawMessage
}

// wire 封装单个 CLI 子进程及其 stdin/stdout 异步读写通道与进程组清理。
type wire struct {
	ctx     context.Context
	cancel  context.CancelFunc
	cmd     *exec.Cmd
	stdin   io.WriteCloser
	writer  *json.Encoder
	frames  chan json.RawMessage
	done    chan struct{}
	exitErr error
	id      int
	jsonRPC bool
}

// start 在独立进程组中启动本地 CLI 并开启后台读取协程，取消时强杀整组以防孤儿进程。
func start(ctx context.Context, cfg Config, cwd string, defaultArgs ...string) (*wire, error) {
	ctx, cancel := context.WithCancel(ctx)
	cmd := workspace.LocalTool(ctx, cfg.Executable, append(append([]string(nil), cfg.Args...), defaultArgs...)...)
	cmd.Dir = cwd
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); err != nil {
			return os.ErrProcessDone
		}
		return nil
	}
	cmd.WaitDelay = time.Second
	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err == nil {
		err = cmd.Start()
	}
	if err != nil {
		cancel()
		_ = stdin.Close()
		if stdout != nil {
			_ = stdout.Close()
		}
		return nil, fmt.Errorf("无法启动 %s：%w", cfg.Name, err)
	}
	w := &wire{ctx: ctx, cancel: cancel, cmd: cmd, stdin: stdin, writer: json.NewEncoder(stdin),
		frames: make(chan json.RawMessage, 64), done: make(chan struct{}), jsonRPC: cfg.Kind == "acp"}
	go w.read(stdout)
	return w, nil
}

// read 按行扫描子进程 stdout 中的合法 JSON 帧并推送到 channel，退出时记录进程错误。
func (w *wire) read(stdout io.Reader) {
	scan := bufio.NewScanner(stdout)
	scan.Buffer(make([]byte, 32*1024), 8*1024*1024)
scanLoop:
	for scan.Scan() {
		if !json.Valid(scan.Bytes()) {
			continue
		}
		select {
		case w.frames <- append(json.RawMessage(nil), scan.Bytes()...):
		case <-w.ctx.Done():
			break scanLoop
		}
	}
	if scan.Err() != nil {
		w.cancel()
	}
	w.exitErr = errors.Join(scan.Err(), w.cmd.Wait())
	close(w.done)
	close(w.frames)
}

// close 取消上下文、关闭 stdin 并等待读取协程与子进程完全退出。
func (w *wire) close() {
	w.cancel()
	_ = w.stdin.Close()
	<-w.done
}

// next 读取下一帧消息，并在上下文取消或子进程提前退出时返回明确错误。
func (w *wire) next() (frame, json.RawMessage, error) {
	return w.nextCtx(w.ctx)
}

// nextCtx 在单轮上下文或进程生命周期上下文任一取消时返回，用于常驻会话在不杀进程的前提下中止当前轮。
func (w *wire) nextCtx(ctx context.Context) (frame, json.RawMessage, error) {
	if ctx == nil {
		ctx = w.ctx
	}
	select {
	case <-ctx.Done():
		return frame{}, nil, ctx.Err()
	case <-w.ctx.Done():
		return frame{}, nil, w.ctx.Err()
	case raw, ok := <-w.frames:
		if !ok {
			if err := w.ctx.Err(); err != nil {
				return frame{}, nil, err
			}
			if w.exitErr != nil {
				return frame{}, nil, fmt.Errorf("本地 CLI 提前退出：%w", w.exitErr)
			}
			return frame{}, nil, errors.New("本地 CLI 在完成请求前已退出")
		}
		var f frame
		err := json.Unmarshal(raw, &f)
		return f, raw, err
	}
}

// send 序列化并写入一条消息到子进程 stdin，ACP 模式下自动补全 jsonrpc 2.0 字段。
func (w *wire) send(body fields) error {
	if w.jsonRPC {
		body["jsonrpc"] = "2.0"
	}
	return w.writer.Encode(body)
}

// call 发送 JSON-RPC 请求并等待同 ID 响应，期间将服务端通知或反向请求交由 event 处理。
func (w *wire) call(method string, params fields, out any, event func(frame) error) error {
	return w.callCtx(w.ctx, method, params, out, event)
}

// callCtx 与 call 相同，但等待响应与事件时响应单轮上下文取消。
func (w *wire) callCtx(ctx context.Context, method string, params fields, out any, event func(frame) error) error {
	w.id++
	if err := w.send(fields{"id": w.id, "method": method, "params": params}); err != nil {
		return err
	}
	wantID := strconv.Itoa(w.id)
	for {
		f, _, err := w.nextCtx(ctx)
		if err != nil {
			return err
		}
		if f.Method == "" && string(f.ID) == wantID {
			if f.Error != nil {
				return fmt.Errorf("%s：%s", method, f.Error.Message)
			}
			if out == nil {
				return nil
			}
			return json.Unmarshal(f.Result, out)
		}
		if event != nil {
			if err := event(f); err != nil {
				return err
			}
		} else if err := w.reject(f); err != nil {
			return err
		}
	}
}

// reject 对未实现的客户端反向 RPC 请求回传 -32601 错误，避免服务端一直等待。
func (w *wire) reject(f frame) error {
	if f.Method == "" || len(f.ID) == 0 || string(f.ID) == "null" {
		return nil
	}
	return w.send(fields{"id": f.ID, "error": fields{"code": -32601, "message": "Unsupported client request"}})
}
