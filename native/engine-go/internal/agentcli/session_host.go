// session_host.go 实现外部 CLI Agent 的常驻会话：同一行舟会话跨轮复用进程与线程，并按外部会话 ID 恢复。
package agentcli

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"

	"xingzhou-agent/native/engine-go/internal/task"
)

// DefaultIdleTimeout 是常驻会话无活动后的默认回收时间。
const DefaultIdleTimeout = 30 * time.Minute

// Host 按行舟 SessionID 管理外部 Agent 的常驻连接；不同会话互不共享进程。
type Host struct {
	mu          sync.Mutex
	sessions    map[string]*hostedSession
	idleTimeout time.Duration
	closed      bool
}

// NewHost 创建常驻 Agent 会话宿主。
func NewHost() *Host {
	return &Host{sessions: make(map[string]*hostedSession), idleTimeout: DefaultIdleTimeout}
}

// SetIdleTimeout 调整空闲回收时长（<=0 表示不按空闲回收）；主要供测试使用。
func (h *Host) SetIdleTimeout(d time.Duration) {
	h.mu.Lock()
	h.idleTimeout = d
	h.mu.Unlock()
}

type hostedDriver interface {
	Send(ctx context.Context, input task.RunInput, emit func(task.Update)) error
	ExternalID() string
	Close()
}

type hostedSession struct {
	kind     string
	engineID string
	modelID  string
	cwd      string
	lastUsed time.Time
	runMu    sync.Mutex
	driver   hostedDriver
}

// Run 在常驻会话宿主中执行一轮外部 Agent 任务；SessionID 为空时退化为一次性执行。
func (h *Host) Run(ctx context.Context, cfg Config, selected Model, input task.RunInput, emit func(task.Update)) error {
	if h == nil || strings.TrimSpace(input.SessionID) == "" {
		return Run(ctx, cfg, selected, input, emit)
	}
	if input.Project == nil {
		return &task.Error{Code: "invalid_params", Message: "本地 CLI 需绑定项目后运行。"}
	}
	if input.PlanOnly && !cfg.SupportsReview() {
		return errors.New("此 CLI 未提供可验证的只读模式")
	}
	if !slices.Contains(selected.Effort, input.ReasoningEffort) {
		input.ReasoningEffort = ""
	}
	if len(input.Turns) > 0 && len(input.Turns[len(input.Turns)-1].Images) > 0 {
		return errors.New("此 CLI Bot 暂只接收文字与项目文件引用")
	}
	if cfg.Kind != "codex" && input.RequireApproval {
		allowed := false
		if input.Approve != nil {
			ok, err := input.Approve(ctx, task.ApprovalRequest{
				Tool: "local_cli", Action: "允许本地 CLI 执行本轮", Category: "command",
				Target: cfg.Executable, Detail: "本轮由 " + cfg.Name + " 管理文件和命令权限。",
			})
			if err != nil {
				return err
			}
			allowed = ok
		}
		if !allowed {
			return errors.New("本轮本地 CLI 执行已被拒绝")
		}
	}

	now := time.Now()
	stale := h.collectIdle(now, input.SessionID)
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return errors.New("Agent 会话宿主已关闭")
	}
	ent := h.sessions[input.SessionID]
	var replaced *hostedSession
	if ent != nil && (ent.kind != cfg.Kind || ent.engineID != cfg.ID || ent.modelID != selected.ID || ent.cwd != input.Project.Path) {
		replaced = ent
		delete(h.sessions, input.SessionID)
		ent = nil
	}
	if ent == nil {
		ent = &hostedSession{kind: cfg.Kind, engineID: cfg.ID, modelID: selected.ID, cwd: input.Project.Path}
		h.sessions[input.SessionID] = ent
	}
	h.mu.Unlock()

	if replaced != nil {
		replaced.runMu.Lock()
	}
	closeHostedSession(replaced)
	for _, old := range stale {
		closeHostedSession(old)
	}

	ent.runMu.Lock()
	defer ent.runMu.Unlock()

	h.mu.Lock()
	current := h.sessions[input.SessionID] == ent && !h.closed
	h.mu.Unlock()
	if !current {
		return errors.New("Agent 会话已关闭或已切换")
	}

	if ent.driver == nil {
		procCtx, procCancel := context.WithCancel(context.Background())
		drv, err := openHostedDriver(ctx, procCtx, procCancel, cfg, selected, input)
		if err != nil {
			procCancel()
			h.removeIfSame(input.SessionID, ent)
			return err
		}
		ent.driver = drv
		if extID := drv.ExternalID(); extID != "" && input.OnExternalSession != nil {
			if err := input.OnExternalSession(input.AgentID, extID); err != nil {
				ent.driver.Close()
				ent.driver = nil
				h.removeIfSame(input.SessionID, ent)
				return err
			}
		}
	}

	h.mu.Lock()
	ent.lastUsed = time.Now()
	h.mu.Unlock()

	if err := ent.driver.Send(ctx, input, emit); err != nil {
		ent.driver.Close()
		ent.driver = nil
		h.removeIfSame(input.SessionID, ent)
		return err
	}
	return nil
}

