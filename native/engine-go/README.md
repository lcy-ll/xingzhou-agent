# 行舟 Go 引擎

入口位于 `cmd/engine`。从本目录用 Go 1.25 或更新版本构建。SQLite 由固定版本的纯 Go 驱动提供，普通运行无需安装 SQLite 命令行工具。

```sh
mkdir -p dist
CGO_ENABLED=0 go build -trimpath -o dist/xingzhou-engine ./cmd/engine
./dist/xingzhou-engine --mode mock
```

程序从 stdin 等待一行一条的 JSON 请求，stdout 输出响应和事件，stderr 输出进程诊断。第一条请求发 `hello`。GUI 接入与桥接入口见[本机协议](../contracts/README.md)与 [Wails 桌面端说明](../desktop-wails/README.md)。

Go 引擎与 SQLite 驱动可以关闭 CGO 构建。开发联调也可通过启动环境提供凭据。

## 启动真实引擎

在桌面端中由 Wails 外壳启动以下进程，或在配置了模型凭据的终端直接运行进程进行协议调试：

```sh
export XINGZHOU_MODEL_NAME=your-model
export XINGZHOU_MODEL_BASE_URL=https://your-provider.example/v1
./dist/xingzhou-engine --mode core --data-dir "$PWD/dist/local-profile"
```

| 配置 | 用途 |
| --- | --- |
| `--mode core` 或 `--mode live` | 默认真实模式。SQLite 持久化、真实模型、搜索、项目工具和撤销。 |
| `--data-dir` 或 `XINGZHOU_DATA_DIR` | 指定独立资料目录，命令行优先。macOS 默认是 `~/Library/Application Support/行舟 Native`。同一档案只允许一个引擎进程使用。 |
| `XINGZHOU_MODEL_NAME` | 模型名称。缺省时可浏览资料和撤销历史，并且 `chatSend` 为 `false`。 |
| `XINGZHOU_MODEL_BASE_URL` | 默认 `https://api.openai.com/v1`，支持 OpenAI 兼容的 Chat Completions 流。 |
| `XINGZHOU_MODEL_API_KEY` | 从环境或进程启动器传入模型凭据。仅当本机服务本身允许无凭据时可以省略。 |
| `XINGZHOU_MODEL_SUPPORTS_IMAGE=1` | 声明配置的模型支持视觉，历史中近期图片可随请求传给模型。 |
| `XINGZHOU_SEARCH_PROVIDER` | 默认沿用旧版 Bing RSS，不需要 API Key。设置为 `brave` 使用 Brave Web Search，设为 `off` 关闭搜索。存在搜索密钥但未显式指定提供商时选 Brave。 |
| `XINGZHOU_SEARCH_API_KEY` | Brave API Key，Bing RSS 运行时不会发送此凭据。 |
| `XINGZHOU_SEARCH_URL` | 可覆盖搜索端点，供本机 HTTP 夹具或指定的 HTTPS 服务使用。 |

模型默认使用 Chat Completions 兼容流，可按模型切换 Responses API。搜索使用 Bing RSS 或 Brave Web Search。模型和搜索都支持本机回环 HTTP 测试服务，远程地址使用 HTTPS。

模型流式回复持续接收数据时可一直运行。连接建立使用 HTTP 传输的连接和 TLS 握手超时，收到响应头、心跳或正文会重新计时，连续 60 分钟未收到模型数据时结束请求。桌面「停止」可以随时取消。提供商的模型列表探测保留 8 秒超时。

模型达到输出上限时，任务保留已显示的部分回复，并进入可重试的失败状态。该次不完整回复里的工具调用不会执行。设置中的 `maxOutputTokens` 会随请求发送。未填写或填 0 时使用提供商默认值。

长任务由 `internal/live/memory.go` 压缩早期记录。当前用户消息及图片保留原样，最近的工具调用和结果一起保留。Chat Completions 的工具往返会带回服务返回的完整推理字段。命令退出码由引擎记录并决定工具步骤状态，Agent 根据实际结果和项目约定选择后续验证。用 `native/verification/check-live-runtime.sh` 可复现「定位代码、检查失败、局部修改、检查通过、收尾」的完整过程。

## 数据与项目

