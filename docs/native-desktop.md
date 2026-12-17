# 行舟现行桌面架构和验收状态

当前桌面端是 **Go + Wails + React/TypeScript**，macOS 由 Wails 使用系统 WKWebView 展示前端。独立 Go 引擎负责模型、搜索、SQLite、本地 API Key 文件、任务执行和撤销。PySide6 已在 `0ba5c06` 移除，旧方案保留为历史记录。新版继续使用独立档案，从空档案启用，用户原有项目可重新选择路径。[Wails 桌面端说明](../native/desktop-wails/README.md)

## 架构与入口

```text
React / TypeScript 组件
  native/desktop-wails/frontend/src/components/
    ↓ props、回调与会话状态
useEngine.ts / frontend/src/bridge.ts
    ↓ Wails 绑定与事件
native/desktop-wails/app.go / internal/bridge/
    ↓ 本机 JSON Lines
native/engine-go/cmd/engine/
  模型、联网搜索、任务、项目文件、命令、SQLite 和 models.json
```

修改界面状态先查 `frontend/src/hooks/useEngine.ts`，修改界面组件查 `frontend/src/components/`，系统能力查 `app.go`，进程生命周期和消息路由查 `internal/bridge/`。请求方法、事件和错误码以[协议 v1](../native/contracts/README.md)为准。组件封装、中文注释和交接规则见[新版开发约定](../native/AGENTS.md)。

## 已实现

| 范围 | 代码与进度 |
| --- | --- |
| 当前桌面与本机打包 | Wails、React 界面、Go 进程桥和本机 `.app` 构建脚本由 `d53af3f` 建立，`d1334cc` 继续扩展界面。打包从包内桌面可执行文件检查内嵌前端资源、引擎握手、本地密钥文件权限，以及聊天、项目、外观和密钥的重启恢复。签名或冒烟失败时保留上次安装包。 |
| 提供商、用量、命令 | Go 提供服务商设置、上下文统计与命令执行。Wails 已接设置弹窗、上下文浮层和命令结果，可从每轮回复的用时入口展开工具步骤。档案目录的 `models.json` 保存提供商、模型参数和 API Key，旧档案中已保存在本地文件的密钥会自动合并。 |
| 聊天、项目和持久化 | 已有项目选择、无项目聊天、图片、导航、重启后的历史与撤销、项目管理、会话重命名、置顶、归档、未读、分支、Markdown 导出。 |
| 失败后继续 | 「重试」把原消息、图片和文件引用恢复到输入框。发送继续草稿时，引擎根据历史操作记录跳过已运行的命令和已写入的文件。使用临时项目和本地模型夹具验收失败、重启、再次失败及从最早一轮继续。 |
| 产物与应用内编辑 | 未选项目的聊天默认使用档案下的 `workspaces/YYYY-MM-DD/<chatId>/`，可在「设置 → 常规 → 默认保存位置」另选根目录（仅影响之后新建的聊天，路径为 `<所选文件夹>/YYYY-MM-DD/<chatId>/`）。每轮变更卡片显示文件与增删行数，审查面板显示带行号的差异。通过「打开文件」浏览当前工作区，也可直接编辑审查中的文件。手动保存支持差异预览、并发修改检查和单文件撤销。 |
| 内置终端 | 顶栏终端按钮或 ⌘J（Ctrl+`）打开底部停靠面板，⌘T 新建标签；多标签 PTY 会话（zsh 登录 shell）、可拖拽高度/双击重置；zsh 集成注入 OSC 133/633/7 跟踪命令边界、退出码与工作目录；内置 zsh-autosuggestions（MIT，vendored）与路径补全策略：对 `cd`/`pushd`/`ls`/`cat`/`open` 等路径参数按文件系统做大小写不敏感补全，匹配到真实大小写不同时自动把已输入部分纠正为真实大小写并显示灰色剩余路径（如输入 `cd us` 显示 `cd Us` + 灰色 `ers/`，输入 `cd users` 纠正为 `cd Users` 并提示 `/`），→/End/Ctrl+E 接受、Esc 忽略（行内建议使用高对比灰色 `#9aa4b5`，深色背景下清晰可辨）；`cd ` 后不再猜历史里的 `../`；其余命令保留行内灰色历史建议；Tab 补全大小写不敏感并启用菜单选择（用户已配置 matcher-list/menu 时保留用户设置）；历史面板（单击插入、双击执行）；⌘F 终端内搜索、⌘K 清屏；收起面板后会话保持运行，重启恢复标签与工作目录。命令历史保存在 `<数据目录>/terminal/history.jsonl` 并兼容读取 `~/.zsh_history`。 |
| 上下文洞察 | 顶栏柱状图按钮或输入框圆环「查看上下文洞察详情」打开右侧抽屉：顶部统计条（轮次/步数/技能注入/模型回复与注入/压缩/剪枝事件）、输入输出与工具/命令活动、当前上下文进度条与十类构成（系统提示词/技能注入/注入内容/工具定义/用户/助手/模型思考/工具调用/工具结果/图片）、累计 Token 环形图、耗时统计环形图与分段时间条（模型等待/模型思考/模型回复/工具执行/其他开销）、可切换 Token/耗时与全量/增量的逐轮时间线、上下文浏览器（按分类展开每项条目的标签、预览与估算 token，显示估算合计与实际输入），以及文件活动、命令执行、工具调用统计。每次模型请求的分类估算、分组明细、耗时与压缩/剪枝事件随 `task.result.contextSteps` 持久化（最多 240 轮），分类总量按服务商实报输入 token 归一化；历史旧任务只显示汇总用量。 |

