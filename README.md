# 行舟 Xingzhou Agent

行舟是一个在本机运行的桌面 Agent：在绑定过的项目目录里读文件、改代码、运行授权过的开发命令，并把任务过程、diff 与检查结果留在本地。当前仓库处于可运行的 M3 阶段，仍在迭代，不是完成品，也没有云端托管。

## 当前范围

- `apps/desktop/`：Electron + React 桌面端。已实现项目绑定、任务对话、看板、文件浏览与编辑、统一 diff、检查与命令日志、本地命令授权、SQLite 任务历史、用量预算和真实任务的跨重启撤销。
- `packages/engine/`：任务执行引擎。包含模型循环、八项工具（含 `find_files`、`delete_file`）、受控命令、写前备份与两阶段改动记录、diff、撤销、检查项、上下文压缩与 token 预算、`AGENTS.md` 自动加载，以及脚本模型和 OpenAI 兼容模型适配器。
- `apps/cli/`：命令行入口。用于跑单次任务、无密钥演示、回放事件日志和列出工具。
- `packages/protocol/`：桌面、CLI 与引擎共享的任务、事件和请求类型，见 [docs/protocol.md](docs/protocol.md)。

### 实际边界

- **真实任务需要模型连接**。可在桌面端「模型连接」中配置 OpenAI 兼容服务；没有可用配置时可切换到「演示模式」。
- **任务历史、真实任务和手动保存的撤销记录随桌面端重启保留**。在历史保留期内，可预览和撤销有持久备份的任务文件改动与手动文件保存。重启时未结算的任务显示「中断」，需要用户发起新任务才能继续工作。
- **命令默认授权受限**。桌面端默认只允许 `node`、`npm`、`git`、`tsc`，单条命令 60 秒超时，`git push`、`npm publish` 等危险调用始终拒绝；模型只能改绑定项目内的文件，仍需人工核对结果。
- **预算使用引擎默认值**：单任务累计 1,000,000 tokens、单次请求的上下文载荷不超过 256 KiB、最多 40 步。超限时任务失败并说明已落地的进度，已写入的文件仍可查看 diff 和撤销；桌面端暂不提供预算设置入口。
- **打包只验证了 macOS Apple 芯片本机使用**。产物是 adhoc 签名、未公证，没有自动更新；Windows 不在本次打包验证范围。

## 目录与文档

- [apps/desktop/README.md](apps/desktop/README.md)：桌面端构建、模型配置、任务历史、文件编辑、命令授权与打包细节。
- [apps/cli/README.md](apps/cli/README.md)：CLI 子命令、脚本模型、检查项与真实模型接入。
- [packages/engine/README.md](packages/engine/README.md)：引擎循环、工具、撤销语义与上下文/用量预算。
- [AGENTS.md](AGENTS.md)：仓库协作与验证约定。

## 安装与启动

验收环境使用 Node.js 26.14.0、npm 11.21.3；桌面端固定 Electron 45.5.0。在仓库根目录安装依赖：

```sh
npm ci --registry=https://registry.npmjs.org
```

启动桌面端（需要图形桌面会话）：

```sh
npm run build --workspace @xingzhou/protocol
npm run build --workspace @xingzhou/engine
npm run build --workspace @xingzhou/desktop
npm start --workspace @xingzhou/desktop
```

双击打开「行舟.app」或从终端启动桌面端后，在左栏底部点「设置」，进入「模型连接」填写 Base URL 和 API Key，可点「拉取模型」直接选择模型（或手动输入模型名称）后保存；保存成功后设置窗口会自动关闭。Base URL 留空时使用 `https://api.openai.com/v1`。桌面端通过系统加密服务存储密钥；真实任务在提交时固定连接配置。

启动时若没有 `userData/model-settings.json`，桌面端可从当前进程读取环境变量。应用内保存或清除后，整套应用配置优先，重启后依然生效。清除、配置文件损坏或无法读取、密钥无法解密都会暂停新真实任务。要恢复环境变量配置，可退出桌面端，移走该文件，再从设有以下变量的终端启动：

```sh
export XINGZHOU_MODEL_NAME=your-model
export XINGZHOU_MODEL_API_KEY=your-key
export XINGZHOU_MODEL_BASE_URL=https://your-provider.example/v1   # 可省略，默认 OpenAI
npm start --workspace @xingzhou/desktop
```

