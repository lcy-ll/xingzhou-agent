package ipc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/settings"
	"xingzhou-agent/native/engine-go/internal/task"
)

const (
	ProtocolVersion = 1
	MaxFrameBytes   = 18 * 1024 * 1024
)

type Server struct {
	service       *task.Service
	mode          string
	version       string
	ready         bool
	subscriptions map[string]int
	config        *settings.Store
	pending       sync.WaitGroup
	slots         chan struct{}
	completed     chan response
}

func New(service *task.Service, mode, version string, config *settings.Store) *Server {
	return &Server{service: service, mode: mode, version: version, config: config, subscriptions: make(map[string]int),
		slots: make(chan struct{}, 4), completed: make(chan response)}
}

type request struct {
	ID     string          `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

type response struct {
	Type   string      `json:"type"`
	ID     *string     `json:"id"`
	Result any         `json:"result,omitempty"`
	Error  *task.Error `json:"error,omitempty"`
}

type eventFrame struct {
	Type  string     `json:"type"`
	Event task.Event `json:"event"`
}

type subscriptionError struct {
	Type   string      `json:"type"`
	TaskID string      `json:"taskId"`
	Error  *task.Error `json:"error"`
}

type frame struct {
	line []byte
	err  error
}

func (s *Server) Serve(ctx context.Context, input io.Reader, output io.Writer) error {
	ctx, cancel := context.WithCancel(ctx)
	defer func() {
		cancel()
		s.pending.Wait()
	}()
	if s.config != nil {
		s.pending.Add(1)
		go func() {
			defer s.pending.Done()
			if cfg, err := s.config.Agent(); err == nil && cfg.AutoClean {
				_, _ = s.config.Storage(ctx, true)
			}
		}()
	}
	incoming := make(chan frame)
	go scanFrames(ctx, input, incoming)

	writer := bufio.NewWriter(output)
	encoder := json.NewEncoder(writer)
	encoder.SetEscapeHTML(false)
	encode := func(value any) error {
		return encoder.Encode(value)
	}
	write := func(value any) error {
		if err := encode(value); err != nil {
			return err
		}
		return writer.Flush()
	}
	flushOut := func() error {
		return writer.Flush()
	}

	// 只有此循环可以写 stdout，订阅确认一定在该订阅的回放之前。
	for {
		select {
		case <-ctx.Done():
			return nil
		case next, open := <-incoming:
			if !open {
				return nil
			}
			if next.err != nil {
				return next.err
			}
			reply, pump := s.handle(ctx, next.line)
			if reply.Type != "" {
				if err := write(reply); err != nil {
					return err
				}
			}
			if pump {
				if err := s.publish(encode, flushOut); err != nil {
					return err
				}
			}
		case reply := <-s.completed:
			if err := write(reply); err != nil {
				return err
			}
		case <-s.service.Changed():
			if err := s.publish(encode, flushOut); err != nil {
				return err
			}
		}
	}
}

func scanFrames(ctx context.Context, input io.Reader, out chan<- frame) {
	defer close(out)
	scanner := bufio.NewScanner(input)
	scanner.Buffer(make([]byte, 4096), MaxFrameBytes+2)
	for scanner.Scan() {
		if len(scanner.Bytes()) > MaxFrameBytes {
			select {
			case out <- frame{err: errors.New("请求帧超过大小上限")}:
			case <-ctx.Done():
			}
			return
		}
		select {
		case out <- frame{line: bytes.Clone(scanner.Bytes())}:
		case <-ctx.Done():
			return
		}
	}
	if scanner.Err() != nil {
		select {
		case out <- frame{err: errors.New("读取失败或请求帧超过大小上限")}:
		case <-ctx.Done():
		}
	}
}

func (s *Server) handle(ctx context.Context, line []byte) (response, bool) {
	reply := response{Type: "response"}
	var req request
	if !utf8.Valid(line) || !utf8Object(line) || json.Unmarshal(line, &req) != nil {
		reply.Error = &task.Error{Code: "invalid_request", Message: "请求必须是 UTF-8 JSON 对象。"}
		return reply, false
	}
	if req.ID == "" || len(req.ID) > 128 || strings.TrimSpace(req.ID) != req.ID {
		reply.Error = &task.Error{Code: "invalid_request", Message: "请求 ID 无效。"}
		return reply, false
	}
	reply.ID = &req.ID
	if req.Method == "" {
		reply.Error = &task.Error{Code: "invalid_request", Message: "请求缺少 method。"}
		return reply, false
	}
	if req.Method != "hello" && !s.ready {
		reply.Error = &task.Error{Code: "handshake_required", Message: "请先完成版本握手。"}
		return reply, false
	}
	if err := s.service.StorageError(); err != nil {
		reply.Error = task.ProtocolError(err)
		return reply, false
	}
	if configMethod(req.Method) {
		if s.config == nil {
			reply.Error = &task.Error{Code: "unsupported", Message: "请切换到真实引擎以配置提供商。"}
			return reply, false
		}
		select {
		case s.slots <- struct{}{}:
			s.pending.Add(1)
			go s.respondConfig(ctx, req, reply)
			return response{}, false
		default:
			reply.Error = &task.Error{Code: "busy", Message: "正在处理设置，请稍后重试。"}
			return reply, false
		}
	}
	result, err := s.dispatch(req)
	if err != nil {
		reply.Error = task.ProtocolError(err)
		return reply, false
	}
	reply.Result = result
	return reply, req.Method == "task.subscribe"
}

func (s *Server) publish(encode func(any) error, flush func() error) error {
	if err := s.service.StorageError(); err != nil {
		return err
	}
	ids := make([]string, 0, len(s.subscriptions))
	for id := range s.subscriptions {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	buffered := false
	for _, id := range ids {
		for {
			page, err := s.service.Events(id, s.subscriptions[id], task.MaxPageSize)
			if err != nil {
				delete(s.subscriptions, id)
				if err := encode(subscriptionError{Type: "subscription_error", TaskID: id, Error: task.ProtocolError(err)}); err != nil {
					return err
				}
				buffered = true
				break
			}
			for _, event := range page.Events {
				if err := encode(eventFrame{Type: "event", Event: event}); err != nil {
					return err
				}
				buffered = true
			}
			s.subscriptions[id] = page.NextSeq
			if !page.HasMore {
				break
			}
		}
	}
	if !buffered {
		return nil
	}
	// 在无锁环境下等待本批异步事件落盘至 WAL，再一次性 flush 整批 IPC 帧到 stdout。
	if err := s.service.FlushPersistence(); err != nil {
		return err
	}
	return flush()
}

func utf8Object(raw []byte) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && trimmed[0] == '{'
}

func params[T any](req request) (T, error) {
	var value T
	if len(req.Params) == 0 {
		return value, nil
	}
	if !utf8Object(req.Params) {
		return value, &task.Error{Code: "invalid_params", Message: "params 必须是 JSON 对象。"}
	}
	decoder := json.NewDecoder(bytes.NewReader(req.Params))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&value); err != nil {
		return value, &task.Error{Code: "invalid_params", Message: "请求参数字段或类型无效。"}
	}
	return value, nil
}
