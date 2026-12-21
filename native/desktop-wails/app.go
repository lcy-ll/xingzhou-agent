// Wails 桌面外壳控制器：桥接底层 Go 引擎协议调用、本地文件操作与界面外观偏好持久化。
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/wailsapp/wails/v2/pkg/runtime"

	"xingzhou-agent/native/desktop-wails/internal/bridge"
	"xingzhou-agent/native/desktop-wails/internal/terminal"
)

// CallResponse 透传协议结果与结构化错误码，方便前端按 code 精准提示。
type CallResponse struct {
	Result string            `json:"result,omitempty"`
	Error  *bridge.CallError `json:"error,omitempty"`
}

// UiPrefs 界面外观偏好（仅保存非敏感界面配置）。
type UiPrefs struct {
	Theme           string `json:"theme"`
	FontSize        int    `json:"fontSize"`
	CodeFontSize    int    `json:"codeFontSize"`
	ReadingWidth    int    `json:"readingWidth"`
	SendKey         string `json:"sendKey"`
	ExpandToolSteps bool   `json:"expandToolSteps"`
	FullAccess      bool   `json:"fullAccess"`
	Notifications   bool   `json:"notifications"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
	LastChatID      string `json:"lastChatId,omitempty"`
}

// App 是 Wails 绑定给前端的薄壳控制器，所有业务持久化交由 Go 引擎处理。
type App struct {
	ctx         context.Context
	engineBin   string
	mode        string
	dataDir     string
	engineMu    sync.Mutex // 保护引擎客户端、上下文与启动/重启/关闭顺序，避免并发绑定调用竞态
	client      *bridge.Client
	editorDirty atomic.Bool
	terminalMu  sync.Mutex
	terminals   *terminal.Manager
}

// SetEditorDirty 让系统关窗操作知道编辑器中有未保存的内容。
func (a *App) SetEditorDirty(dirty bool) { a.editorDirty.Store(dirty) }

// currentContext 并发安全地读取 Wails 上下文。
func (a *App) currentContext() context.Context {
	a.engineMu.Lock()
	defer a.engineMu.Unlock()
	return a.ctx
}

// emergencyStop 响应全局急停快捷键（⌘⇧Esc），立即下发 computer.abort 取消所有活跃操控并通知前端。
func (a *App) emergencyStop() {
	_ = a.EngineCall("computer.abort", `{}`)
	notify("已触发全局急停（⌘⇧Esc），所有桌面操控任务已中止")
	if ctx := a.currentContext(); ctx != nil {
		runtime.EventsEmit(ctx, "desktop:emergency-stop")
	}
}

// beforeClose 在关闭窗口前检查编辑器是否有未保存改动，必要时弹出确认对话框。
func (a *App) beforeClose(ctx context.Context) bool {
	if !a.editorDirty.Load() {
		return false
	}
	const discard = "放弃并退出"
	choice, err := runtime.MessageDialog(ctx, runtime.MessageDialogOptions{
		Type: runtime.QuestionDialog, Title: "文件尚未保存",
		Message: "退出行舟会丢失当前文件中未保存的改动。",
		Buttons: []string{"继续编辑", discard}, DefaultButton: "继续编辑", CancelButton: "继续编辑",
	})
	return err != nil || choice != discard
}

// NewApp 创建桌面应用壳实例。
func NewApp(engineBin, mode, dataDir string) *App {
	if mode == "" || mode == "live" {
		mode = "core"
	}
	return &App{
		engineBin: engineBin,
		mode:      mode,
		dataDir:   dataDir,
	}
}

// startup 在 Wails 应用启动时拉起 Go 引擎，并将引擎状态与事件转发至前端。
func (a *App) startup(ctx context.Context) {
	err := a.startEngine(ctx, nil, bridge.Callbacks{
		OnConnected: func(hello json.RawMessage) {
			runtime.EventsEmit(ctx, "engine:connected", string(hello))
		},
		OnDisconnected: func(reason string) {
			a.appendEngineLog("引擎断开：" + reason)
			runtime.EventsEmit(ctx, "engine:disconnected", reason)
		},
		// 系统通知统一由前端在「窗口不在前台且偏好开启」时经 Notify 发出；
		// 外壳不直接监听事件发通知，避免前台、已自动放行或已关闭通知偏好时仍弹通知。
		OnEvent: func(event json.RawMessage) {
			runtime.EventsEmit(ctx, "engine:event", string(event))
		},
		OnSubscriptionError: func(taskID string, errPayload json.RawMessage) {
			runtime.EventsEmit(ctx, "engine:subscription_error", map[string]string{
				"taskId": taskID,
				"error":  string(errPayload),
			})
		},
		OnStderr: a.appendEngineLog,
	})
	if err != nil {
		runtime.EventsEmit(ctx, "engine:disconnected", err.Error())
	}
}

// startEngine 定位引擎二进制并创建桥接客户端，完成进程启动与协议握手。
func (a *App) startEngine(ctx context.Context, extraEnv map[string]string, callbacks bridge.Callbacks) error {
	a.engineMu.Lock()
	defer a.engineMu.Unlock()
	a.ctx = ctx
	bin, err := bridge.ResolveEngineBinary(a.engineBin)
	if err != nil {
		return err
	}
	a.client = bridge.NewClient(bin, a.mode, a.dataDir, extraEnv, callbacks)
	_, err = a.client.Start(ctx)
	return err
}

// shutdown 在应用退出时依次关闭所有内置终端会话与底层引擎进程。
func (a *App) shutdown(_ context.Context) {
	a.terminalMu.Lock()
	manager := a.terminals
	a.terminals = nil
	a.terminalMu.Unlock()
	if manager != nil {
		manager.CloseAll()
	}
	a.engineMu.Lock()
	client := a.client
	a.client = nil
	a.engineMu.Unlock()
	if client != nil {
		client.Stop()
	}
}

// EngineHello 返回当前已握手的 hello JSON；若尚未启动则自动拉起。
func (a *App) EngineHello() CallResponse {
	a.engineMu.Lock()
	defer a.engineMu.Unlock()
	if a.client == nil {
		return CallResponse{Error: &bridge.CallError{Code: "disconnected", Message: "未找到可用的 xingzhou-engine 引擎二进制。"}}
	}
	if raw := a.client.HelloResult(); len(raw) > 0 {
		return CallResponse{Result: string(raw)}
	}
	raw, err := a.client.Start(a.ctx)
	return toCallResponse(raw, err)
}

// RestartEngine 重启底层 Go 引擎并重新完成 v1 握手。
func (a *App) RestartEngine() CallResponse {
	a.engineMu.Lock()
	defer a.engineMu.Unlock()
	if a.client == nil {
		return CallResponse{Error: &bridge.CallError{Code: "disconnected", Message: "未找到可用的 xingzhou-engine 引擎二进制。"}}
	}
	raw, err := a.client.Restart(a.ctx)
	return toCallResponse(raw, err)
}

// EngineCall 转发任意 v1 协议方法到 xingzhou-engine。
func (a *App) EngineCall(method string, paramsJSON string) CallResponse {
	if !isAllowedEngineMethod(method) {
		return CallResponse{Error: &bridge.CallError{Code: "unknown_method", Message: "不支持的引擎方法：" + method}}
	}
	a.engineMu.Lock()
	client := a.client
	baseCtx := a.ctx
	a.engineMu.Unlock()
	if client == nil || baseCtx == nil {
		return CallResponse{Error: &bridge.CallError{Code: "disconnected", Message: "引擎未连接。"}}
	}
	ctx, cancel := context.WithTimeout(baseCtx, engineCallTimeout(method))
	defer cancel()
	var params json.RawMessage
	if strings.TrimSpace(paramsJSON) != "" {
		params = json.RawMessage(paramsJSON)
	}
	raw, err := client.Call(ctx, method, params)
	return toCallResponse(raw, err)
}

// engineCallTimeout 按方法类型设置请求超时：模型规划、远端模型探测/测试与 SSH 探测可能较慢，
// 给予更长时间；其余本地读写请求保持 20 秒上限，避免前端被慢请求长时间阻塞。
func engineCallTimeout(method string) time.Duration {
	switch {
	case method == "workflows.plan":
		return 3 * time.Minute
	case method == "provider.models", method == "provider.test", method == "model.settings.set":
		return 90 * time.Second
	case method == "ssh.servers.test":
		return 60 * time.Second
	case method == "git.workspace", method == "storage.clean", method == "ssh.servers.importConfig":
		return 60 * time.Second
	default:
		return 20 * time.Second
	}
}

// toCallResponse 将桥接层返回的原始结果或错误转换为前端可解析的 CallResponse。
func toCallResponse(raw json.RawMessage, err error) CallResponse {
	if err != nil {
		var callErr *bridge.CallError
		if errors.As(err, &callErr) {
			return CallResponse{Error: callErr}
		}
		return CallResponse{Error: &bridge.CallError{Code: "internal_error", Message: err.Error()}}
	}
	return CallResponse{Result: string(raw)}
}

// ToggleWindowMaximize 切换窗口铺满屏幕/还原（双击顶栏空白处触发）。
func (a *App) ToggleWindowMaximize() {
	if ctx := a.currentContext(); ctx != nil {
		runtime.WindowToggleMaximise(ctx)
	}
}

// PickDirectory 调起系统原生目录选择框，返回所选项目绝对路径。
func (a *App) PickDirectory() (string, error) {
	return pickDirectoryDialog(a.currentContext(), "选择项目文件夹")
}

// OpenExternalURL 仅允许打开 http/https 外部网页来源。
func (a *App) OpenExternalURL(rawURL string) error {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return errors.New("仅允许打开 http/https 链接")
	}
	runtime.BrowserOpenURL(a.currentContext(), parsed.String())
	return nil
}

// OpenProjectFile 用系统默认应用或浏览器打开项目内产物（如 HTML/SVG/Word）。
func (a *App) OpenProjectFile(projectPath, relPath string) error {
	target, err := resolveSafeProjectFile(projectPath, relPath)
	if err != nil {
		return err
	}
	if goruntime.GOOS == "darwin" {
		return startAndReap("/usr/bin/open", target)
	}
	runtime.BrowserOpenURL(a.currentContext(), "file://"+target)
	return nil
}

// RevealProjectFile 在 macOS Finder 中选中该产物文件。
func (a *App) RevealProjectFile(projectPath, relPath string) error {
	target, err := resolveSafeProjectFile(projectPath, relPath)
	if err != nil {
		return err
	}
	if goruntime.GOOS == "darwin" {
		return startAndReap("/usr/bin/open", "-R", target)
	}
	return startAndReap("xdg-open", filepath.Dir(target))
}

// RevealDirectory 在 macOS Finder 中打开指定项目目录。
func (a *App) RevealDirectory(dirPath string) error {
	cleaned := strings.TrimSpace(dirPath)
	if cleaned == "" {
		return errors.New("缺少目录路径")
	}
	if _, err := os.Stat(cleaned); err != nil {
		return errors.New("项目目录不存在")
	}
	if goruntime.GOOS == "darwin" {
		return startAndReap("/usr/bin/open", cleaned)
	}
	return startAndReap("xdg-open", cleaned)
}

// startAndReap 启动外部命令并在后台回收子进程，避免长期运行的应用堆积僵尸进程。
func startAndReap(name string, args ...string) error {
	cmd := exec.Command(name, args...)
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

// SaveTextFile 调起系统保存对话框导出 Markdown 聊天记录。
func (a *App) SaveTextFile(defaultName, content string) (bool, error) {
	if strings.TrimSpace(defaultName) == "" {
		defaultName = "chat.md"
	}
	dest, err := saveFileDialog(a.currentContext(), "导出聊天记录", defaultName)
	if err != nil || dest == "" {
		return false, err
	}
	if err := os.WriteFile(dest, []byte(content), 0644); err != nil {
		return false, err
	}
	return true, nil
}

// Notify 由前端在确认「通知偏好开启且应用不在前台」后请求发送系统通知（任务完成、等待审批或模型提问）；
// 外壳不再自行监听引擎事件发通知，避免页面未展示审批或已自动放行时误弹、重复弹。
func (a *App) Notify(title, body string) {
	if strings.TrimSpace(title) == "" {
		title = "行舟"
	}
	notifyWithTitle(title, body)
}

// SetDockBadge 更新 Dock 图标角标数字（0 表示清除），用于提示未读会话与待处理审批。
func (a *App) SetDockBadge(count int) {
	if count < 0 {
		count = 0
	}
	if count > 999 {
		count = 999
	}
	setDockBadge(count)
}

// ReadProjectText 读取工作区内文本产物用于内嵌预览；限制 512 KiB 且仅接受合法 UTF-8。
func (a *App) ReadProjectText(projectPath, relPath string) (string, error) {
	target, err := resolveSafeProjectFile(projectPath, relPath)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(target)
	if err != nil {
		return "", err
	}
	if info.IsDir() {
		return "", errors.New("不能预览目录")
	}
	if info.Size() > 512*1024 {
		return "", errors.New("文件过大，请使用系统应用打开预览")
	}
	data, err := os.ReadFile(target)
	if err != nil {
		return "", err
	}
	if !utf8.Valid(data) || strings.ContainsRune(string(data), 0) {
		return "", errors.New("二进制文件不支持文本预览")
	}
	return string(data), nil
}

// resolveSafeProjectFile 校验并解析项目内的目标文件路径，防止路径穿越越界访问。
func resolveSafeProjectFile(projectPath, relPath string) (string, error) {
	if strings.TrimSpace(projectPath) == "" || strings.TrimSpace(relPath) == "" {
		return "", errors.New("缺少项目路径或文件名")
	}
	root, err := filepath.Abs(projectPath)
	if err != nil {
		return "", err
	}
	rootReal, err := filepath.EvalSymlinks(root)
	if err != nil {
		rootReal = root
	}
	candidate := filepath.Clean(filepath.Join(rootReal, relPath))
	rel, err := filepath.Rel(rootReal, candidate)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return "", errors.New("文件路径超出当前项目目录")
	}
	if _, err := os.Stat(candidate); err != nil {
		return "", fmt.Errorf("未在项目目录中找到文件：%s", relPath)
	}
	// 解析目标文件的符号链接后再做一次边界校验，防止项目内 symlink 指向项目外绕过限制。
	realCandidate, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		return "", fmt.Errorf("无法解析项目文件路径：%s", relPath)
	}
	realRel, err := filepath.Rel(rootReal, realCandidate)
	if err != nil || realRel == ".." || strings.HasPrefix(realRel, ".."+string(os.PathSeparator)) || filepath.IsAbs(realRel) {
		return "", errors.New("文件路径超出当前项目目录")
	}
	return realCandidate, nil
}

// prefsPath 计算界面外观偏好配置文件（desktop-ui-prefs.json）的本地存储路径。
func (a *App) prefsPath() string {
	dir := a.dataDir
	if dir == "" {
		dir = os.Getenv("XINGZHOU_DATA_DIR")
	}
	if dir == "" {
		home, _ := os.UserHomeDir()
		if goruntime.GOOS == "darwin" {
			dir = filepath.Join(home, "Library", "Application Support", "行舟 Native")
		} else {
			dir = filepath.Join(home, ".xingzhou-native")
		}
	}
	return filepath.Join(dir, "desktop-ui-prefs.json")
}

// appendEngineLog 将引擎 stderr 追加到资料目录的 engine.log，崩溃后可据此定位；超过 512KB 时仅保留后半段。
func (a *App) appendEngineLog(line string) {
	path := filepath.Join(filepath.Dir(a.prefsPath()), "engine.log")
	if info, err := os.Stat(path); err == nil && info.Size() > 512*1024 {
		if data, readErr := os.ReadFile(path); readErr == nil && len(data) > 256*1024 {
			_ = os.WriteFile(path, data[len(data)-256*1024:], 0o600)
		}
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = fmt.Fprintf(f, "%s %s\n", time.Now().Format("2006-01-02 15:04:05"), line)
}

// LoadUiPrefs 读取本地界面外观与操作偏好。
func (a *App) LoadUiPrefs() UiPrefs {
	defaults := UiPrefs{
		Theme:           "system",
		FontSize:        13,
		CodeFontSize:    12,
		ReadingWidth:    780,
		SendKey:         "enter",
		ExpandToolSteps: false,
		FullAccess:      false,
		Notifications:   true,
	}
	raw, err := os.ReadFile(a.prefsPath())
	if err != nil {
		return defaults
	}
	var parsed struct {
		Theme           string `json:"theme"`
		FontSize        int    `json:"fontSize"`
		CodeFontSize    int    `json:"codeFontSize"`
		ReadingWidth    int    `json:"readingWidth"`
		SendKey         string `json:"sendKey"`
		ExpandToolSteps bool   `json:"expandToolSteps"`
		FullAccess      bool   `json:"fullAccess"`
		Notifications   *bool  `json:"notifications"`
		ReasoningEffort string `json:"reasoningEffort"`
		LastChatID      string `json:"lastChatId"`
		UiFontSize      int    `json:"ui_font_size"`
		ContentWidth    int    `json:"content_width"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return defaults
	}
	if parsed.Theme == "system" || parsed.Theme == "light" || parsed.Theme == "dark" {
		defaults.Theme = parsed.Theme
	}
	fs := parsed.FontSize
	if fs == 0 {
		fs = parsed.UiFontSize
	}
	rw := parsed.ReadingWidth
	if rw == 0 {
		rw = parsed.ContentWidth
	}
	if fs >= 12 && fs <= 18 {
		defaults.FontSize = fs
	}
	if parsed.CodeFontSize >= 11 && parsed.CodeFontSize <= 16 {
		defaults.CodeFontSize = parsed.CodeFontSize
	}
	if rw >= 640 && rw <= 1080 {
		defaults.ReadingWidth = rw
	}
	if parsed.SendKey == "enter" || parsed.SendKey == "mod-enter" {
		defaults.SendKey = parsed.SendKey
	}
	defaults.ExpandToolSteps = parsed.ExpandToolSteps
	defaults.FullAccess = parsed.FullAccess
	if parsed.Notifications != nil {
		defaults.Notifications = *parsed.Notifications
	}
	switch parsed.ReasoningEffort {
	case "", "none", "minimal", "low", "medium", "high", "xhigh":
		defaults.ReasoningEffort = parsed.ReasoningEffort
	}
	if id := strings.TrimSpace(parsed.LastChatID); id != "" && len(id) <= 128 && !strings.ContainsAny(id, "\r\n\x00") {
		defaults.LastChatID = id
	}
	return defaults
}

