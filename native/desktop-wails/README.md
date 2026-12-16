# 行舟轻量化桌面端（Go + Wails + React/CSS）

使用 **Wails（macOS 系统原生 WKWebView）+ React/TypeScript/CSS** 构建桌面界面，底层直接复用 [native/engine-go](../engine-go/README.md) 独立 Go 引擎，支持 SQLite、本地 API Key 文件、OpenAI 流式模型、Bing/Brave 搜索、项目文件与命令执行、撤销。

## 目录分层

```text
native/desktop-wails/
├── main.go                    # Wails 窗口配置、macOS 融合标题栏与前端静态资源嵌入
├── app.go                     # 暴露给前端的薄壳绑定（协议转发、目录选择、本地打开、Finder 定位、外观偏好）
├── internal/bridge/           # 常驻 xingzhou-engine 子进程管理、JSON Lines 路由与事件转发
├── bundle_check.go            # 使用包内应用外壳无窗口验证资源和资料重启恢复
├── scripts/package_macos.sh   # 构建、签名校验、空档案冒烟和安装包发布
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

以下命令打包原生 macOS `行舟.app` 并验证空档案启动。

```sh
sh native/desktop-wails/scripts/package_macos.sh
open native/desktop-wails/dist/行舟.app
```

脚本先构建至同盘临时目录，签名内嵌引擎后签名外层应用，再用 `codesign --verify --deep --strict` 校验。打包后的桌面可执行文件以 `--verify-bundle` 启动，检查内嵌 JS/CSS、真实引擎握手、本地 API Key 保存与权限，以及临时档案重启恢复。全部通过后才替换上一次的安装包。冒烟使用临时档案和测试密钥，走无窗口路径。[Apple macOS 签名说明](https://developer.apple.com/library/archive/technotes/tn2206/_index.html)

### 对外分发签名

默认使用本地临时签名。已有 Developer ID Application 证书时，可用其名称或证书指纹构建。脚本会启用 Hardened Runtime 和安全时间戳。构建过程只在本机完成签名及验证。[Apple 公证前置条件](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)

```sh
XINGZHOU_MACOS_SIGN_IDENTITY='Developer ID Application: 你的组织 (TEAMID)' \
  sh native/desktop-wails/scripts/package_macos.sh
```

如需对外发包，确认使用正确证书后，再通过已配置的 notarytool 钥匙串配置上传。Apple 返回 `Accepted` 后附加并校验票据，随后验收 Gatekeeper 和签名版首次启动。[Apple 命令行公证流程](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)

```sh
app='native/desktop-wails/dist/行舟.app'
ditto -c -k --keepParent "$app" native/desktop-wails/dist/行舟-notarization.zip
xcrun notarytool submit native/desktop-wails/dist/行舟-notarization.zip --keychain-profile '你的公证配置' --wait
# 收到 Accepted 后执行以下命令。
xcrun stapler staple "$app"
xcrun stapler validate "$app"
spctl --assess --type execute --verbose "$app"
```

## 智能体工作流

`desktop.go` 处理任务通知和每日任务唤醒，`desktop_darwin.m` 负责全局快捷键和原生窗口。`frontend/src/hooks/` 分担任务增量、项目、文件、会话和设置。`frontend/src/components/` 下按功能维护联想、提问、Git、存储与快问。操作入口和无窗口测试见[桌面验收记录](../../docs/native-desktop.md#智能体工作流)。
