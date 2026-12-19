package computer

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func makeTestPNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	bg := color.RGBA{R: 245, G: 245, B: 245, A: 255}
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetRGBA(x, y, bg)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestProcessAndAnnotatePNG(t *testing.T) {
	// 模拟 Retina 2x 截图（2000x1200 -> 逻辑 1000x600）
	raw := makeTestPNG(t, 2000, 1200)
	elements := []UIElement{
		{ID: 1, Role: "AXButton", Title: "发送", Bounds: Rect{X: 120, Y: 80, W: 90, H: 36}, Enabled: true},
		{ID: 2, Role: "AXTextField", Title: "搜索框", Bounds: Rect{X: 300, Y: 80, W: 240, H: 36}, Enabled: true},
		{ID: 12, Role: "AXCheckBox", Title: "记住", Bounds: Rect{X: 120, Y: 160, W: 24, H: 24}, Enabled: true},
	}
	outBytes, w, h, err := ProcessAndAnnotatePNG(raw, 0, 0, 1000, 600, elements, true)
	if err != nil {
		t.Fatalf("标注 PNG 失败: %v", err)
	}
	if w != 1000 || h != 600 {
		t.Fatalf("期望缩放到逻辑尺寸 1000x600，实际 %dx%d", w, h)
	}
	decoded, err := png.Decode(bytes.NewReader(outBytes))
	if err != nil {
		t.Fatalf("解码标注结果失败: %v", err)
	}
	// 验证第 1 个按钮边框处已被画成红色（非背景灰）
	r, g, b, _ := decoded.At(120, 80).RGBA()
	if r>>8 != 220 || g>>8 != 38 || b>>8 != 38 {
		t.Fatalf("期望控件 [1] 边框为红色，实际 RGB=(%d,%d,%d)", r>>8, g>>8, b>>8)
	}
	// 验证第 2 个输入框边框处已被画成蓝色
	r2, g2, b2, _ := decoded.At(300, 80).RGBA()
	if r2>>8 != 37 || g2>>8 != 99 || b2>>8 != 235 {
		t.Fatalf("期望控件 [2] 输入框边框为蓝色，实际 RGB=(%d,%d,%d)", r2>>8, g2>>8, b2>>8)
	}
}

func TestSnapshotStorePolicyAndEmergencyStop(t *testing.T) {
	store := &SnapshotStore{}
	if _, _, err := store.ResolveElement(1); err == nil {
		t.Fatal("空快照解析应返回错误")
	}
	snapID := store.Put("Safari", "com.apple.Safari", 123, 456, Rect{X: 0, Y: 0, W: 1200, H: 800}, []UIElement{
		{ID: 1, Role: "AXButton", Title: "刷新", Bounds: Rect{X: 50, Y: 40, W: 30, H: 20}, Enabled: true},
	})
	if snapID == "" {
		t.Fatal("应生成快照 ID")
	}
	el, snap, err := store.ResolveElement(1)
	if err != nil || snap.AppName != "Safari" || el.Label() != "刷新" {
		t.Fatalf("解析控件失败: el=%+v snap=%+v err=%v", el, snap, err)
	}
	cx, cy := el.Bounds.Center()
	if cx != 65 || cy != 50 {
		t.Fatalf("中心坐标计算错误: (%d,%d)", cx, cy)
	}

	// 验证默认黑名单拦截密码管理器与钥匙串
	var defaultPolicy Policy
	if err := defaultPolicy.CheckAppAllowed("1Password", "com.1password.1password"); err == nil {
		t.Fatal("默认策略应拦截 1Password")
	}
	if err := defaultPolicy.CheckAppAllowed("钥匙串访问", "com.apple.keychainaccess"); err == nil {
		t.Fatal("默认策略应拦截钥匙串访问")
	}
	if err := defaultPolicy.CheckAppAllowed("Safari", "com.apple.Safari"); err != nil {
		t.Fatalf("Safari 不应被拦截: %v", err)
	}

	// 验证急停锁
	ClearEmergencyStop()
	if err := CheckNotAborted(); err != nil {
		t.Fatalf("清除急停后应允许执行: %v", err)
	}
	TriggerEmergencyStop()
	defer ClearEmergencyStop()
	if err := CheckNotAborted(); err == nil {
		t.Fatal("触发急停后应拦截操控")
	}
}

func TestParseHotkey(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("虚拟键码映射仅在 macOS 验证")
	}
	code, flags, err := ParseHotkey([]string{"cmd", "shift", "p"})
	if err != nil {
		t.Fatalf("解析 cmd+shift+p 失败: %v", err)
	}
	if code == 0 || flags == 0 {
		t.Fatalf("期望非零键码与修饰掩码: code=%x flags=%x", code, flags)
	}
	if _, _, err := ParseHotkey([]string{"cmd"}); err == nil {
		t.Fatal("仅修饰键应返回错误")
	}
	if _, _, err := ParseHotkey([]string{"unknown_key_xyz"}); err == nil {
		t.Fatal("未知按键应返回错误")
	}
}