// SaveUiPrefs 保存界面外观与操作偏好到本地资料目录。
func (a *App) SaveUiPrefs(prefs UiPrefs) error {
	if prefs.Theme != "system" && prefs.Theme != "light" && prefs.Theme != "dark" {
		prefs.Theme = "system"
	}
	if prefs.FontSize < 12 || prefs.FontSize > 18 {
		prefs.FontSize = 13
	}
	if prefs.CodeFontSize < 11 || prefs.CodeFontSize > 16 {
		prefs.CodeFontSize = 12
	}
	if prefs.ReadingWidth < 640 || prefs.ReadingWidth > 1080 {
		prefs.ReadingWidth = 780
	}
	if prefs.SendKey != "enter" && prefs.SendKey != "mod-enter" {
		prefs.SendKey = "enter"
	}
	switch prefs.ReasoningEffort {
	case "", "none", "minimal", "low", "medium", "high", "xhigh":
	default:
		prefs.ReasoningEffort = ""
	}
	if id := strings.TrimSpace(prefs.LastChatID); id == "" || len(id) > 128 || strings.ContainsAny(id, "\r\n\x00") {
		prefs.LastChatID = ""
	} else {
		prefs.LastChatID = id
	}
	p := a.prefsPath()
	if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(prefs, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(p, encoded, 0600)
}
