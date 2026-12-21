# 行舟（Xingzhou Agent）

当前版本：**v0.4.0-beta.1（公开测试版）**。测试版功能与数据格式仍可能调整，重要项目请保留 Git 备份。

行舟是一款面向 macOS 的轻量化本地 AI 编码与多 Bot 协作桌面应用（最新 `.app` 打包体积约 **55 MB**），采用 **Go 独立引擎 + Wails（系统原生 WKWebView）+ React / TypeScript** 架构。

所有会话、模型密钥与本地工作区均保存在当前用户的本机资料目录中，**仓库内不包含任何个人数据、密钥或本地数据库**，克隆即可安全二次开发。

---

## 核心特性

- **多提供商与自定义模型**：支持 OpenAI、DeepSeek、Ollama 及任意 OpenAI 兼容接口（含 Chat Completions 与 Responses API）；可视化拉取并搜索远端模型列表，独立配置视觉能力、思考推理等级（含 `xhigh` 极致档）、上下文窗口与最大输出上限。
- **多 Bot 协作与本地 CLI 引擎**：
  - **工程协作流水线**：支持为项目创建多个专职 Bot（可混搭不同 API 模型或本地 `Codex` / `Pi` / `ACP` CLI），按「指挥官下发任务 → 协作人员并行调查与开发 → 指挥官独立审查 → 自动返工闭环（可自定义 0–10 轮 + 人工决策门）」自动协作，支持单步重试、人工打回返工、**暂停/继续与进行中追加补充要求**、各步骤与整体 token 用量统计，以及 **Git Worktree 隔离开发及一键合并**。同一项目可同时运行多条协作：每条占用互不重叠的 Bot，各自使用独立 Worktree 与分支，主屏逐条展示并分别暂停、停止、合并或丢弃；已有工程协作执行时新协作会自动强制使用独立 Worktree 隔离。
  - **独立评议模式**：多个 Bot 背靠背并行只读分析同一议题，在主屏幕实时横幅与并排对比卡片中直观对比方案；成员声明结构化立场，自动识别全员共识或汇总各成员最后立场，跨 Bot 报告按引用块隔离。
  - **动态委派**：普通项目聊天中可通过 `delegate_bot` 工具将子任务委派给同项目下的其他 Bot，完整留痕于各自会话并回传 token 用量；仅当用户明确要求其他 Bot 协作/审查时使用，用户说「你自己检查」或「不要委派」时不暴露该工具，由当前 Bot 直接完成。每次委派都会弹审批卡，明确显示目标 Bot、所用模型与只读/编辑模式，须用户允许本次才执行（不受「允许完全访问」跳过，也不可缓存或按任务放行）。
- **工程编码工具链**：支持 `edit_file`（多处原子修改）、`apply_patch`（跨文件补丁）、`grep_search`（优先 `rg`）、`find_files`、`code_intelligence`（`gopls` / TypeScript）、`explore_codebase` 只读探索子 Agent、`run_command`、Git 面板、MCP 工具与项目内文件改动一键撤销。
- **权限与安全审批**：主聊天底部一键切换 **「安全审批」** 与 **「允许完全访问」**；安全审批下写入文件、执行命令、访问项目外路径与外部 MCP 调用会暂停并弹出审批卡片，写入/编辑/补丁类审批会在卡片内直接展示**审批前联动语法高亮差异预览**（尚未写入磁盘，含增删行统计）；顶栏实时显示「计划模式」徽标。电脑与浏览器操控（`desktop_*` / `browser_control` / `computer_use`）始终逐次审批，不受完全访问跳过，也不可记住同类授权；首次确认时可选择「本任务内允许」，后续电脑操控在本任务内自动放行（任务结束失效，不跨任务继承）；默认只开放只读巡检与截屏，键鼠写操作、浏览器操控及 `eval` 需在「设置 → 智能体 → 电脑操控」中分别开启；默认高敏应用保护名单始终生效，自定义黑名单通过应用选择器追加、只追加不替换。Bot 用户对话发送首条消息后会自动生成精简的会话标题；Bot 用户对话发送首条消息后会自动生成精简的会话标题；Bot 对话右下角可切换模型（按对话记录，下一条消息起生效，历史消息会带给新模型）；Bot 对话权限提供四档：只读、工作区访问（可读写授权目录内文件，执行命令需确认）、自动审查（安全操作自动放行，风险操作升级审批）、完全访问（授权范围内含删除等危险操作也直接执行，敏感文件、SSH 与电脑操控仍需审批）；越权写入、敏感文件读取、危险命令与 SSH 操作始终弹出审批条，并把待审批对话聚合到侧栏「需要你审批」入口、发送系统通知与更新 Dock 角标。
- **电脑操控（Computer Use）**：支持 `computer_use` 多步电脑操控子 Agent（自动巡检、截图、点击/输入、逐步验证并回传摘要，避免主上下文堆积截图）；操作期间右下角显示实时画面浮窗与「停止操控」按钮（支持 ⌘⇧Esc 全局急停），并在缺少辅助功能/屏幕录制权限时提示一键前往系统设置；设置页提供应用选择器配置禁止操作的应用。
- **统一右侧工作台与原生体验**：右侧改为可拖拽的统一工作台（顶部圆角胶囊标签栏），聚合「改动 / 文件 / 产物 / Git / 终端 / 提问 / 洞察 / 画面」八类标签：改动验收与行内批注、项目懒加载文件树、会话产物聚合（网页/Markdown/Office/图片/画布，覆盖编辑工具与命令行脚本生成的文件，按路径保留最新版本，支持内嵌预览与导出）、Git 分支/暂存/提交/工作树（非 Git 项目展示引导并可一键初始化仓库）、内嵌 PTY 交互终端、侧边提问流式抽屉、上下文洞察与按任务/轮次用量及费用估算、电脑操控实时画面；支持任务完成/等待审批/模型提问时的 macOS 系统通知与 Dock 角标，以及带名称、重复星期、项目、立即运行与上次/下次时间提示的 **Routines 定时任务**。
- **全新视觉系统与移动端方案**：桌面端采用暖黑 / 纸白双主题、悬浮圆角面板与橙色品牌强调的全局视觉重构（顶部胶囊标签工作台、居中阅读栏、悬浮输入卡、统一弹窗与表单控件，兼容既有浅色/深色主题）；移动端远程指挥台（无账号扫码配对与中继推送、双层状态、任务为中心信息架构、页面与协议规划）见 [docs/mobile-plan.md](docs/mobile-plan.md)，参考产品拆解见 [docs/mobile-benchmark.md](docs/mobile-benchmark.md)。