func TestPureGoWebSocketAndMockCDPBrowser(t *testing.T) {
	ClearEmergencyStop()
	pngSample := base64.StdEncoding.EncodeToString(makeTestPNG(t, 120, 80))

	// 启动一个本地模拟 CDP HTTP + WebSocket 服务器，验证零依赖 WebSocket 与 CDP 协议全链路。
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port

	mux := http.NewServeMux()
	mux.HandleFunc("/json/list", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode([]BrowserTab{{
			ID:           "tab-1",
			Type:         "page",
			Title:        "示例页面",
			URL:          "https://example.com",
			WebSocketURL: fmt.Sprintf("ws://127.0.0.1:%d/devtools/page/tab-1", port),
		}})
	})
	mux.HandleFunc("/devtools/page/tab-1", func(w http.ResponseWriter, r *http.Request) {
		key := r.Header.Get("Sec-WebSocket-Key")
		sum := sha1.Sum([]byte(key + wsGUID))
		accept := base64.StdEncoding.EncodeToString(sum[:])

		hj, ok := w.(http.Hijacker)
		if !ok {
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = io.WriteString(rw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "+accept+"\r\n\r\n")
		_ = rw.Flush()

		for {
			msg, err := readServerMaskedWS(rw.Reader)
			if err != nil {
				return
			}
			var req struct {
				ID     int64          `json:"id"`
				Method string         `json:"method"`
				Params map[string]any `json:"params"`
			}
			_ = json.Unmarshal(msg, &req)
			var result any
			switch req.Method {
			case "Runtime.evaluate":
				expr, _ := req.Params["expression"].(string)
				switch {
				case strings.Contains(expr, "data-xz-ref") && strings.Contains(expr, "页面标题"):
					result = map[string]any{"result": map[string]any{"value": "页面标题: 示例页面\n[1] <button> \"登录\""}}
				case strings.Contains(expr, "document.title"):
					result = map[string]any{"result": map[string]any{"value": map[string]any{"title": "示例页面", "url": "https://example.com"}}}
				default:
					result = map[string]any{"result": map[string]any{"value": map[string]any{"ok": true}}}
				}
			case "Page.captureScreenshot":
				result = map[string]any{"data": pngSample}
			default:
				result = map[string]any{}
			}
			reply, _ := json.Marshal(map[string]any{"id": req.ID, "result": result})
			_ = writeServerPlainWS(conn, reply)
		}
	})

	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	ctx := context.Background()
	tabsRes, err := ExecuteBrowser(ctx, "", BrowserInput{Action: "tabs", Port: port})
	if err != nil || len(tabsRes.Tabs) != 1 || tabsRes.Tabs[0].Title != "示例页面" {
		t.Fatalf("tabs 失败: res=%+v err=%v", tabsRes, err)
	}
	snapRes, err := ExecuteBrowser(ctx, "", BrowserInput{Action: "snapshot", Port: port})
	if err != nil || !strings.Contains(snapRes.Snapshot, "[1] <button>") {
		t.Fatalf("snapshot 失败: res=%+v err=%v", snapRes, err)
	}
	if _, err := ExecuteBrowser(ctx, "", BrowserInput{Action: "click", Ref: 1, Port: port}); err != nil {
		t.Fatalf("click 失败: %v", err)
	}
	shotRes, err := ExecuteBrowser(ctx, "", BrowserInput{Action: "screenshot", Port: port})
	if err != nil || len(shotRes.PNGBytes) == 0 {
		t.Fatalf("screenshot 失败: len=%d err=%v", len(shotRes.PNGBytes), err)
	}
}

func readServerMaskedWS(br *bufio.Reader) ([]byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil {
		return nil, err
	}
	n := uint64(hdr[1] & 0x7f)
	if n == 126 {
		var ext [2]byte
		if _, err := io.ReadFull(br, ext[:]); err != nil {
			return nil, err
		}
		n = uint64(binary.BigEndian.Uint16(ext[:]))
	} else if n == 127 {
		var ext [8]byte
		if _, err := io.ReadFull(br, ext[:]); err != nil {
			return nil, err
		}
		n = binary.BigEndian.Uint64(ext[:])
	}
	var mask [4]byte
	if _, err := io.ReadFull(br, mask[:]); err != nil {
		return nil, err
	}
	data := make([]byte, n)
	if _, err := io.ReadFull(br, data); err != nil {
		return nil, err
	}
	for i := range data {
		data[i] ^= mask[i%4]
	}
	return data, nil
}

func writeServerPlainWS(w io.Writer, payload []byte) error {
	var hdr [10]byte
	hdr[0] = 0x81
	n := len(payload)
	idx := 2
	switch {
	case n < 126:
		hdr[1] = byte(n)
	case n <= 65535:
		hdr[1] = 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
		idx = 4
	default:
		hdr[1] = 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
		idx = 10
	}
	if _, err := w.Write(hdr[:idx]); err != nil {
		return err
	}
	_, err := w.Write(payload)
	return err
}

func TestPolicyAlwaysIncludesDefaultBlockedApps(t *testing.T) {
	custom := Policy{BlockedApps: []string{"微信支付"}}
	if err := custom.CheckAppAllowed("1Password", "com.1password.1password"); err == nil {
		t.Fatal("自定义黑名单不应替换默认保护名单，仍应拦截 1Password")
	}
	if err := custom.CheckAppAllowed("钥匙串访问", "com.apple.keychainaccess"); err == nil {
		t.Fatal("自定义黑名单不应替换默认保护名单，仍应拦截钥匙串访问")
	}
	if err := custom.CheckAppAllowed("微信支付", ""); err == nil {
		t.Fatal("自定义黑名单应拦截对应应用")
	}
	if err := custom.CheckAppAllowed("Safari", "com.apple.Safari"); err != nil {
		t.Fatalf("未命中黑名单的应用应允许: %v", err)
	}
}

func TestSelectTargetWindow(t *testing.T) {
	windows := []WindowInfo{
		{AppName: "Finder", BundleID: "com.apple.finder", Frontmost: false},
		{AppName: "Safari", BundleID: "com.apple.Safari", Frontmost: true},
	}
	if got, err := selectTargetWindow(windows, ""); err != nil || got == nil || got.AppName != "Safari" {
		t.Fatalf("留空应选前台窗口: got=%+v err=%v", got, err)
	}
	if got, err := selectTargetWindow(windows, "com.apple.finder"); err != nil || got == nil || got.AppName != "Finder" {
		t.Fatalf("应按 BundleID 精确匹配: got=%+v err=%v", got, err)
	}
	if got, err := selectTargetWindow(windows, "Saf"); err != nil || got == nil || got.AppName != "Safari" {
		t.Fatalf("应按名称包含匹配: got=%+v err=%v", got, err)
	}
	if got, err := selectTargetWindow(windows, "不存在的应用"); err == nil || got != nil {
		t.Fatalf("指定应用无匹配窗口应报错而不是回落到其他应用: got=%+v err=%v", got, err)
	}
	if !strings.Contains(func() string { _, err := selectTargetWindow(windows, "不存在的应用"); return err.Error() }(), "Safari") {
		t.Fatal("未匹配错误应列出当前可见应用辅助排查")
	}
}

func TestValidateSnapshotForAction(t *testing.T) {
	now := time.Now()
	snap := &Snapshot{
		ID:        "snap_1",
		AppName:   "Safari",
		BundleID:  "com.apple.Safari",
		CreatedAt: now,
	}
	windows := []WindowInfo{
		{AppName: "Safari", BundleID: "com.apple.Safari", Frontmost: true},
		{AppName: "Finder", BundleID: "com.apple.finder"},
	}
	if err := ValidateSnapshotForAction(snap, windows, now); err != nil {
		t.Fatalf("新鲜且前台一致应通过: %v", err)
	}
	if err := ValidateSnapshotForAction(snap, []WindowInfo{{AppName: "Finder", BundleID: "com.apple.finder", Frontmost: true}}, now); err == nil {
		t.Fatal("前台应用与快照不一致应拦截")
	}
	if err := ValidateSnapshotForAction(snap, windows, now.Add(SnapshotTTL+time.Second)); err == nil {
		t.Fatal("过期快照应拦截并要求重新巡检")
	}
	if err := ValidateSnapshotForAction(nil, windows, now); err == nil {
		t.Fatal("空快照应报错")
	}
	// BundleID 缺失时按应用名兜底比较
	byName := &Snapshot{AppName: "Safari", CreatedAt: now}
	if err := ValidateSnapshotForAction(byName, []WindowInfo{{AppName: "Safari", Frontmost: true}}, now); err != nil {
		t.Fatalf("缺少 BundleID 时应按名称匹配: %v", err)
	}
}

func TestSnapshotStoresIsolateElementsAcrossSessions(t *testing.T) {
	storeA := &SnapshotStore{}
	storeB := &SnapshotStore{}
	storeA.Put("Safari", "com.apple.Safari", 1, 10, Rect{}, []UIElement{{ID: 1, Title: "登录"}})
	storeB.Put("Finder", "com.apple.finder", 2, 20, Rect{}, []UIElement{{ID: 1, Title: "文件"}})
	elA, snapA, err := storeA.ResolveElement(1)
	if err != nil || snapA.AppName != "Safari" || elA.Title != "登录" {
		t.Fatalf("会话 A 快照不应被会话 B 覆盖: el=%+v snap=%+v err=%v", elA, snapA, err)
	}
	elB, snapB, err := storeB.ResolveElement(1)
	if err != nil || snapB.AppName != "Finder" || elB.Title != "文件" {
		t.Fatalf("会话 B 快照解析失败: el=%+v snap=%+v err=%v", elB, snapB, err)
	}
}

func TestCheckActionCanceledHonorsContextAndEmergencyStop(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	if err := checkActionCanceled(ctx); err != nil {
		t.Fatalf("正常上下文应通过: %v", err)
	}
	cancel()
	if err := checkActionCanceled(ctx); err == nil {
		t.Fatal("上下文取消后应阻止回车提交")
	}
	ClearEmergencyStop()
	TriggerEmergencyStop()
	defer ClearEmergencyStop()
	if err := checkActionCanceled(context.Background()); err == nil {
		t.Fatal("触发急停后应阻止回车提交")
	}
	ClearEmergencyStop()
	if err := checkActionCanceled(context.Background()); err != nil {
		t.Fatalf("急停窗口结束/清除后应恢复: %v", err)
	}
}

func TestComputerPreviewStateAndVersioning(t *testing.T) {
	ClearPreview()
	defer ClearPreview()
	empty := PreviewSince(-1)
	if empty.AppName != "" || len(empty.ImageBase64) != 0 {
		t.Fatalf("清空后预览应为空: %+v", empty)
	}
	SetPreview("Safari", "desktop_action", "点击 登录", []byte{1, 2, 3})
	first := PreviewSince(empty.Version)
	if !first.Changed || first.AppName != "Safari" || first.Detail != "点击 登录" || len(first.ImageBase64) != 3 {
		t.Fatalf("首次预览应返回截图与状态: %+v", first)
	}
	same := PreviewSince(first.Version)
	if same.Changed || same.ImageBase64 != nil || same.AppName != "Safari" {
		t.Fatalf("版本未变化时应只返回轻量状态: %+v", same)
	}
	UpdatePreviewMeta("Finder", "desktop_action", "打开窗口")
	meta := PreviewSince(first.Version)
	if !meta.Changed || meta.AppName != "Finder" || meta.Detail != "打开窗口" || len(meta.ImageBase64) != 3 {
		t.Fatalf("仅更新状态也应递增版本并保留截图: %+v", meta)
	}
	ClearPreview()
	cleared := PreviewSince(meta.Version)
	if !cleared.Changed || cleared.AppName != "" || len(cleared.ImageBase64) != 0 {
		t.Fatalf("清空后应返回空状态并通知版本变化: %+v", cleared)
	}
}

func TestScanInstalledAppsDedupAndSort(t *testing.T) {
	root := t.TempDir()
	mk := func(rel string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Join(root, rel), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	mk("Safari.app")
	mk("WeChat.app")
	mk("Utilities/Calculator.app")
	mk("Utilities/Terminal.app")
	mk("Nested/Group/TooDeep.app")
	mk(".Hidden.app")
	mk("Safari.app/Contents/Resources") // 已安装应用内部目录不应被继续扫描
	if err := os.WriteFile(filepath.Join(root, "README.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	apps := scanInstalledApps([]string{root, filepath.Join(root, "Safari.app")})
	want := []string{"Calculator", "Safari", "Terminal", "WeChat"}
	if len(apps) != len(want) {
		t.Fatalf("扫描应用数量不符: got=%v want=%v", apps, want)
	}
	for i := range want {
		if apps[i] != want[i] {
			t.Fatalf("扫描应用排序/去重不符: got=%v want=%v", apps, want)
		}
	}
}

func TestWindowInfoFrontmostAcceptsBoolAndNumber(t *testing.T) {
	cases := []struct {
		raw  string
		want bool
	}{
		{`{"appName":"Safari","frontmost":true}`, true},
		{`{"appName":"Safari","frontmost":false}`, false},
		{`{"appName":"Safari","frontmost":1}`, true},
		{`{"appName":"Safari","frontmost":0}`, false},
		{`{"appName":"Safari"}`, false},
	}
	for _, c := range cases {
		var win WindowInfo
		if err := json.Unmarshal([]byte(c.raw), &win); err != nil {
			t.Fatalf("解析 %s 失败: %v", c.raw, err)
		}
		if win.Frontmost != c.want {
			t.Fatalf("解析 %s 的 frontmost 应为 %v，实际 %v", c.raw, c.want, win.Frontmost)
		}
	}
}
