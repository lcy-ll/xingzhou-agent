package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/wailsapp/wails/v2/pkg/assetserver"
	assetserveropts "github.com/wailsapp/wails/v2/pkg/options/assetserver"
)

// TestMahjongAssetsServed 验证麻将内嵌页及其静态资源能经 Wails 资源处理器从嵌入的 frontend/dist 子路径提供，
// 未复制的测试与说明文件不会暴露。
func TestMahjongAssetsServed(t *testing.T) {
	handler, err := assetserver.NewAssetHandler(assetserveropts.Options{Assets: assets}, nil)
	if err != nil {
		t.Fatalf("创建 Wails 资源处理器失败: %v", err)
	}
	cases := []struct {
		path    string
		snippet string
	}{
		{"/mahjong/index.html", "行舟麻将"},
		{"/mahjong/css/style.css", ".medallion"},
		{"/mahjong/js/rules.js", "evaluateWin"},
		{"/mahjong/js/ai.js", "shouldPeng"},
		{"/mahjong/js/engine.js", "MahjongEngine"},
		{"/mahjong/js/ui.js", "startRoundFromStore"},
	}
	for _, tc := range cases {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, tc.path, nil))
		if rec.Code != http.StatusOK {
			t.Errorf("GET %s 状态码 = %d，期望 200", tc.path, rec.Code)
			continue
		}
		if !strings.Contains(rec.Body.String(), tc.snippet) {
			t.Errorf("GET %s 响应缺少内容 %q", tc.path, tc.snippet)
		}
		ct := rec.Header().Get("Content-Type")
		if strings.HasSuffix(tc.path, ".js") && !strings.Contains(ct, "javascript") {
			t.Errorf("GET %s Content-Type = %q，期望包含 javascript", tc.path, ct)
		}
		if strings.HasSuffix(tc.path, ".css") && !strings.Contains(ct, "text/css") {
			t.Errorf("GET %s Content-Type = %q，期望包含 text/css", tc.path, ct)
		}
	}
	for _, hidden := range []string{"/mahjong/tests/rules.test.js", "/mahjong/package.json", "/mahjong/README.md"} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, hidden, nil))
		if rec.Code != http.StatusNotFound {
			t.Errorf("GET %s 状态码 = %d，期望 404（构建时不应复制测试与说明文件）", hidden, rec.Code)
		}
	}
}