func (h *Host) removeIfSame(key string, ent *hostedSession) {
	h.mu.Lock()
	if h.sessions[key] == ent {
		delete(h.sessions, key)
	}
	h.mu.Unlock()
}

func (h *Host) collectIdle(now time.Time, skipKey string) []*hostedSession {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.idleTimeout <= 0 {
		return nil
	}
	var out []*hostedSession
	for key, ent := range h.sessions {
		if key == skipKey || ent.driver == nil || now.Sub(ent.lastUsed) < h.idleTimeout {
			continue
		}
		if ent.runMu.TryLock() {
			out = append(out, ent)
			delete(h.sessions, key)
		}
	}
	return out
}

func closeHostedSession(ent *hostedSession) {
	if ent == nil {
		return
	}
	if ent.driver != nil {
		ent.driver.Close()
		ent.driver = nil
	}
	ent.runMu.Unlock()
}

// CloseSession 关闭并移除指定行舟会话的常驻外部连接，下次执行会按已保存的外部会话 ID 重建。
func (h *Host) CloseSession(sessionID string) {
	if h == nil {
		return
	}
	h.mu.Lock()
	ent := h.sessions[sessionID]
	delete(h.sessions, sessionID)
	h.mu.Unlock()
	if ent != nil {
		ent.runMu.Lock()
		if ent.driver != nil {
			ent.driver.Close()
			ent.driver = nil
		}
		ent.runMu.Unlock()
	}
}