真实任务输入区会提示缺失或无效的模型配置，仍可从左上角「行舟」菜单切到「演示模式」。桌面端默认并行 3 个任务，可用 `XINGZHOU_DESKTOP_CONCURRENCY` 调整；同一目录及父子目录的任务按入队顺序互斥。

任务记录保存在 `userData/tasks.sqlite`（macOS 为 `~/Library/Application Support/@xingzhou/desktop/tasks.sqlite`），默认保留最近 100 条已结算任务、每个任务 500 条事件，可用 `XINGZHOU_DESKTOP_TASK_HISTORY_LIMIT`、`XINGZHOU_DESKTOP_TASK_EVENT_LIMIT` 调整。桌面端当前每个任务只支持配置一项 JavaScript 语法检查（`XINGZHOU_DESKTOP_CHECK_JS`）。

命令授权默认是 `node,npm,git,tsc`，用逗号分隔的 `XINGZHOU_DESKTOP_ALLOWED_COMMANDS` 可整份替换，改后需重启：

```sh
export XINGZHOU_DESKTOP_ALLOWED_COMMANDS=node,npm,git,tsc,pwd
```

## CLI

在仓库根目录安装依赖，再依次构建协议、引擎和 CLI：

```sh
npm ci --registry=https://registry.npmjs.org
npm run build --workspace @xingzhou/protocol
npm run build --workspace @xingzhou/engine
npm run build --workspace @xingzhou/cli
node apps/cli/dist/index.js demo                  # 无需密钥，跑通修改、验证、diff 与撤销
export XINGZHOU_MODEL_NAME=your-model             # 也可改用 --model-name your-model
export XINGZHOU_MODEL_API_KEY=your-key            # 从密钥管理器注入，不要写进仓库
export XINGZHOU_MODEL_BASE_URL=https://your-provider.example/v1   # 可省略，默认 OpenAI
node apps/cli/dist/index.js run \
  --project ./my-project \
  --prompt "修复失败的单测" \
  --model openai \
  --allow-command node,npm
node apps/cli/dist/index.js replay --file run.jsonl   # run --json 保存的事件日志
node apps/cli/dist/index.js tools
```

`run` 的 `--model` 默认是 `scripted`，这种模式必须传 `--script <file>`，否则会报参数错误；想免密钥体验完整流程请用内置脚本的 `demo` 命令。使用 `openai` 模式时，需要在运行 CLI 的同一个终端里设置密钥：模型名来自 `--model-name` 或 `XINGZHOU_MODEL_NAME`，密钥从 `XINGZHOU_MODEL_API_KEY` 读取，接口地址可由 `--base-url` 或 `XINGZHOU_MODEL_BASE_URL` 覆盖。

未传 `--allow-command` 时，模型发起的 `run_command` 会被拒绝。完整参数、脚本模型和 JSON 输出格式见 [apps/cli/README.md](apps/cli/README.md)。

## macOS 本机打包

在 Apple 芯片 Mac 上生成可双击启动的 `行舟.app`：

```sh
npm run package:mac --workspace @xingzhou/desktop
npm run test:packaged --workspace @xingzhou/desktop   # 可选：隐藏窗口冒烟测试
```

产物在 `apps/desktop/release/行舟-darwin-arm64/行舟.app`，该目录不进版本库。打包脚本先做类型检查和构建，再用固定版本的 Electron 打包，最后做本机 adhoc 重签与签名校验。

分发限制：产物没有 Developer ID 签名，也没有公证，只适合本机使用；换一台 Mac 需要在系统设置中手动允许打开，没有自动更新。脚本只支持 macOS，Windows 打包与验证不在本次范围内。

## 开发与验证

```sh
npm run typecheck                 # 构建协议声明并做 NodeNext 消费验证
npm run check:no-ui               # 类型检查 + engine/desktop 构建 + engine/cli 纯 Node 测试，不启动窗口
npm run test:e2e --workspace @xingzhou/desktop             # 隐藏窗口的桌面回归
npm run test:e2e:persistence --workspace @xingzhou/desktop # 项目与任务持久化
npm run test:e2e:file-draft --workspace @xingzhou/desktop  # 文件编辑器未保存草稿
npm test --workspace @xingzhou/engine
npm test --workspace @xingzhou/cli
```

桌面 UI 用例默认在隐藏窗口里运行，不会上屏；只有需要人工观察时才用 `XINGZHOU_VISIBLE_UI=1`，并先征得同意。更多测试与提交约定见 [AGENTS.md](AGENTS.md)。
