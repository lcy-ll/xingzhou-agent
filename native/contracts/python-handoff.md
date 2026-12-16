# 给反重力的 Python 界面对接说明

> 本文保留 PySide6 阶段的原始交接。Wails 的接入位置与验证命令见[现行桌面架构和验收状态](../../docs/native-desktop.md)。

在同一个 `xingzhou-agent` 仓库里开发 `native/desktop-py/`。从包含本说明的提交创建自己的分支和 worktree。先读[新版开发约定](../AGENTS.md)和[架构方案](../../docs/go-python-migration.md#新版目录和代码分层)。方法、事件、错误和数据格式以[本机协议 v1](README.md)为准。

## 启动已交付的模拟引擎

在仓库根运行：

```sh
(cd native/engine-go && mkdir -p dist && go build -trimpath -o dist/xingzhou-engine ./cmd/engine)
native/engine-go/dist/xingzhou-engine --mode mock
```

启动依赖 Go 1.25 或更新版本。日常联调让 PySide6 的 `QProcess` 直接启动构建出的二进制，参数为 `["--mode", "mock"]`。在开发配置中给出二进制的绝对路径，后续打包再用应用内部路径。模拟进程常驻，使用 stdin/stdout 通信。

用种子请求手工检查握手和历史：

```sh
native/engine-go/dist/xingzhou-engine --mode mock < native/contracts/examples/start.jsonl
native/engine-go/dist/xingzhou-engine --mode mock < native/contracts/examples/seeded-events.jsonl
```

第二条命令可对照[订阅回放样例](examples/seeded-events-reply.jsonl)。完整自动化用例运行 `native/verification/check-protocol.sh`，使用 Go 和 Python 3 标准库。

## Python 端怎样接

1. `QProcess.started` 后通过 stdin 发 `{"id":"hello-1","method":"hello","params":{"protocolVersion":1}}` 加一个 LF。使用 `readyReadStandardOutput` 异步接收 stdout，先在字节缓冲中按 LF 分行，再解码 UTF-8 和 JSON。单独消费 stderr。用请求 ID 匹配回调，按帧的 `type` 区分响应、事件和订阅错误。
2. 握手后请求 `project.list`、`chat.list`、`model.list` 和 `model.settings.get`。种子项目 ID 为 `proj_demo`，种子聊天 ID 为 `chat_demo`，可直接查询 `chat.messages` 来做左侧对话导航。正常列表和详情均使用接口返回的 ID。
3. 「新聊天」由控制器传当前项目 ID 给 `chat.create`，没有项目时传 `null`。选择文件夹后调用 `project.add` 登记，已有聊天用 `chat.setProject`。清除项目传 `{"chatId":"…","projectId":null}`。发送中的切换收到 `busy` 时保留当前项目并展示提示。
4. 在输入框用 Qt MIME 数据读取剪贴板图片，先本地预览或移除。发送时传 `mediaType` 和标准 Base64 编码的 `dataBase64`，最多四张，每张至多 3 MiB。用户允许只发图。历史列表返回元数据，打开预览时用 `image.get` 读取实际字节。
5. `chat.send` 的 `clientMessageId` 可用 Python UUID。成功后立即用 `userMessage` 和 `assistantMessage` 的 ID 更新界面，再以返回的 `task.id` 和 `lastSeq` 调 `task.subscribe`（把 `lastSeq` 作为 `afterSeq`）。若返回的任务已经结束，直接展示完成状态并读取结果。收到 `message.delta` 追加增量，收到 `task.finished` 恢复输入状态。流式更新可合并刷新，轮次导航按消息 ID 跳转。
6. 使用 `task.cancel` 停止任务，读取 `task.result` 展示来源、文件差异和可撤销状态。用 `task.get` 的快照与 `lastSeq` 恢复事件缺口。收到进程退出或通信错误时结束等待中的请求，显示可重启状态。
7. 组件发布 Qt 信号，控制器分发用户操作和维护界面状态，进程客户端专管编解码和订阅。相应代码按架构约定放进 `ui/`、`controllers/` 和 `engine/`。

## 模拟场景

在 `chat.send` 中传 `scenario`。

| 值 | 界面可验证的行为 |
| --- | --- |
| `reply`，默认 | 分段收到中文正文，最终完成 |
| `slow` | 先显示正文，再等待约八秒，可测试停止与项目切换限制 |
| `failure` | 结束事件携带 `model_error` |
| `search` | 工具状态、链接来源和回复均有事件，有项目和无项目都可用 |
| `artifact` | 需要选中项目。返回 `demo.txt` 的模拟差异，可调用 `task.undo` 验证按钮和状态 |

模拟使用内存数据和固定响应，支持同一个进程中的多轮对话、图片取回和历史回放。项目登记、文件差异和撤销只操作模拟状态。选择视觉模型 `mock-vision` 可发图，切换到 `mock-text` 可验证图片能力提示。

接入真实后端时，启动参数换成 `["--mode","core"]`，通过 `XINGZHOU_DATA_DIR` 或 `--data-dir` 指定档案，按[真实引擎配置](../engine-go/README.md#启动真实引擎)传入模型环境变量。协议 v1 的已有方法继续使用，去掉模拟场景参数。握手中 `persistence:true` 时，重启后重新加载同一聊天 ID。任务处于 `interrupted` 时，展示已恢复的部分正文与中断状态。真实取消收到 `task.finished` 后再解除当前任务状态。搜索和文件改动仍通过同一组事件及 `task.result` 展示。

首个可交付界面用模拟进程跑通「打开种子聊天 → 新聊天 → 默认项目 / 清除 / 重选 → 粘贴与移除图片 → 发送 → 流式回复或取消 → 左侧导航跳转」。验收交付包含位于 `native/desktop-py/` 的界面代码和运行说明，以及用模拟进程复现这些操作的测试结果。