// Close 优雅关闭全部常驻外部 Agent 进程；引擎退出时调用。
func (h *Host) Close() {
	if h == nil {
		return
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	h.closed = true
	all := make([]*hostedSession, 0, len(h.sessions))
	for key, ent := range h.sessions {
		all = append(all, ent)
		delete(h.sessions, key)
	}
	h.mu.Unlock()
	for _, ent := range all {
		ent.runMu.Lock()
		if ent.driver != nil {
			ent.driver.Close()
			ent.driver = nil
		}
		ent.runMu.Unlock()
	}
}

// ActiveSessions 返回当前持有常驻连接的会话数量（用于测试与诊断）。
func (h *Host) ActiveSessions() int {
	if h == nil {
		return 0
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	count := 0
	for _, ent := range h.sessions {
		if ent.driver != nil {
			count++
		}
	}
	return count
}

func openHostedDriver(turnCtx, procCtx context.Context, cancel context.CancelFunc, cfg Config, selected Model, input task.RunInput) (hostedDriver, error) {
	switch cfg.Kind {
	case "codex":
		return openCodexDriver(turnCtx, procCtx, cancel, cfg, selected, input)
	case "acp":
		return openACPDriver(turnCtx, procCtx, cancel, cfg, selected, input)
	case "pi":
		return openPiDriver(turnCtx, procCtx, cancel, cfg, selected, input)
	default:
		cancel()
		return nil, errors.New("无法使用此 CLI 协议")
	}
}

// turnPrompt 决定每一轮发给外部 Agent 的提示词：已有常驻上下文时只发最新用户消息，首轮或新建线程时附带最近历史。
func turnPrompt(input task.RunInput, continuing bool) string {
	if continuing && len(input.Turns) > 0 {
		if text := strings.TrimSpace(input.Turns[len(input.Turns)-1].Text); text != "" {
			return text
		}
	}
	return instruction(input)
}

type codexDriver struct {
	cfg      Config
	model    Model
	cwd      string
	wire     *wire
	cancel   context.CancelFunc
	threadID string
	resumed  bool
}

func openCodexDriver(turnCtx, procCtx context.Context, cancel context.CancelFunc, cfg Config, selected Model, input task.RunInput) (hostedDriver, error) {
	w, err := openCodex(procCtx, cfg, input.Project.Path)
	if err != nil {
		cancel()
		return nil, err
	}
	d := &codexDriver{cfg: cfg, model: selected, cwd: input.Project.Path, wire: w, cancel: cancel}
	if stored := strings.TrimSpace(input.ExternalSessionID); stored != "" {
		var res struct {
			ThreadID string `json:"threadId"`
			Thread   struct {
				ID string `json:"id"`
			} `json:"thread"`
		}
		err := w.callCtx(turnCtx, "thread/resume", fields{
			"threadId": stored, "cwd": input.Project.Path, "model": selected.ID,
		}, &res, nil)
		if err == nil {
			d.threadID = stored
			if res.Thread.ID != "" {
				d.threadID = res.Thread.ID
			} else if res.ThreadID != "" {
				d.threadID = res.ThreadID
			}
			d.resumed = true
		} else if turnCtx.Err() != nil {
			d.Close()
			return nil, turnCtx.Err()
		}
	}
	if d.threadID == "" {
		sandbox, approval := "workspace-write", "never"
		if input.PlanOnly || input.RequireApproval {
			sandbox = "read-only"
		}
		if input.RequireApproval && !input.PlanOnly {
			approval = "on-request"
		}
		var result struct {
			Thread struct {
				ID string
			}
		}
		if err := w.callCtx(turnCtx, "thread/start", fields{
			"cwd": input.Project.Path, "model": selected.ID, "sandbox": sandbox,
			"approvalPolicy": approval, "approvalsReviewer": "user",
		}, &result, nil); err != nil {
			d.Close()
			return nil, err
		}
		if result.Thread.ID == "" {
			d.Close()
			return nil, errors.New("Codex 未返回会话 ID")
		}
		d.threadID = result.Thread.ID
		d.resumed = false
	}
	return d, nil
}

func (d *codexDriver) ExternalID() string { return d.threadID }

func (d *codexDriver) Close() {
	if d.cancel != nil {
		d.cancel()
	}
	if d.wire != nil {
		d.wire.close()
	}
}

func (d *codexDriver) Send(ctx context.Context, input task.RunInput, emit func(task.Update)) error {
	handler := codexEvents{wire: d.wire, input: input, emit: emit, ctx: ctx}
	for prompt := turnPrompt(input, d.resumed); prompt != ""; prompt = nextPrompt(input) {
		params := fields{"threadId": d.threadID, "input": []fields{{"type": "text", "text": prompt}}}
		if input.ReasoningEffort != "" {
			params["effort"] = input.ReasoningEffort
		}
		if err := d.wire.callCtx(ctx, "turn/start", params, nil, handler.accept); err != nil {
			return err
		}
		for !handler.done {
			f, _, err := d.wire.nextCtx(ctx)
			if err != nil {
				return err
			}
			if err := handler.accept(f); err != nil {
				return err
			}
		}
		handler.done = false
		d.resumed = true
	}
	return nil
}

type acpDriver struct {
	cfg       Config
	model     Model
	cwd       string
	wire      *wire
	cancel    context.CancelFunc
	sessionID string
	resumed   bool
}

func openACPDriver(turnCtx, procCtx context.Context, cancel context.CancelFunc, cfg Config, selected Model, input task.RunInput) (hostedDriver, error) {
	w, err := start(procCtx, cfg, input.Project.Path)
	if err != nil {
		cancel()
		return nil, err
	}
	d := &acpDriver{cfg: cfg, model: selected, cwd: input.Project.Path, wire: w, cancel: cancel}
	if err := w.callCtx(turnCtx, "initialize", fields{
		"protocolVersion": 1, "clientCapabilities": fields{},
		"clientInfo": fields{"name": "xingzhou", "title": "行舟", "version": "1.0"},
	}, nil, nil); err != nil {
		d.Close()
		return nil, err
	}
	var session acpSession
	if stored := strings.TrimSpace(input.ExternalSessionID); stored != "" {
		handler := acpEvents{wire: w, input: input, emit: func(task.Update) {}, sessionID: stored, ctx: turnCtx}
		loadErr := w.callCtx(turnCtx, "session/load", fields{
			"sessionId": stored, "cwd": input.Project.Path, "mcpServers": []any{},
		}, &session, handler.accept)
		if loadErr == nil {
			if session.SessionID == "" {
				session.SessionID = stored
			}
			d.sessionID = session.SessionID
			d.resumed = true
		} else if turnCtx.Err() != nil {
			d.Close()
			return nil, turnCtx.Err()
		}
	}
	if d.sessionID == "" {
		if err := w.callCtx(turnCtx, "session/new", fields{
			"cwd": input.Project.Path, "mcpServers": []any{},
		}, &session, nil); err != nil {
			d.Close()
			return nil, err
		}
		if session.SessionID == "" {
			d.Close()
			return nil, errors.New("ACP 未返回会话 ID")
		}
		d.sessionID = session.SessionID
		d.resumed = false
	}
	optionID, _ := session.modelOptions()
	method := "session/set_model"
	params := fields{"sessionId": d.sessionID, "modelId": selected.ID}
	if optionID != "" {
		method = "session/set_config_option"
		params = fields{"sessionId": d.sessionID, "configId": optionID, "value": selected.ID}
	}
	if err := w.callCtx(turnCtx, method, params, nil, nil); err != nil {
		d.Close()
		return nil, err
	}
	return d, nil
}

func (d *acpDriver) ExternalID() string { return d.sessionID }

func (d *acpDriver) Close() {
	if d.cancel != nil {
		d.cancel()
	}
	if d.wire != nil {
		d.wire.close()
	}
}

func (d *acpDriver) Send(ctx context.Context, input task.RunInput, emit func(task.Update)) error {
	handler := acpEvents{wire: d.wire, input: input, emit: emit, sessionID: d.sessionID, ctx: ctx}
	for prompt := turnPrompt(input, d.resumed); prompt != ""; prompt = nextPrompt(input) {
		var result struct{ StopReason string }
		if err := d.wire.callCtx(ctx, "session/prompt", fields{
			"sessionId": d.sessionID, "prompt": []fields{{"type": "text", "text": prompt}},
		}, &result, handler.accept); err != nil {
			return err
		}
		switch result.StopReason {
		case "end_turn":
		case "max_tokens":
			return errors.New("此 CLI 已达到单轮输出限制")
		default:
			return errors.New("ACP 此轮未完成：" + result.StopReason)
		}
		d.resumed = true
	}
	return nil
}

type piDriver struct {
	cfg     Config
	model   Model
	cwd     string
	wire    *wire
	cancel  context.CancelFunc
	resumed bool
}

func openPiDriver(turnCtx, procCtx context.Context, cancel context.CancelFunc, cfg Config, selected Model, input task.RunInput) (hostedDriver, error) {
	w, err := start(procCtx, cfg, input.Project.Path, "--mode", "rpc", "--no-session")
	if err != nil {
		cancel()
		return nil, err
	}
	d := &piDriver{cfg: cfg, model: selected, cwd: input.Project.Path, wire: w, cancel: cancel}
	provider, id, _ := strings.Cut(selected.ID, "/")
	if err := piCallCtx(turnCtx, w, fields{"type": "set_model", "provider": provider, "modelId": id}, nil, nil); err != nil {
		d.Close()
		return nil, err
	}
	return d, nil
}

// ExternalID 返回空字符串：Pi RPC 当前以进程内存维持会话，不提供可持久化的外部会话 ID。
func (d *piDriver) ExternalID() string { return "" }

func (d *piDriver) Close() {
	if d.cancel != nil {
		d.cancel()
	}
	if d.wire != nil {
		d.wire.close()
	}
}

func (d *piDriver) Send(ctx context.Context, input task.RunInput, emit func(task.Update)) error {
	events := piEvents{wire: d.wire, emit: emit}
	for prompt := turnPrompt(input, d.resumed); prompt != ""; prompt = nextPrompt(input) {
		var response struct{ Disposition string }
		if err := piCallCtx(ctx, d.wire, fields{"type": "prompt", "message": prompt}, &response, events.accept); err != nil {
			return err
		}
		for !events.done && response.Disposition != "handled" {
			_, raw, err := d.wire.nextCtx(ctx)
			if err != nil {
				return err
			}
			if err := events.accept(raw); err != nil {
				return err
			}
		}
		if events.err != "" {
			return errors.New(events.err)
		}
		events.done = false
		d.resumed = true
	}
	return nil
}