- SQLite 保存聊天、任务、消息、项目、图片字节、可回放事件和撤销日志。创建聊天、发送消息与任务状态在返回给客户端前持久化。强制退出后，运行中的任务标为 `interrupted`，已保存的回复仍可读。
- 用户选择的项目目录按真实路径登记。模型有 `list_dir`、`read_file`、`write_file` 三个项目工具。支持在现有目录里创建和修改 UTF-8 文本。工具检查路径与文件身份，并在写入前保存撤销原件。撤销根据原任务的项目执行，遇到外部修改或目录身份变化会报告冲突。
- 未选项目时，引擎在档案目录的 `workspaces/YYYY-MM-DD/<chatId>/` 下为聊天创建工作区。可在桌面「设置 → 常规 → 默认保存位置」另选根目录，之后新建的未选项目聊天会使用 `<所选文件夹>/YYYY-MM-DD/<chatId>/`，已有聊天保留创建时记录的目录。日期取聊天创建时间的 UTC 日期，聊天重启后继续使用同一目录。相对文件路径、未指定目录的命令和默认产物均从工作区开始。文件工具记录的改动可以在重启或切换项目后撤销。
- 无项目聊天和有项目聊天均可使用同一搜索工具。搜索来源和文件差异通过事件及 `task.result` 展示。
- `mock` 模式继续供界面团队使用。示例聊天、模拟模型、文件差异和撤销保存在内存，随进程退出清空。
- 桌面「设置」保存的提供商、模型参数和 API Key 共用档案目录的 `models.json`。文件以 `0600` 权限保存，API Key 是明文。引擎启动时载入文件，聊天使用已保存的 Key。已有本地密钥的旧档案首次启动时会合并 SQLite 中的提供商设置和 `credentials.json`。更早只保存在 macOS 钥匙串的 Key 需要补填一次。
- 保存设置只写本地。需要发现新模型时可手动拉取列表，也可直接勾选测试连接返回的模型。[模型列表接口](https://developers.openai.com/api/reference/resources/models/methods/list)

退出桌面后也可以直接编辑 `models.json`，修改在下次启动时生效。提供商的 `id` 对应应用内模型标识的前缀，保留它可以继续使用已有的模型选择。一个提供商下的多个模型共用 `baseUrl` 和 `apiKey`。

```json
{
  "providers": [
    {
      "id": "local",
      "name": "本地模型",
      "baseUrl": "http://127.0.0.1:7864/v1",
      "models": [
        {
          "id": "example-model",
          "supportsImage": true,
          "supportsReasoning": true,
          "reasoningLevels": ["low", "high"],
          "contextWindow": 32000,
          "maxOutputTokens": 8192
        }
      ]
    }
  ]
}
```

需要认证时，在提供商中填写 `apiKey`。有完整的 `/chat/completions` 地址也可以填写，引擎会归一化为服务基础地址。
- 上下文用量优先读取模型流里的 token 统计。兼容接口省略用量时使用估算，界面明确标识来源。自定义模型可填写上下文窗口与推理等级。
- `run_command` 支持从选中的项目执行构建、测试和其他本地开发命令。兼容旧版的 `XINGZHOU_DESKTOP_ALLOWED_COMMANDS` 逗号分隔选项，未配置时按项目命令策略检查。Finder 启动会补充常见系统和 Homebrew 路径。命令以当前用户权限执行，工作目录是项目内路径，应用的文件撤销覆盖文件工具写入。

| 目录 | 职责 |
| --- | --- |
| `cmd/engine` | 选择模式、组装引擎、管理进程和档案生命周期 |
| `internal/ipc` | 版本握手、消息校验、路由、订阅与回放 |
| `internal/task` | 聊天和任务编排、事件、状态恢复与模拟场景 |
| `internal/storage` | SQLite 连接、档案锁与事务 |
| `internal/model`、`internal/search` | 真实 HTTP 模型流和搜索提供商 |
| `internal/workspace`、`internal/live` | 项目文件、撤销及各工具的真实运行编排 |

## 验证

在本目录运行 `go test -race ./...` 和 `go vet ./...`。从仓库根目录运行以下脚本：

```sh
native/verification/check-protocol.sh
native/verification/check-live-runtime.sh
```

协议脚本用于确认模拟端和核心端的约定。真实引擎脚本在回环地址启动模型与搜索夹具，使用临时 SQLite 和项目目录验证真实写入、撤销、续聊和强制退出恢复。两者均使用 Python 3 标准库。

## 智能体模块

`live/runner.go` 编排模型循环，`batch.go` 调度工具，`invoke.go` 负责执行，`routing.go` 管理辅助和备用模型。`language.go` 调用 gopls 或 Node 加载项目 TypeScript。`mcp/` 按任务管理 stdio 进程。`task/history.go` 管理跨轮记忆，`interaction.go` 处理插话和用户回答，`checkpoint.go` 处理回滚。存储清理和定时配置位于 `settings/`，Git 面板后端位于 `workspace/repository.go`。以上均相对于 `internal/`。协议见 [contracts](../contracts/README.md#智能体与桌面工作流扩展)。
