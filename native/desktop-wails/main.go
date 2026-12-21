// 桌面端主入口：解析启动参数、嵌入前端静态资源，并拉起 Wails 窗口或无窗口打包校验。
package main

import (
	"context"
	"embed"
	"flag"
	"log"
	"net/http"
	"os"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/menu"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/mac"
)

//go:embed all:frontend/dist
var assets embed.FS

//go:embed assets/icon.png
var appIcon []byte

// main 解析命令行参数，按需执行安装包冒烟校验，否则启动 Wails 桌面主窗口。
func main() {
	engineBin := flag.String("engine-bin", "", "Go 引擎二进制路径")
	mode := flag.String("mode", envOr("XINGZHOU_ENGINE_MODE", "core"), "引擎模式：core 或 mock")
	dataDir := flag.String("data-dir", os.Getenv("XINGZHOU_DATA_DIR"), "独立 SQLite 资料目录")
	verifyBundle := flag.Bool("verify-bundle", false, "无窗口验证安装包，必须指定空资料目录")
	flag.Parse()

	app := NewApp(*engineBin, *mode, *dataDir)
	if *verifyBundle {
		if err := verifyPackagedApp(app, assets); err != nil {
			log.Fatal(err)
		}
		return
	}

	// macOS WKWebView 挂载标准 App / Edit / Window 菜单，支持 ⌘C/⌘V 剪贴板及原生窗口缩放快捷键。
	appMenu := menu.NewMenu()
	appMenu.Append(menu.AppMenu())
	appMenu.Append(menu.EditMenu())
	appMenu.Append(menu.WindowMenu())

	err := wails.Run(&options.App{
		Title:            "行舟",
		Width:            1220,
		Height:           780,
		MinWidth:         420,
		MinHeight:        360,
		Menu:             appMenu,
		BackgroundColour: &options.RGBA{R: 17, G: 17, B: 17, A: 255},
		AssetServer: &assetserver.Options{
			Assets:     assets,
			Middleware: securityHeaders,
		},
		OnDomReady:    func(ctx context.Context) { desktopReady(ctx, app.emergencyStop) },
		OnStartup:     app.startup,
		OnBeforeClose: app.beforeClose,
		OnShutdown:    app.shutdown,
		Bind: []interface{}{
			app,
		},
		Mac: &mac.Options{
			TitleBar: &mac.TitleBar{
				TitlebarAppearsTransparent: true,
				HideTitle:                  true,
				HideTitleBar:               false,
				FullSizeContent:            true,
				UseToolbar:                 false,
			},
			Appearance:           mac.DefaultAppearance,
			WebviewIsTransparent: false,
			WindowIsTranslucent:  false,
			About: &mac.AboutInfo{
				Title:   "行舟",
				Message: "原生轻量化桌面 AI 助手（Go + Wails）",
				Icon:    appIcon,
			},
		},
	})
	if err != nil {
		log.Fatal(err)
	}
}

// securityHeaders 为内嵌前端响应补充 CSP 与安全头：脚本仅允许同源（Wails 运行时由 WKWebView 用户脚本注入，
// 不受页面 CSP 限制），样式允许内联以兼容 React 内联样式；网络请求仅允许同源，Markdown 外链图片仍可加载。
func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy",
			"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "+
				"img-src 'self' data: blob: https: http:; font-src 'self' data:; media-src 'self' blob:; "+
				"connect-src 'self'; object-src 'none'; base-uri 'self'; frame-src 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

// envOr 读取指定环境变量，为空时返回默认值。
func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