### 智能体工作流

- 真实引擎的语言服务按需启动。Go 使用 `gopls`，TypeScript/TSX 使用 Node 和目标工程里的 `typescript`。`code_intelligence` 支持诊断、引用、定义，`write_file`、`edit_file` 和 `apply_patch` 会返回诊断或工具缺失原因。TypeScript 根配置引用子项目时采用包含目标文件的子配置。文件诊断覆盖涉及的文件，全项目验收沿用项目的构建和测试。
- 编码提示按当前请求调整。普通修复优先读入口、调用方和测试。文件读写工具可附局部约定路径 `scopedRules` 和项目声明的检查命令 `projectChecks`。长任务压缩保留用户选择、未解决的文件诊断和实际执行的命令参数。
- 输入 `@文件名` 后搜索项目文件，方向键选择，回车或 Tab 插入。`/review`、`/fix`、`/test` 和 `/plan` 展开成可编辑要求。运行中「插话」影响下一次模型请求，图片走普通排队。提问卡支持单选、多选和跳过，选择随会话保存。
- 「设置 → 智能体与工具」配置辅助模型、备用模型和本地 MCP 服务，均默认关闭。启用前确认信任对应服务。辅助模型可收到标题素材、历史摘要和代码探索内容。主模型在 429 或 5xx 重试后仍不可用时，备用模型收到本轮上下文和已有工具结果。包含图片时须支持视觉。缓存命中统计只计算提供商报告的样本。
- 审查中可撤销当前文件，点差异行添加评论到输入框。历史回复下可从该轮分叉。可选回滚仅覆盖行舟文件日志，命令副作用与外部工具改动不在范围内。无项目分叉使用新的工作区，复制消息和图片，不复制工作目录。
- 绑定项目后顶栏 Git 面板可暂存、取消暂存、生成说明、提交和切分支。生成说明会把暂存差异发给辅助或主模型。新建工作树以 HEAD 为起点，在档案 `worktrees/` 下创建独立项目和聊天。要合入时在原项目选新分支，使用快进合并。
- macOS 运行中按 ⌘⌥K 打开快问，支持粘贴截图。后台任务失败、等待回答或审批、完成耗时至少 30 秒时发系统通知。每日任务采用本地时间，仅在行舟运行时触发，错过不补跑。启动自动清理默认关闭，脱敏诊断仅导出平台版本和存储统计。
- 接口与示例见 [协议扩展](../native/contracts/README.md#智能体与桌面工作流扩展)。

### 项目 Bot 与本地 CLI

从项目行打开「Bot 指挥台」。也可以点侧栏左上角「新建 Bot」，填写名称与模型后创建并打开会话：所属项目可选，选中项目时新 Bot 自动加入该项目，选择「不绑定项目（纯聊天）」则作为通用聊天 Bot，显示在「最近会话」并标记 Bot，不参与项目协作与动态委派。可以添加多个命名 Bot，每个 Bot 固定使用自己的模型，拥有独立对话。可单独给 Bot 下达目标，也可指定一名指挥官和最多三位协作人员：指挥官负责下发任务与审查验收，协作人员先并行只读调查，第一位协作人员负责开发与返工修复，完成后交指挥官独立审查。用户可随时查看会话、处理审批或停止整项协作。删除 Bot 时，引用它的协作会自动归档到指挥台底部的「历史记录」，主屏实时协作条与当前协作列表不再残留旧记录；「历史记录」里可以查看已删除的 Bot/会话和归档协作的步骤摘要。侧栏「群聊」可新建多 Bot 群聊：所属项目可选，选择「不绑定项目（纯聊天）」时成员可为任意在用 Bot，作为不触碰项目文件的讨论空间；成员 Bot 共用一个聊天室并共享上下文，输入 `@成员名` 或 `@everyone` 可指定回复对象，也可通过输入框下方「回复」菜单选择所有 bots、指定 Bot 或仅在被提及时；Bot 回复中 @ 其他成员会自动接话，群聊头部「管理成员」可修改名称与成员；输入框支持粘贴图片（每条消息最多 4 张，缩略图可移除，消息内点击放大查看）；鼠标点击任意消息或 Bot 回复旁的「引用」可在输入区带上引用条针对性追问。群成员回复期间仍可连续发送多条消息，每位成员会按消息顺序逐条回复。回复失败、被取消或因重启中断时，该条回复下方会显示「重试」按钮，可直接重新触发这一轮回复。引擎重启后可查看已保存的进度，中断协作需重新发令。

新建 Bot 先选「行舟 API」或「添加本地 CLI」。本地支持 Codex App Server、Pi RPC 和提供模型选择的 ACP CLI（例如启动参数为 `acp` 的 OpenCode）。选择协议、填写可执行文件或命令名，再点「检测并保存」，模型下拉使用 CLI 返回的目录。账号认证由 CLI 自己处理。指挥台使用行舟现有样式，适配器在 [agentcli](../native/engine-go/internal/agentcli/)。

协作中的指挥官（只读审查）与协作人员（只读调查）都要求模型支持只读模式：Codex 支持只读，可担任任一角色，开发时使用 Codex 自己的项目沙箱与审批请求；Pi 和 ACP 不支持只读，仅用于单 Bot 会话。安全审批模式会先确认是否交给 CLI 执行，ACP 的工具审批请求也会转到行舟。外部 CLI 的写入由其自身负责，行舟记录可取得的步骤，为这类 Bot 提供项目文件引用和文字输入。跨轮对话会传递近期聊天文字。CLI 失败后，可基于当前工作区发送新指令继续，行舟的文件撤销和逐操作跳过只覆盖由行舟执行的工具。

### 可复现验证

1. 在仓库根目录运行 `NODE_PATH="$PWD/native/desktop-wails/frontend/node_modules" XZ_LANGUAGE_TEST=1 go -C native/engine-go test ./internal/live -run TestLanguageQuery -count=1`。需要本机可用的 Go、gopls 和 Node。
2. 使用相同环境变量运行 `native/verification/check-live-runtime.sh`，开启第 14 项类型错误修复测试。夹具使用临时目录、真实引擎和回环模拟模型，覆盖跨轮选择、部分撤销、429 接续、分叉回滚和 stdio MCP 审批。未传变量时跳过编译器用例。
3. 运行 `go -C native/engine-go test ./internal/live -run '^$' -bench BenchmarkGrepFallback -benchmem -count=2`。Apple M2 Pro，192 个文件、每个 2048 行、无命中，两次串行 19.7–21.0 ms，并行 8.8–8.9 ms，每次分配约 20.9 MB 和 21.5 MB。
4. 运行 `npm --prefix native/desktop-wails/frontend exec --yes --package=jsdom@26.1.0 -- node native/desktop-wails/frontend/tests/interaction.cjs`。生产模式下用相同桥接夹具加载 100 条消息，8 批流式增量，旧版 `edab9f3` 侧栏和输入区各刷新 8 次，本次均为 0 次。视口外消息以占位行替代，模拟无相交视口时保留最近 16 条。测试也覆盖联想和快问图片粘贴。真实滚动、快捷键冲突、系统通知授权仍需可见窗口验收。

## 待验证和功能差异

- [ ] 用最终 Wails `.app` 从 Finder 首次打开独立空档案，走通配置模型、剪贴板截图、项目切换、联网搜索、查看产物、撤销和重启。打包脚本已验证包内资源及资料持久化，Finder 和可见窗口链路仍待验收。
- [ ] 用准备分发的签名身份验证首次启动和升级后继续使用本地密钥。脚本支持本地临时签名和 Developer ID 签名。[分发签名与公证步骤](../native/desktop-wails/README.md#对外分发签名)
- [ ] 在安装版 WKWebView 验收编辑器的文件切换、系统退出时未保存提示、保存预览和窄窗审查。Go 端预览、版本冲突、保存与重启撤销由 `native/verification/check-live-runtime.sh` 验证。
- [ ] 按目标平台和目标模型服务验收模型探测、图片、推理等级、用量、上下文压力与长会话性能。记录安装包、设备、测试数据和测量结果。

## 验证入口

```sh
npm --prefix native/desktop-wails/frontend run build
CGO_ENABLED=1 go -C native/engine-go test -race ./...
CGO_ENABLED=1 go -C native/desktop-wails test -race ./...
native/verification/check-protocol.sh
native/verification/check-live-runtime.sh
```

打包验证可传入临时输出目录，保留当前安装包。脚本通过包内桌面可执行文件的 `--verify-bundle` 模式调用实际进程桥，使用临时档案和无窗口路径。可见窗口验收按仓库约定执行。

```sh
output_dir=$(mktemp -d "${TMPDIR:-/tmp}/xingzhou-wails-package.XXXXXX")
sh native/desktop-wails/scripts/package_macos.sh "$output_dir"
codesign --verify --deep --strict "$output_dir/行舟.app"
```
