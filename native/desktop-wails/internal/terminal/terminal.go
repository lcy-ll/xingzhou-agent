// Package terminal 管理行舟内置终端的 PTY 会话、输出缓冲与命令历史。
package terminal

import (
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
)

const (
	defaultCols     = 100
	defaultRows     = 28
	maxBufferBytes  = 512 * 1024
	maxCols         = 500
	maxRows         = 200
	shutdownGraceMS = 400
	terminalDataEvt = "terminal:data"
	terminalExitEvt = "terminal:exit"
)

// SessionInfo 是返回给前端的终端会话摘要。
type SessionInfo struct {
	ID          string    `json:"id"`
	Title       string    `json:"title"`
	Cwd         string    `json:"cwd"`
	Shell       string    `json:"shell"`
	Integration bool      `json:"integration"`
	Alive       bool      `json:"alive"`
	CreatedAt   time.Time `json:"createdAt"`
}

// CreateOptions 是创建终端会话的参数。
type CreateOptions struct {
	Cwd   string `json:"cwd"`
	Cols  int    `json:"cols"`
	Rows  int    `json:"rows"`
	Shell string `json:"shell"`
}

// Snapshot 是会话回放缓冲，Seq 为已写入的总字节数（字节流末尾偏移）。
type Snapshot struct {
	Data string `json:"data"`
	Seq  int64  `json:"seq"`
}

type dataEvent struct {
	ID   string `json:"id"`
	Seq  int64  `json:"seq"`
	Data string `json:"data"`
}

type exitEvent struct {
	ID       string `json:"id"`
	ExitCode int    `json:"exitCode"`
}

type session struct {
	id          string
	title       string
	cwd         string
	shell       string
	integration bool
	createdAt   time.Time

	mu    sync.Mutex
	cmd   *exec.Cmd
	ptmx  *os.File
	alive bool
	seq   int64
	buf   []byte
}

// Manager 管理所有终端会话与历史记录。
type Manager struct {
	mu       sync.Mutex
	sessions map[string]*session
	order    []string
	nextID   uint64
	dataDir  string
	emit     func(event string, payload any)
	history  *History
	integDir string
	closed   bool
}

// NewManager 创建终端管理器；emit 用于向前端推送 terminal:data / terminal:exit 事件。
func NewManager(dataDir string, emit func(event string, payload any)) *Manager {
	if strings.TrimSpace(dataDir) == "" {
		dataDir = filepath.Join(os.TempDir(), "xingzhou-terminal")
	}
	m := &Manager{
		sessions: make(map[string]*session),
		dataDir:  dataDir,
		emit:     emit,
		history:  NewHistory(filepath.Join(dataDir, "terminal", "history.jsonl")),
	}
	m.integDir = filepath.Join(dataDir, "terminal", "zsh")
	_ = writeZshIntegration(m.integDir)
	return m
}

// HistoryStore 暴露历史存储，便于测试与绑定层查询。
func (m *Manager) HistoryStore() *History { return m.history }

// Create 启动一个新的 PTY 会话。
func (m *Manager) Create(opts CreateOptions) (SessionInfo, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return SessionInfo{}, errors.New("终端服务已关闭")
	}
	m.mu.Unlock()

	shell := resolveShell(opts.Shell)
	cwd := resolveCwd(opts.Cwd)
	cols := opts.Cols
	rows := opts.Rows
	if cols <= 0 {
		cols = defaultCols
	}
	if rows <= 0 {
		rows = defaultRows
	}
	cols = min(cols, maxCols)
	rows = min(rows, maxRows)

	integration := filepath.Base(shell) == "zsh" && m.integDir != ""
	cmd := exec.Command(shell, "-l")
	cmd.Dir = cwd
	cmd.Env = buildEnv(integration, m.integDir)

	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{Rows: uint16(rows), Cols: uint16(cols)})
	if err != nil {
		return SessionInfo{}, fmt.Errorf("无法启动终端：%w", err)
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		if cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		_ = ptmx.Close()
		_ = cmd.Wait()
		return SessionInfo{}, errors.New("终端服务已关闭")
	}
	m.nextID++
	id := fmt.Sprintf("term_%d", m.nextID)
	s := &session{
		id: id, title: cwdTitle(cwd), cwd: cwd, shell: shell, integration: integration,
		createdAt: time.Now(), cmd: cmd, ptmx: ptmx, alive: true,
	}
	m.sessions[id] = s
	m.order = append(m.order, id)
	m.mu.Unlock()

	go m.readLoop(s)
	return s.info(), nil
}

