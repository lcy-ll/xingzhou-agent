// stdio JSON-Lines IPC 协议服务：管理帧读写、握手校验、异步配置并发限流与任务事件订阅推送。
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

	"xingzhou-agent/native/engine-go/internal/host"
	"xingzhou-agent/native/engine-go/internal/settings"
	"xingzhou-agent/native/engine-go/internal/task"
)

const (
	// ProtocolVersion 为引擎与桌面外壳约定的 IPC 协议主版本号。
	ProtocolVersion = 1
	// MaxFrameBytes 限制单行 JSON 请求帧的最大字节数，防止异常输入耗尽内存。
	MaxFrameBytes = 18 * 1024 * 1024
)

// Server 维护单连接 stdio IPC 会话状态、任务事件订阅游标及配置请求并发槽位。
type Server struct {
	service       *task.Service
	stores        *host.Stores
	mode          string
	version       string
	ready         bool
	subscriptions map[string]int
	config        *settings.Store
	pending       sync.WaitGroup
	slots         chan struct{}
	completed     chan response
	extraEvents   chan task.Event
	closed        chan struct{}
	closeOnce     sync.Once
}

// New 创建 IPC 服务器实例，配置类请求默认限制最多 4 个并发。
func New(service *task.Service, mode, version string, config *settings.Store) *Server {
	return &Server{service: service, mode: mode, version: version, config: config, subscriptions: make(map[string]int),
		slots: make(chan struct{}, 4), completed: make(chan response), extraEvents: make(chan task.Event, 1024),
		closed: make(chan struct{})}
}

// droppableEvent 判断事件是否为可丢弃的高频过程事件（流式增量、工具进度）；
// 审批、完成、错误、工作状态等控制类事件必须送达，不允许静默丢弃。
func droppableEvent(evType string) bool {
	switch evType {
	case "bot.chat.delta", "bot.chat.tool":
		return true
	}
	return false
}

// PushEvent 向 IPC 主写循环推入非 task.Service 产生的实时事件（如 Bot 主对话流式增量与工作会话状态变更）。
// 高频过程事件在队列满时丢弃以避免阻塞生成；控制类事件阻塞等待入队（服务关闭时解除），避免审批请求或完成通知丢失。
func (s *Server) PushEvent(ev task.Event) {
	if s == nil || s.extraEvents == nil {
		return
	}
	if droppableEvent(ev.Type) {
		select {
		case s.extraEvents <- ev:
		default:
		}
		return
	}
	select {
	case s.extraEvents <- ev:
	case <-s.closed:
	}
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

// Serve 启动单写者主事件循环，串行写出响应与事件帧并在退出前等待后台配置协程结束。
func (s *Server) Serve(ctx context.Context, input io.Reader, output io.Writer) error {
	ctx, cancel := context.WithCancel(ctx)
	defer s.closeOnce.Do(func() { close(s.closed) })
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
		case ev := <-s.extraEvents:
			if err := write(eventFrame{Type: "event", Event: ev}); err != nil {
				return err
			}
		case <-s.service.Changed():
			if err := s.publish(encode, flushOut); err != nil {
				return err
			}
		}
	}
}

// scanFrames 按行读取输入流并校验单帧大小上限，将克隆后的行数据推入主循环通道。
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

// handle 校验请求帧格式、握手状态与持久化健康度，将配置类请求派发至异步槽位或同步执行核心方法。
func (s *Server) handle(ctx context.Context, line []byte) (reply response, subscribe bool) {
	reply = response{Type: "response"}
	var req request
	defer func() {
		if recovered := recover(); recovered != nil {
			failed := response{Type: "response", Error: &task.Error{Code: "internal_error", Message: "引擎处理请求时发生内部错误，请重试。"}}
			if req.ID != "" {
				id := req.ID
				failed.ID = &id
			}
			reply = failed
			subscribe = false
		}
	}()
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

// publish 增量拉取所有已订阅任务的新事件并先刷新持久化 WAL，再一次性写出到输出流。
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

// utf8Object 快速判断去除空白后的字节切片是否以 JSON 对象起始符 '{' 开头。
func utf8Object(raw []byte) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && trimmed[0] == '{'
}

// params 将请求中的 JSON params 严格反序列化为目标结构体，拒绝未知字段。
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
