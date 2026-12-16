# 行舟（Xingzhou Agent）

行舟是一款面向 macOS 的轻量化本地 AI 编码与效率桌面应用（打包体积约 **24 MB**），采用 **Go + Wails（系统原生 WKWebView）+ React / TypeScript** 架构，底层由独立 Go 引擎驱动，支持多提供商 OpenAI 兼容模型、联网搜索、项目代码读写与一键撤销、本地命令执行、安全审批 / 完全访问模式、划词引用与侧边提问。

## 目录结构

```text
xingzhou-agent/
├── native/
│   ├── engine-go/          # 独立 Go 核心引擎（SQLite、模型流式对话、联网搜索、文件撤销、命令执行、审批流）
│   ├── desktop-wails/      # Go + Wails 原生 macOS 桌面外壳与 React/TypeScript 前端
│   ├── contracts/          # 本机 JSON Lines 协议 v1 规范与样例
│   └── verification/       # 子进程协议回归与真实引擎端到端验证脚本
├── docs/
│   └── native-desktop.md   # 现行桌面架构、目录入口与验收状态
└── AGENTS.md               # 仓库协作与验证约定
```

## 核心特性

- **多提供商与自定义模型**：支持 OpenAI、DeepSeek、Ollama 及任意 OpenAI 兼容中转接口；可视化拉取并搜索远端模型列表，独立弹窗配置视觉能力、思考模式与支持的推理强度（含「极致」`xhigh`）、上下文与最大输出上限。
- **权限与安全审批**：底部一键切换 **「安全审批」** 与 **「允许完全访问」**。安全审批模式下项目内只读与联网搜索自动放行，写入文件、执行本地命令及访问项目外路径会暂停并弹出审批卡片（支持拒绝 / 允许本次 / 本会话允许同类）。
- **无人工轮次上限与省 Token 上下文**：工具调用不设固定轮次限制，自动精简早期大体积工具输出，提供实时与实报结合的上下文用量圆环。
- **流畅对话体验**：支持剪贴板粘贴/选择图片、左侧轮次快速导航、折叠工具步骤与耗时、**划词引用**与**右侧独立「侧边提问」流式抽屉**、会话置顶/归档/未读/分支/Markdown 导出、待发补充指令排队、代码审查抽屉与项目内文件改动一键撤销。

## 本地开发与打包

需要 macOS 13+、Go 1.25+、Node.js 20+。

```sh
# 1. 安装前端依赖（仅在 Wails 前端子目录内）
npm --prefix native/desktop-wails/frontend ci

# 2. 构建前端
npm --prefix native/desktop-wails/frontend run build

# 3. 运行 Go 引擎与桌面外壳测试
CGO_ENABLED=1 go -C native/engine-go vet ./...
CGO_ENABLED=1 go -C native/engine-go test -race ./...
CGO_ENABLED=1 go -C native/desktop-wails test -race ./...

# 4. 打包独立 macOS .app（含内置 Go 引擎、严格签名与空档案冒烟校验）
sh native/desktop-wails/scripts/package_macos.sh

# 5. 打开构建好的应用
open native/desktop-wails/dist/行舟.app
```

更多架构细节、协议定义与对外签名公证说明，见 [docs/native-desktop.md](docs/native-desktop.md) 与 [native/desktop-wails/README.md](native/desktop-wails/README.md)。