// List 返回当前所有会话（按创建顺序）。
func (m *Manager) List() []SessionInfo {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]SessionInfo, 0, len(m.order))
	for _, id := range m.order {
		if s := m.sessions[id]; s != nil {
			out = append(out, s.info())
		}
	}
	return out
}

// Write 向会话发送输入文本。
func (m *Manager) Write(id, data string) error {
	s := m.session(id)
	if s == nil {
		return errors.New("终端会话不存在")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.alive || s.ptmx == nil {
		return errors.New("终端进程已退出")
	}
	if data == "" {
		return nil
	}
	_, err := s.ptmx.WriteString(data)
	return err
}

// Resize 调整 PTY 尺寸。
func (m *Manager) Resize(id string, cols, rows int) error {
	s := m.session(id)
	if s == nil {
		return errors.New("终端会话不存在")
	}
	if cols <= 0 || rows <= 0 {
		return nil
	}
	cols = min(cols, maxCols)
	rows = min(rows, maxRows)
	s.mu.Lock()
	ptmx := s.ptmx
	alive := s.alive
	s.mu.Unlock()
	if !alive || ptmx == nil {
		return nil
	}
	return pty.Setsize(ptmx, &pty.Winsize{Rows: uint16(rows), Cols: uint16(cols)})
}

// Snapshot 返回会话最近的输出缓冲与字节偏移，用于重连/重新打开面板时恢复画面。
func (m *Manager) Snapshot(id string) (Snapshot, error) {
	s := m.session(id)
	if s == nil {
		return Snapshot{}, errors.New("终端会话不存在")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return Snapshot{
		Data: base64.StdEncoding.EncodeToString(s.buf),
		Seq:  s.seq,
	}, nil
}

// Close 结束并移除一个终端会话。
func (m *Manager) Close(id string) error {
	m.mu.Lock()
	s := m.sessions[id]
	if s == nil {
		m.mu.Unlock()
		return nil
	}
	delete(m.sessions, id)
	for i, item := range m.order {
		if item == id {
			m.order = append(m.order[:i], m.order[i+1:]...)
			break
		}
	}
	m.mu.Unlock()
	s.terminate()
	return nil
}

// CloseAll 关闭所有终端会话（应用退出时调用）；先广播 SIGHUP 等待宽限期，再同步强杀残留会话。
func (m *Manager) CloseAll() {
	m.mu.Lock()
	m.closed = true
	list := make([]*session, 0, len(m.sessions))
	for _, s := range m.sessions {
		list = append(list, s)
	}
	m.sessions = make(map[string]*session)
	m.order = nil
	m.mu.Unlock()
	for _, s := range list {
		s.hangup()
	}
	// 宽限期按整批等待，而不是为每个会话串行累加。
	deadline := time.Now().Add(shutdownGraceMS * time.Millisecond)
	for {
		allDone := true
		for _, s := range list {
			if s.aliveNow() {
				allDone = false
				break
			}
		}
		if allDone || !time.Now().Before(deadline) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	for _, s := range list {
		s.kill()
	}
}

// session 按 ID 查询内存中的终端会话实例。
func (m *Manager) session(id string) *session {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.sessions[id]
}

// readLoop 持续读取 PTY 输出并推送给前端，同时维护环形回放缓冲直至进程退出。
func (m *Manager) readLoop(s *session) {
	buf := make([]byte, 32*1024)
	for {
		n, err := s.ptmx.Read(buf)
		if n > 0 {
			chunk := append([]byte(nil), buf[:n]...)
			s.mu.Lock()
			s.seq += int64(n)
			seq := s.seq
			s.appendBuffer(chunk)
			s.mu.Unlock()
			if m.emit != nil {
				m.emit(terminalDataEvt, dataEvent{
					ID: s.id, Seq: seq, Data: base64.StdEncoding.EncodeToString(chunk),
				})
			}
		}
		if err != nil {
			break
		}
	}
	exitCode := 0
	if err := s.cmd.Wait(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
			if exitCode < 0 {
				exitCode = 128
			}
		}
	}
	s.mu.Lock()
	s.alive = false
	if s.ptmx != nil {
		_ = s.ptmx.Close()
		s.ptmx = nil
	}
	s.mu.Unlock()
	if m.emit != nil {
		m.emit(terminalExitEvt, exitEvent{ID: s.id, ExitCode: exitCode})
	}
}

// info 线程安全地生成当前终端会话的摘要快照。
func (s *session) info() SessionInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	return SessionInfo{
		ID: s.id, Title: s.title, Cwd: s.cwd, Shell: s.shell,
		Integration: s.integration, Alive: s.alive, CreatedAt: s.createdAt,
	}
}

// appendBuffer 将新输出追加到会话回放缓冲，超出上限时丢弃最旧字节。
func (s *session) appendBuffer(chunk []byte) {
	s.buf = append(s.buf, chunk...)
	if len(s.buf) > maxBufferBytes {
		excess := len(s.buf) - maxBufferBytes
		copy(s.buf, s.buf[excess:])
		s.buf = s.buf[:maxBufferBytes]
	}
}

// aliveNow 返回会话当前的存活状态。
func (s *session) aliveNow() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.alive
}

