// 纯 Go Chrome DevTools Protocol（CDP）浏览器语义操控引擎：支持自动复用/拉起浏览器、DOM 快照标号、引用点击、表单填充与截屏。
package computer

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"time"
)

const (
	defaultExistingCDPPort = 9222
	defaultManagedCDPPort  = 9229
)

// BrowserInput 描述 browser_control 工具的语义操作参数。
type BrowserInput struct {
	Action   string `json:"action"`
	URL      string `json:"url,omitempty"`
	TabID    string `json:"tabId,omitempty"`
	Ref      int    `json:"ref,omitempty"`
	Selector string `json:"selector,omitempty"`
	Text     string `json:"text,omitempty"`
	Key      string `json:"key,omitempty"`
	Script   string `json:"script,omitempty"`
	Submit   bool   `json:"submit,omitempty"`
	Port     int    `json:"port,omitempty"`
}

// BrowserTab 表示浏览器中的一个打开标签页。
type BrowserTab struct {
	ID           string `json:"id"`
	Title        string `json:"title"`
	URL          string `json:"url"`
	Type         string `json:"type,omitempty"`
	WebSocketURL string `json:"webSocketDebuggerUrl,omitempty"`
}

// BrowserResult 封装浏览器操控结果，screenshot 动作额外附带 PNG 字节。
type BrowserResult struct {
	Action   string       `json:"action"`
	Port     int          `json:"port,omitempty"`
	TabID    string       `json:"tabId,omitempty"`
	URL      string       `json:"url,omitempty"`
	Title    string       `json:"title,omitempty"`
	Tabs     []BrowserTab `json:"tabs,omitempty"`
	Snapshot string       `json:"snapshot,omitempty"`
	Value    any          `json:"value,omitempty"`
	Detail   string       `json:"detail,omitempty"`
	PNGBytes []byte       `json:"-"`
}

var cdpMsgSeq atomic.Int64