---

## 目录结构

```text
xingzhou-agent/
├── native/
│   ├── engine-go/                 # 独立 Go 核心引擎（JSON Lines 协议、SQLite、模型流、工具链、多 Bot 调度）
│   │   ├── cmd/engine/            # 引擎主入口
│   │   └── internal/              # ipc / task / live / model / agentcli / workspace / settings / storage / mcp / insights
│   ├── desktop-wails/             # Wails 原生 macOS 桌面外壳与 React/TypeScript 前端
│   │   ├── main.go / app.go       # Wails 窗口、macOS 原生菜单/快捷键/对话框与桥接绑定
│   │   ├── internal/bridge/       # 常驻 xingzhou-engine 子进程管理与事件转发
│   │   ├── internal/terminal/     # 内置 PTY 终端与 zsh 自动建议
│   │   ├── scripts/package_macos.sh # 一键构建、签名与空档案冒烟打包脚本
│   │   └── frontend/              # 独立 Vite + React + TypeScript 前端（含交互测试）
│   ├── contracts/                 # 本机 JSON Lines 通信协议 v1 规范与样例
│   └── verification/              # 协议回归与真实引擎端到端验证脚本（Python 3 标准库）
├── docs/                          # 架构设计、路线图与桌面验收说明
└── AGENTS.md                      # 仓库协作与验证约定
```

---

## 环境要求

- **操作系统**：macOS 13+（Apple Silicon 或 Intel）
- **Xcode Command Line Tools**：`xcode-select --install`（编译 Wails CGO 与 `codesign` 所需）
- **Go**：1.25+
- **Node.js**：20+（含 `npm`）
- **Python 3**（可选，仅运行 `native/verification/` 端到端回归脚本时需要）

---

## 快速上手：如何运行

### 1. 克隆仓库并安装前端依赖

> 前端依赖仅维护在 `native/desktop-wails/frontend/` 目录内，根目录无需 `npm install`。

```sh
git clone https://github.com/lcy-ll/xingzhou-agent.git
cd xingzhou-agent

npm --prefix native/desktop-wails/frontend ci
```

### 2. 直接打包并运行（最推荐，一键可用）

```sh
# 自动完成：前端构建 -> 编译 Go 引擎 -> 编译 Wails 外壳 -> 签名验证 -> 空档案冒烟测试
sh native/desktop-wails/scripts/package_macos.sh

# 启动应用
open native/desktop-wails/dist/行舟.app
```

首次打开应用后，点击左下角 **「设置 → 模型提供商」** 添加你的 API 地址与 API Key 即可开始使用（支持一键拉取远端模型列表）。

### 3. 本地开发模式运行（源码调试）

如果你正在修改 Go 引擎或前端页面，可以分步编译并直接运行：

```sh
# 1）构建前端静态资源（Wails 启动时会嵌入 frontend/dist）
npm --prefix native/desktop-wails/frontend run build

# 2）编译独立 Go 引擎
mkdir -p native/engine-go/dist
CGO_ENABLED=0 go -C native/engine-go build -trimpath -o dist/xingzhou-engine ./cmd/engine

# 3）以开发模式启动 Wails 桌面端（指向刚编出的本地引擎）
XINGZHOU_ENGINE_BIN="$PWD/native/engine-go/dist/xingzhou-engine" \
  CGO_ENABLED=1 go -C native/desktop-wails run -tags desktop,production .
```

