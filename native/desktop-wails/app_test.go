package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func TestResolveSafeProjectFile(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "report.html")
	if err := os.WriteFile(target, []byte("<h1>ok</h1>"), 0600); err != nil {
		t.Fatal(err)
	}

	resolved, err := resolveSafeProjectFile(root, "report.html")
	if err != nil {
		t.Fatalf("合法项目文件应通过解析: %v", err)
	}
	want, _ := filepath.EvalSymlinks(target)
	if resolved != want {
		t.Fatalf("路径不一致: got=%s want=%s", resolved, want)
	}

	if _, err := resolveSafeProjectFile(root, "../outside.txt"); err == nil {
		t.Fatal("越界路径必须被拒绝")
	}
	if _, err := resolveSafeProjectFile(root, "missing.txt"); err == nil {
		t.Fatal("不存在的文件应返回错误")
	}

	outside := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outside, []byte("secret"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "escape.txt")); err != nil {
		t.Fatal(err)
	}
	if _, err := resolveSafeProjectFile(root, "escape.txt"); err == nil {
		t.Fatal("指向项目外的符号链接必须被拒绝")
	}
}

func TestUiPrefsPersistence(t *testing.T) {
	dir := t.TempDir()
	app := NewApp("", "core", dir)
	def := app.LoadUiPrefs()
	if def.Theme != "system" || def.FontSize != 13 || def.CodeFontSize != 12 || def.ReadingWidth != 780 || def.SendKey != "enter" || def.ExpandToolSteps || def.FullAccess || !def.Notifications {
		t.Fatalf("默认外观偏好异常: %+v", def)
	}

	want := UiPrefs{
		Theme:           "light",
		FontSize:        14,
		CodeFontSize:    13,
		ReadingWidth:    980,
		SendKey:         "mod-enter",
		ExpandToolSteps: true,
		FullAccess:      true,
		Notifications:   true,
		ReasoningEffort: "xhigh",
		LastChatID:      "chat_last_opened",
	}
	if err := app.SaveUiPrefs(want); err != nil {
		t.Fatalf("保存偏好失败: %v", err)
	}
	loaded := app.LoadUiPrefs()
	if loaded != want {
		t.Fatalf("读取已保存偏好失败: got=%+v want=%+v", loaded, want)
	}

	// 界面字号上限 18px、代码字号上限 16px 应可保存并读回。
	largest := want
	largest.FontSize = 18
	largest.CodeFontSize = 16
	if err := app.SaveUiPrefs(largest); err != nil {
		t.Fatalf("保存大字号偏好失败: %v", err)
	}
	if got := app.LoadUiPrefs(); got.FontSize != 18 || got.CodeFontSize != 16 {
		t.Fatalf("大字号偏好未生效: got=%+v", got)
	}
}

func TestReadProjectTextPreview(t *testing.T) {
	root := t.TempDir()
	app := NewApp("", "core", root)
	if err := os.WriteFile(filepath.Join(root, "notes.md"), []byte("# 标题\n正文"), 0600); err != nil {
		t.Fatal(err)
	}
	text, err := app.ReadProjectText(root, "notes.md")
	if err != nil || text != "# 标题\n正文" {
		t.Fatalf("读取文本产物失败: %q %v", text, err)
	}
	if err := os.WriteFile(filepath.Join(root, "binary.bin"), []byte{0, 1, 2}, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := app.ReadProjectText(root, "binary.bin"); err == nil {
		t.Fatal("二进制文件应拒绝文本预览")
	}
	if _, err := app.ReadProjectText(root, "../outside.txt"); err == nil {
		t.Fatal("越界路径应拒绝读取")
	}
}

func TestCheckEmbeddedAssets(t *testing.T) {
	assets := fstest.MapFS{
		"frontend/dist/index.html":      {Data: []byte(`<script src="/assets/main.js"></script><link href="/assets/main.css">`)},
		"frontend/dist/assets/main.js":  {Data: []byte("document.title = '行舟'")},
		"frontend/dist/assets/main.css": {Data: []byte("body { margin: 0 }")},
	}
	if err := checkEmbeddedAssets(assets); err != nil {
		t.Fatal(err)
	}
	delete(assets, "frontend/dist/assets/main.js")
	assets["frontend/dist/assets/other.js"] = &fstest.MapFile{Data: []byte("unexpected()")}
	if err := checkEmbeddedAssets(assets); err == nil {
		t.Fatal("前端入口引用的脚本缺失时应拒绝该应用包")
	}
}

func TestVerifyPackagedAppRejectsNonemptyProfile(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "engine.sqlite")
	if err := os.WriteFile(marker, []byte("已有资料"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := verifyPackagedApp(NewApp("", "core", dir), fstest.MapFS{}); err == nil {
		t.Fatal("安装包验证必须拒绝已有档案")
	}
	data, err := os.ReadFile(marker)
	if err != nil || string(data) != "已有资料" {
		t.Fatalf("已有资料被改动: %q %v", data, err)
	}
}

func TestEngineCallAllowlist(t *testing.T) {
	// 白名单覆盖核心与新增方法，并拒绝未知方法（不依赖未启动的引擎）。
	app := NewApp("", "core", "")
	for _, method := range []string{
		"chat.send", "bots.chat.rename", "bots.files.read", "workflows.plan",
		"routines.run", "ssh.servers.test", "model.settings.set", "provider.models", "hello",
	} {
		if !isAllowedEngineMethod(method) {
			t.Errorf("方法 %q 应在白名单内", method)
		}
	}
	for _, method := range []string{"", "rm.everything", "exit", "task.execShell", "engine.stop"} {
		if isAllowedEngineMethod(method) {
			t.Errorf("方法 %q 不应在白名单内", method)
		}
		resp := app.EngineCall(method, "{}")
		if resp.Error == nil || resp.Error.Code != "unknown_method" {
			t.Errorf("未知方法 %q 应返回 unknown_method，实际 %+v", method, resp.Error)
		}
	}
}

func TestEngineCallTimeouts(t *testing.T) {
	if got := engineCallTimeout("workflows.plan"); got < 2*time.Minute {
		t.Errorf("workflows.plan 超时应至少 2 分钟，实际 %v", got)
	}
	if got := engineCallTimeout("provider.models"); got <= 20*time.Second {
		t.Errorf("provider.models 应放宽超时，实际 %v", got)
	}
	if got := engineCallTimeout("chat.list"); got != 20*time.Second {
		t.Errorf("普通请求应保持 20 秒上限，实际 %v", got)
	}
}

func TestSecurityHeaders(t *testing.T) {
	handler := securityHeaders(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("ok"))
	}))
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	csp := rec.Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "default-src 'self'") || !strings.Contains(csp, "object-src 'none'") {
		t.Errorf("CSP 头缺失关键策略: %q", csp)
	}
	if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("缺少 nosniff 头")
	}
}