// ExecuteBrowser 执行一条浏览器 CDP 语义操作；若未连接已运行调试端口则在 open/navigate 时自动拉起受管浏览器。
func ExecuteBrowser(ctx context.Context, profileDir string, input BrowserInput) (BrowserResult, error) {
	if err := CheckNotAborted(); err != nil {
		return BrowserResult{}, err
	}
	act := strings.ToLower(strings.TrimSpace(input.Action))
	if act == "" {
		return BrowserResult{}, errors.New("缺少 browser_control 的 action 参数")
	}

	port, tabs, err := discoverOrLaunchBrowser(ctx, profileDir, input.Port, act == "open" || act == "navigate")
	if err != nil {
		return BrowserResult{}, err
	}

	if act == "tabs" {
		return BrowserResult{
			Action: "tabs",
			Port:   port,
			Tabs:   sanitizeTabs(tabs),
			Detail: fmt.Sprintf("共发现 %d 个浏览器标签页（端口 %d）", len(tabs), port),
		}, nil
	}

	if act == "open" && strings.TrimSpace(input.URL) != "" {
		created, cErr := openNewTab(ctx, port, input.URL)
		if cErr == nil && created.ID != "" {
			time.Sleep(600 * time.Millisecond)
			return BrowserResult{
				Action: "open",
				Port:   port,
				TabID:  created.ID,
				URL:    input.URL,
				Title:  created.Title,
				Detail: "已在新标签页打开 " + input.URL,
			}, nil
		}
	}

	tab, err := pickTab(tabs, input.TabID)
	if err != nil {
		return BrowserResult{}, err
	}
	if tab.WebSocketURL == "" {
		return BrowserResult{}, errors.New("目标标签页未暴露 WebSocket 调试地址（可能已被另一个 DevTools 占连）")
	}

	cdpCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	ws, err := dialWebSocket(cdpCtx, tab.WebSocketURL)
	if err != nil {
		return BrowserResult{}, fmt.Errorf("连接浏览器 CDP 失败: %w", err)
	}
	defer ws.Close()

	switch act {
	case "open", "navigate":
		targetURL := strings.TrimSpace(input.URL)
		if targetURL == "" {
			return BrowserResult{Action: act, Port: port, TabID: tab.ID, URL: tab.URL, Title: tab.Title, Detail: "浏览器已就绪"}, nil
		}
		if _, err := cdpCall(cdpCtx, ws, "Page.enable", nil); err != nil {
			return BrowserResult{}, err
		}
		if _, err := cdpCall(cdpCtx, ws, "Page.navigate", map[string]any{"url": targetURL}); err != nil {
			return BrowserResult{}, err
		}
		time.Sleep(900 * time.Millisecond)
		title, curURL := readPageMeta(cdpCtx, ws)
		return BrowserResult{
			Action: act, Port: port, TabID: tab.ID, URL: curURL, Title: title,
			Detail: "已导航至 " + curURL,
		}, nil

	case "back":
		_, err := evalJS(cdpCtx, ws, "history.back(); true")
		if err != nil {
			return BrowserResult{}, err
		}
		time.Sleep(450 * time.Millisecond)
		title, curURL := readPageMeta(cdpCtx, ws)
		return BrowserResult{Action: "back", Port: port, TabID: tab.ID, URL: curURL, Title: title, Detail: "已后退至 " + curURL}, nil

	case "reload":
		if _, err := cdpCall(cdpCtx, ws, "Page.reload", nil); err != nil {
			return BrowserResult{}, err
		}
		time.Sleep(600 * time.Millisecond)
		title, curURL := readPageMeta(cdpCtx, ws)
		return BrowserResult{Action: "reload", Port: port, TabID: tab.ID, URL: curURL, Title: title, Detail: "已刷新页面"}, nil

	case "snapshot":
		val, err := evalJS(cdpCtx, ws, domSnapshotScript)
		if err != nil {
			return BrowserResult{}, err
		}
		snapText, _ := val.(string)
		title, curURL := readPageMeta(cdpCtx, ws)
		return BrowserResult{
			Action: "snapshot", Port: port, TabID: tab.ID, URL: curURL, Title: title,
			Snapshot: snapText, Detail: fmt.Sprintf("已抓取页面快照：%s", title),
		}, nil

	case "click":
		targetJS, err := buildTargetLocatorJS(input.Ref, input.Selector)
		if err != nil {
			return BrowserResult{}, err
		}
		script := fmt.Sprintf(`(() => {
			const el = %s;
			if (!el) return { ok: false, error: "未找到目标元素，请先重新执行 browser_control snapshot" };
			el.scrollIntoView({ block: "center", inline: "center" });
			el.focus && el.focus();
			el.click();
			return { ok: true, tag: el.tagName, text: (el.innerText || el.getAttribute("aria-label") || el.value || "").trim().slice(0, 80) };
		})()`, targetJS)
		val, err := evalJS(cdpCtx, ws, script)
		if err != nil {
			return BrowserResult{}, err
		}
		if err := checkJSOk(val); err != nil {
			return BrowserResult{}, err
		}
		time.Sleep(250 * time.Millisecond)
		title, curURL := readPageMeta(cdpCtx, ws)
		return BrowserResult{Action: "click", Port: port, TabID: tab.ID, URL: curURL, Title: title, Value: val, Detail: "已点击页面元素"}, nil

	case "fill":
		targetJS, err := buildTargetLocatorJS(input.Ref, input.Selector)
		if err != nil {
			return BrowserResult{}, err
		}
		encodedText, _ := json.Marshal(input.Text)
		script := fmt.Sprintf(`(() => {
			const el = %s;
			if (!el) return { ok: false, error: "未找到目标输入框，请先重新执行 browser_control snapshot" };
			el.scrollIntoView({ block: "center", inline: "center" });
			el.focus && el.focus();
			const val = %s;
			if (el.isContentEditable) {
				el.textContent = val;
			} else {
				const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
				const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
				if (setter) setter.call(el, val);
				else el.value = val;
			}
			el.dispatchEvent(new Event("input", { bubbles: true }));
			el.dispatchEvent(new Event("change", { bubbles: true }));
			if (%v && el.form && el.form.requestSubmit) {
				el.form.requestSubmit();
			}
			return { ok: true, tag: el.tagName, length: val.length };
		})()`, targetJS, string(encodedText), input.Submit)
		val, err := evalJS(cdpCtx, ws, script)
		if err != nil {
			return BrowserResult{}, err
		}
		if err := checkJSOk(val); err != nil {
			return BrowserResult{}, err
		}
		if input.Submit {
			_ = dispatchCDPKey(cdpCtx, ws, "Enter")
		}
		return BrowserResult{Action: "fill", Port: port, TabID: tab.ID, URL: tab.URL, Title: tab.Title, Value: val, Detail: fmt.Sprintf("已填充 %d 字符", len([]rune(input.Text)))}, nil

	case "press":
		key := strings.TrimSpace(input.Key)
		if key == "" {
			return BrowserResult{}, errors.New("press 动作需要提供 key（例如 Enter、Escape、Tab）")
		}
		if err := dispatchCDPKey(cdpCtx, ws, key); err != nil {
			return BrowserResult{}, err
		}
		return BrowserResult{Action: "press", Port: port, TabID: tab.ID, Detail: "已按下按键 " + key}, nil

	case "eval":
		if strings.TrimSpace(input.Script) == "" {
			return BrowserResult{}, errors.New("eval 动作需要提供 script")
		}
		val, err := evalJS(cdpCtx, ws, input.Script)
		if err != nil {
			return BrowserResult{}, err
		}
		return BrowserResult{Action: "eval", Port: port, TabID: tab.ID, Value: val, Detail: "脚本执行完成"}, nil

	case "screenshot":
		rawRes, err := cdpCall(cdpCtx, ws, "Page.captureScreenshot", map[string]any{"format": "png"})
		if err != nil {
			return BrowserResult{}, err
		}
		var shot struct {
			Data string `json:"data"`
		}
		if err := json.Unmarshal(rawRes, &shot); err != nil || shot.Data == "" {
			return BrowserResult{}, errors.New("浏览器截屏数据为空")
		}
		pngBytes, err := base64.StdEncoding.DecodeString(shot.Data)
		if err != nil {
			return BrowserResult{}, err
		}
		title, curURL := readPageMeta(cdpCtx, ws)
		return BrowserResult{
			Action: "screenshot", Port: port, TabID: tab.ID, URL: curURL, Title: title,
			PNGBytes: pngBytes, Detail: fmt.Sprintf("已截取网页画面：%s", title),
		}, nil

	default:
		return BrowserResult{}, fmt.Errorf("不支持的浏览器动作 %q（支持 open/tabs/navigate/back/reload/snapshot/click/fill/press/eval/screenshot）", input.Action)
	}
}

