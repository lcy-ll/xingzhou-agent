# 行舟轻量化桌面端（Go + Wails + React/CSS）

使用 **Wails（macOS 系统原生 WKWebView）+ React/TypeScript/CSS** 构建现代极简桌面界面，底层直接复用 [native/engine-go](../engine-go/README.md) 独立 Go 引擎（SQLite、macOS 系统钥匙串、OpenAI 流式模型、Bing/Brave 搜索、项目文件与命令执行、撤销），不打包 Chromium，`.app` 体积约 **20–25 MB**。

## 目录分层

```text
native/desktop-wails/
├── main.go                    # Wails 窗口配置、macOS 融合标题栏与前端静态资源嵌入
├── app.go                     # 暴露给前端的薄壳绑定（协议转发、目录选择、本地打开、Finder 定位、外观偏好）
├── internal/bridge/           # 常驻 xingzhou-engine 子进程管理、JSON Lines 路由与事件转发
├── scripts/package_macos.sh   # 一键编译前端 + CGO 钥匙串引擎 + 原生 行舟.app + 冒烟校验
└── frontend/                  # 独立于根 workspace 的 Vite + React + TS + CSS 界面
    └── src/
        ├── bridge.ts          # Wails 运行时封装
        ├── hooks/useEngine.ts # 集中状态、35ms 流式合批、事件去重与持久化恢复
        ├── styles/app.css     # 原生 macOS 极简深色主题与 Markdown 语法高亮样式
        └── components/        # Sidebar、Header、TurnNav、MarkdownView、MessageList、Composer、ReviewDrawer、ContextUsagePopover、SettingsModal
```

## 本地验证与构建

安装独立前端依赖（只在 `native/desktop-wails/frontend` 内执行，不影响仓库根 `node_modules`）：

```sh
npm --prefix native/desktop-wails/frontend install --no-audit --no-fund
```

运行前端类型检查构建与 Go 竞态测试：

```sh
npm --prefix native/desktop-wails/frontend run build
XINGZHOU_ENGINE_BIN="$PWD/native/engine-go/dist/xingzhou-engine" CGO_ENABLED=1 go -C native/desktop-wails test -race ./...
```

一键打包原生 macOS `行舟.app`（含 CGO 钥匙串与干净档案冒烟校验）：

```sh
sh native/desktop-wails/scripts/package_macos.sh
open native/desktop-wails/dist/行舟.app
```
