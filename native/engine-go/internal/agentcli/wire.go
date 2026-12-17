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

type frame struct {
	ID     json.RawMessage
	Method string
	Params json.RawMessage
	Result json.RawMessage
	Error  *struct{ Message string }
	Type   string
	Data   json.RawMessage
}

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

func (w *wire) close() {
	w.cancel()
	_ = w.stdin.Close()
	<-w.done
}

func (w *wire) next() (frame, json.RawMessage, error) {
	select {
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

func (w *wire) send(body fields) error {
	if w.jsonRPC {
		body["jsonrpc"] = "2.0"
	}
	return w.writer.Encode(body)
}

func (w *wire) call(method string, params fields, out any, event func(frame) error) error {
	w.id++
	if err := w.send(fields{"id": w.id, "method": method, "params": params}); err != nil {
		return err
	}
	wantID := strconv.Itoa(w.id)
	for {
		f, _, err := w.next()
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

func (w *wire) reject(f frame) error {
	if f.Method == "" || len(f.ID) == 0 || string(f.ID) == "null" {
		return nil
	}
	return w.send(fields{"id": f.ID, "error": fields{"code": -32601, "message": "Unsupported client request"}})
}