// discoverOrLaunchBrowser 探测已有本机 CDP 端口（9222/9229），必要时启动行舟受管 Chrome 实例。
func discoverOrLaunchBrowser(ctx context.Context, profileDir string, customPort int, allowLaunch bool) (int, []BrowserTab, error) {
	candidates := []int{defaultExistingCDPPort, defaultManagedCDPPort}
	if customPort > 0 {
		candidates = []int{customPort}
	}
	for _, p := range candidates {
		if tabs, err := fetchCDPTabs(ctx, p); err == nil {
			return p, tabs, nil
		}
	}
	if !allowLaunch {
		return 0, nil, errors.New("未检测到已开启远程调试的浏览器（端口 9222/9229）；可先调用 browser_control action=\"open\" 自动启动受管 Chrome，或在启动 Chrome 时附加 --remote-debugging-port=9222")
	}

	port := defaultManagedCDPPort
	if customPort > 0 {
		port = customPort
	}
	bin := findBrowserBinary()
	if bin == "" {
		return 0, nil, errors.New("本机未找到 Chrome / Chromium / Edge / Brave 浏览器")
	}
	userData := filepath.Join(profileDir, "browser-profile")
	if profileDir == "" {
		userData = filepath.Join(os.TempDir(), "xingzhou-browser-profile")
	}
	_ = os.MkdirAll(userData, 0700)

	cmd := exec.Command(bin,
		fmt.Sprintf("--remote-debugging-port=%d", port),
		"--user-data-dir="+userData,
		"--no-first-run",
		"--no-default-browser-check",
		"about:blank",
	)
	if err := cmd.Start(); err != nil {
		return 0, nil, fmt.Errorf("启动受管浏览器失败: %w", err)
	}

	deadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(deadline) {
		if tabs, err := fetchCDPTabs(ctx, port); err == nil && len(tabs) > 0 {
			return port, tabs, nil
		}
		select {
		case <-ctx.Done():
			return 0, nil, ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
	}
	return 0, nil, fmt.Errorf("已启动浏览器，但等待调试端口 %d 就绪超时", port)
}

// findBrowserBinary 查找本机已安装的 Chromium 内核浏览器可执行文件路径。
func findBrowserBinary() string {
	var paths []string
	if runtime.GOOS == "darwin" {
		paths = []string{
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
			"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
			"/Applications/Arc.app/Contents/MacOS/Arc",
		}
	}
	for _, p := range paths {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	for _, name := range []string{"google-chrome", "chromium", "chromium-browser", "microsoft-edge"} {
		if p, err := exec.LookPath(name); err == nil {
			return p
		}
	}
	return ""
}

// fetchCDPTabs 查询本机 CDP HTTP 端点返回的所有页面类型标签页。
func fetchCDPTabs(ctx context.Context, port int) ([]BrowserTab, error) {
	reqCtx, cancel := context.WithTimeout(ctx, 1200*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/json/list", port), nil)
	if err != nil {
		return nil, err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
	if err != nil {
		return nil, err
	}
	var all []BrowserTab
	if err := json.Unmarshal(body, &all); err != nil {
		return nil, err
	}
	var pages []BrowserTab
	for _, t := range all {
		if t.Type == "page" {
			pages = append(pages, t)
		}
	}
	return pages, nil
}

// openNewTab 通过 CDP HTTP 接口新建标签页并打开目标 URL。
func openNewTab(ctx context.Context, port int, rawURL string) (BrowserTab, error) {
	reqCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	endpoint := fmt.Sprintf("http://127.0.0.1:%d/json/new?%s", port, url.QueryEscape(rawURL))
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPut, endpoint, nil)
	if err != nil {
		return BrowserTab{}, err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return BrowserTab{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		// 旧版 Chrome 使用 GET /json/new
		req2, _ := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
		resp2, err2 := http.DefaultClient.Do(req2)
		if err2 != nil {
			return BrowserTab{}, err2
		}
		defer resp2.Body.Close()
		resp = resp2
	}
	var tab BrowserTab
	if err := json.NewDecoder(resp.Body).Decode(&tab); err != nil {
		return BrowserTab{}, err
	}
	return tab, nil
}

func sanitizeTabs(tabs []BrowserTab) []BrowserTab {
	out := make([]BrowserTab, 0, len(tabs))
	for _, t := range tabs {
		out = append(out, BrowserTab{ID: t.ID, Title: t.Title, URL: t.URL})
	}
	return out
}

func pickTab(tabs []BrowserTab, tabID string) (BrowserTab, error) {
	if len(tabs) == 0 {
		return BrowserTab{}, errors.New("浏览器当前没有打开的页面标签")
	}
	if tabID != "" {
		for _, t := range tabs {
			if t.ID == tabID {
				return t, nil
			}
		}
		return BrowserTab{}, fmt.Errorf("未找到标签页 %q", tabID)
	}
	return tabs[0], nil
}

// cdpCall 发送一条 CDP JSON-RPC 指令并阻塞读取对应 id 的响应结果（自动忽略异步事件帧）。
func cdpCall(ctx context.Context, ws *wsConn, method string, params map[string]any) (json.RawMessage, error) {
	id := cdpMsgSeq.Add(1)
	payload, err := json.Marshal(map[string]any{
		"id":     id,
		"method": method,
		"params": params,
	})
	if err != nil {
		return nil, err
	}
	if err := ws.WriteText(ctx, payload); err != nil {
		return nil, err
	}
	for {
		raw, err := ws.ReadText(ctx)
		if err != nil {
			return nil, err
		}
		var env struct {
			ID     int64           `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if err := json.Unmarshal(raw, &env); err != nil || env.ID != id {
			continue
		}
		if env.Error != nil {
			return nil, errors.New("CDP 错误: " + env.Error.Message)
		}
		return env.Result, nil
	}
}

func evalJS(ctx context.Context, ws *wsConn, expr string) (any, error) {
	raw, err := cdpCall(ctx, ws, "Runtime.evaluate", map[string]any{
		"expression":    expr,
		"returnByValue": true,
		"awaitPromise":  true,
	})
	if err != nil {
		return nil, err
	}
	var res struct {
		Result struct {
			Value any `json:"value"`
		} `json:"result"`
		ExceptionDetails *struct {
			Text      string `json:"text"`
			Exception *struct {
				Description string `json:"description"`
			} `json:"exception"`
		} `json:"exceptionDetails"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		return nil, err
	}
	if res.ExceptionDetails != nil {
		msg := res.ExceptionDetails.Text
		if res.ExceptionDetails.Exception != nil && res.ExceptionDetails.Exception.Description != "" {
			msg = res.ExceptionDetails.Exception.Description
		}
		return nil, errors.New("页面脚本异常: " + msg)
	}
	return res.Result.Value, nil
}

func readPageMeta(ctx context.Context, ws *wsConn) (string, string) {
	val, err := evalJS(ctx, ws, `({ title: document.title || "", url: location.href || "" })`)
	if err != nil {
		return "", ""
	}
	m, _ := val.(map[string]any)
	title, _ := m["title"].(string)
	curURL, _ := m["url"].(string)
	return title, curURL
}

func buildTargetLocatorJS(ref int, selector string) (string, error) {
	if ref > 0 {
		return fmt.Sprintf(`document.querySelector('[data-xz-ref="%d"]')`, ref), nil
	}
	if strings.TrimSpace(selector) != "" {
		enc, _ := json.Marshal(strings.TrimSpace(selector))
		return fmt.Sprintf(`document.querySelector(%s)`, string(enc)), nil
	}
	return "", errors.New("请提供 ref（来自 browser_control snapshot）或 CSS selector")
}

func checkJSOk(val any) error {
	m, ok := val.(map[string]any)
	if !ok {
		return nil
	}
	if okVal, has := m["ok"].(bool); has && !okVal {
		msg, _ := m["error"].(string)
		if msg == "" {
			msg = "页面元素操作失败"
		}
		return errors.New(msg)
	}
	return nil
}

func dispatchCDPKey(ctx context.Context, ws *wsConn, key string) error {
	params := map[string]any{"type": "keyDown", "key": key}
	if strings.EqualFold(key, "enter") {
		params["key"] = "Enter"
		params["code"] = "Enter"
		params["windowsVirtualKeyCode"] = 13
		params["text"] = "\r"
	} else if strings.EqualFold(key, "escape") || strings.EqualFold(key, "esc") {
		params["key"] = "Escape"
		params["code"] = "Escape"
		params["windowsVirtualKeyCode"] = 27
	} else if strings.EqualFold(key, "tab") {
		params["key"] = "Tab"
		params["code"] = "Tab"
		params["windowsVirtualKeyCode"] = 9
	}
	if _, err := cdpCall(ctx, ws, "Input.dispatchKeyEvent", params); err != nil {
		return err
	}
	params["type"] = "keyUp"
	delete(params, "text")
	_, err := cdpCall(ctx, ws, "Input.dispatchKeyEvent", params)
	return err
}

// domSnapshotScript 扫描视口内可见交互元素并写入 data-xz-ref="1..N"，返回高信噪比页面结构摘要。
const domSnapshotScript = `(() => {
	const old = document.querySelectorAll('[data-xz-ref]');
	for (const el of old) el.removeAttribute('data-xz-ref');
	const selector = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="tab"], [role="textbox"], [contenteditable="true"]';
	const nodes = Array.from(document.querySelectorAll(selector));
	const lines = [];
	lines.push('页面标题: ' + (document.title || '(无标题)'));
	lines.push('当前地址: ' + location.href);
	lines.push('可交互元素（可用 ref 直接 click 或 fill）:');
	let ref = 0;
	for (const el of nodes) {
		if (ref >= 90) break;
		const rect = el.getBoundingClientRect();
		if (rect.width < 4 || rect.height < 4) continue;
		if (rect.bottom < 0 || rect.top > window.innerHeight + 600) continue;
		const style = getComputedStyle(el);
		if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') continue;
		ref++;
		el.setAttribute('data-xz-ref', String(ref));
		const tag = el.tagName.toLowerCase();
		const type = el.getAttribute('type') || '';
		const role = el.getAttribute('role') || '';
		const label = (
			el.getAttribute('aria-label') ||
			el.getAttribute('placeholder') ||
			el.innerText ||
			el.value ||
			el.getAttribute('title') ||
			''
		).replace(/\s+/g, ' ').trim().slice(0, 72);
		const extra = [type ? 'type=' + type : '', role ? 'role=' + role : '', el.href ? 'href=' + el.href.slice(0, 60) : ''].filter(Boolean).join(' ');
		lines.push('[' + ref + '] <' + tag + (extra ? ' ' + extra : '') + '> "' + label + '"');
	}
	const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 1400);
	if (bodyText) {
		lines.push('\n页面正文摘录:\n' + bodyText);
	}
	return lines.join('\n');
})()`