如需单独调试前端热更新（Vite dev server）或单独调试 Go 引擎：

```sh
# 单独启动前端开发服务（仅预览 UI）
npm --prefix native/desktop-wails/frontend run dev

# 单独启动 Go 引擎（mock 模拟模式，stdin/stdout 走 JSON Lines 协议）
./native/engine-go/dist/xingzhou-engine --mode mock

# 单独启动 Go 引擎（core 真实模式，使用隔离临时资料目录，不影响本机日常数据）
./native/engine-go/dist/xingzhou-engine --mode core --data-dir /tmp/xingzhou-dev-profile
```

---

## 如何打包（macOS `.app`）

### 本地开发签名打包

仓库提供一键打包脚本 [native/desktop-wails/scripts/package_macos.sh](native/desktop-wails/scripts/package_macos.sh)：

```sh
sh native/desktop-wails/scripts/package_macos.sh
```

也可以传入自定义输出目录：

```sh
sh native/desktop-wails/scripts/package_macos.sh /path/to/output-dir
```

脚本会自动完成以下 5 个步骤，任何一步失败都会中止并保留旧包：
1. 构建 `native/desktop-wails/frontend`（`tsc --noEmit && vite build`）
2. 编译无 CGO 的独立引擎 `Contents/MacOS/xingzhou-engine`
3. 编译 Wails 原生 macOS 应用 `Contents/MacOS/行舟`（内嵌前端资源与图标）
4. 先签内嵌引擎、再签外层 `.app`，并执行 `codesign --verify --deep --strict` 严格签名校验
5. 在临时空目录以 `--verify-bundle` 无窗口模式启动成品，验证前端资源、真实引擎握手、本地密钥保存与重启恢复

最终产物位于：`native/desktop-wails/dist/行舟.app`。

### 对外分发签名与公证（可选）

若已配置 Apple Developer ID Application 证书，可指定签名身份启用 Hardened Runtime 与安全时间戳：

```sh
XINGZHOU_MACOS_SIGN_IDENTITY='Developer ID Application: 你的组织 (TEAMID)' \
  sh native/desktop-wails/scripts/package_macos.sh
```

完整公证（`notarytool` / `stapler` / `spctl`）步骤见 [native/desktop-wails/README.md](native/desktop-wails/README.md)。

---

## 测试与验证

提交改动前建议运行以下完整验证：

```sh
# 1. 前端类型检查与生产构建
npm --prefix native/desktop-wails/frontend run build

# 2. Go 引擎静态检查与竞态测试
CGO_ENABLED=1 go -C native/engine-go vet ./...
CGO_ENABLED=1 go -C native/engine-go test -race ./...

# 3. Wails 桌面外壳竞态测试
CGO_ENABLED=1 go -C native/desktop-wails test -race ./...

# 4. 前端无窗口交互回归测试（jsdom）
npx --yes -p jsdom node native/desktop-wails/frontend/tests/interaction.cjs

# 5. 协议回归与真实引擎端到端验证
native/verification/check-protocol.sh
native/verification/check-live-runtime.sh

# 6. macOS 打包与空档案冒烟验证
sh native/desktop-wails/scripts/package_macos.sh
```

---

## 数据存储与隐私安全说明

- **运行期数据不进仓库**：聊天记录、SQLite 数据库、上传图片、撤销日志及本地配置文件（`models.json`，权限 `0600`）均默认保存在当前用户的系统资料目录 `~/Library/Application Support/行舟 Native`（可通过 `--data-dir` 或 `XINGZHOU_DATA_DIR` 覆盖为独立调试目录）。
- **干净的协作环境**：`.gitignore` 已忽略 `node_modules/`、`dist/`、`*.db`、`*.sqlite*`、`.env*`、`models.json`、`credentials.json` 及本地工具缓存目录，确保推送与协作时不会携带本机个人数据或密钥。

更多架构细节与协议文档请参阅：
- [docs/native-desktop.md](docs/native-desktop.md)（现行桌面架构与验收说明）
- [docs/mobile-plan.md](docs/mobile-plan.md)（移动端远程指挥台方案：架构、页面、协议与里程碑）
- [docs/mobile-benchmark.md](docs/mobile-benchmark.md)（移动端对标拆解：T3 Code 与 WorkBuddy App 的交互与架构）
- [native/engine-go/README.md](native/engine-go/README.md)（Go 引擎环境变量与模块说明）
- [native/desktop-wails/README.md](native/desktop-wails/README.md)（Wails 桌面外壳与公证说明）
- [native/contracts/README.md](native/contracts/README.md)（JSON Lines 协议 v1 规范）