// sendSignal 向会话进程组发送信号；进程已退出时忽略。
func (s *session) sendSignal(sig syscall.Signal) {
	s.mu.Lock()
	alive, cmd := s.alive, s.cmd
	s.mu.Unlock()
	if !alive || cmd == nil || cmd.Process == nil {
		return
	}
	_ = syscall.Kill(-cmd.Process.Pid, sig)
}

// hangup 向终端进程组发送 SIGHUP 请求优雅退出。
func (s *session) hangup() { s.sendSignal(syscall.SIGHUP) }

// kill 在宽限期结束后对仍存活的终端进程组发送 SIGKILL。
func (s *session) kill() {
	if s.aliveNow() {
		s.sendSignal(syscall.SIGKILL)
	}
}

// terminate 向终端进程组发送 SIGHUP 优雅结束，等待宽限期后以 SIGKILL 兜底。
func (s *session) terminate() {
	s.hangup()
	deadline := time.Now().Add(shutdownGraceMS * time.Millisecond)
	for s.aliveNow() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	s.kill()
}

// resolveShell 按请求值、SHELL 环境变量与系统常见路径依次挑选可执行 shell。
func resolveShell(requested string) string {
	candidates := []string{}
	if strings.TrimSpace(requested) != "" {
		candidates = append(candidates, requested)
	}
	if env := strings.TrimSpace(os.Getenv("SHELL")); env != "" {
		candidates = append(candidates, env)
	}
	candidates = append(candidates, "/bin/zsh", "/bin/bash", "/bin/sh")
	for _, candidate := range candidates {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() && info.Mode()&0111 != 0 {
			return candidate
		}
	}
	return "/bin/sh"
}

// resolveCwd 校验并解析终端初始工作目录，无效时回退至用户主目录。
func resolveCwd(requested string) string {
	if strings.TrimSpace(requested) != "" {
		cleaned := filepath.Clean(requested)
		if info, err := os.Stat(cleaned); err == nil && info.IsDir() {
			return cleaned
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return home
	}
	return "/"
}

// cwdTitle 根据工作目录路径生成简短的终端标签标题。
func cwdTitle(cwd string) string {
	if home, err := os.UserHomeDir(); err == nil && cwd == home {
		return "~"
	}
	base := filepath.Base(cwd)
	if base == "" || base == "." || base == string(filepath.Separator) {
		return "终端"
	}
	return base
}

// buildEnv 构造 PTY 进程环境变量，补齐终端色彩、常用 PATH 及 Zsh 集成目录。
func buildEnv(integration bool, integDir string) []string {
	env := os.Environ()
	set := func(key, value string) {
		prefix := key + "="
		for i, item := range env {
			if strings.HasPrefix(item, prefix) {
				env[i] = prefix + value
				return
			}
		}
		env = append(env, prefix+value)
	}
	set("TERM", "xterm-256color")
	set("COLORTERM", "truecolor")
	set("TERM_PROGRAM", "Xingzhou")
	set("TERM_PROGRAM_VERSION", "0.23.6")
	if strings.TrimSpace(os.Getenv("LANG")) == "" {
		set("LANG", "en_US.UTF-8")
	}
	path := os.Getenv("PATH")
	extra := []string{"/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin"}
	parts := strings.Split(path, ":")
	prefix := make([]string, 0, len(extra))
	for _, dir := range extra {
		if !containsString(parts, dir) {
			prefix = append(prefix, dir)
		}
	}
	if len(prefix) > 0 {
		if path != "" {
			set("PATH", strings.Join(append(prefix, path), ":"))
		} else {
			set("PATH", strings.Join(append(prefix, "/usr/bin:/bin:/usr/sbin:/sbin"), ":"))
		}
	}
	if integration && integDir != "" {
		orig := strings.TrimSpace(os.Getenv("ZDOTDIR"))
		set("XZ_ORIG_ZDOTDIR", orig)
		set("XZ_WRAPPER_ZDOTDIR", integDir)
		set("ZDOTDIR", integDir)
	}
	return env
}

// containsString 判断字符串切片中是否已包含目标元素。
func containsString(list []string, target string) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}
