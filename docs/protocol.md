# 本机协议 v1

当前桌面端（Wails 外壳 + Go 引擎）通过 stdio JSON Lines 使用本机协议 v1，请求方法、事件、错误码与样例以 [native/contracts/README.md](../native/contracts/README.md) 为准。旧版 v0 TypeScript 契约与 Electron 相关说明已废弃。

## 传输与握手

- 外壳启动 `xingzhou-engine --mode core|mock [--data-dir <dir>]`，通过 stdin/stdout 交换单行 JSON；单帧上限 18 MiB。
- 首条请求必须是 `hello`（`{"protocolVersion":1}`）。回复包含 `protocolVersion`、`engineVersion`、`mode`、`capabilities` 与 `limits`；握手前的业务请求返回 `handshake_required`。
- `capabilities.chatSend` 表示当前至少有一个可选模型（含本机自动发现的 Gemini.app 与已配置本地 CLI）。空档案且未发现本地 Agent 时为 `false`，此时 `chat.send` 返回 `model_not_configured`；测试通过 `GEMINI_APP_RUN_BIN` 指向不可执行路径隔离本机安装。
- 响应帧为 `{"type":"response","id":...,"result":...}` 或带 `error:{code,message,details?}`；事件帧为 `{"type":"event","event":{...}}`。

## 方法分组

| 分组 | 代表方法 |
| --- | --- |
| 聊天与任务 | `chat.*`、`task.*`（含 `task.subscribe/events/steer/answer/approve/cancel/undo`）、`context.insights`、`agents.list`、`model.*` |
| 项目与文件 | `project.*`、`editor.*`、`git.workspace`、`storage.*` |
| Bot 工作台 | `bots.*`、`bots.chat.*`、`bots.files.*`、`bot.chat.*`、`bot.approval.respond`、`bots.memory.*`、`projects.meta.*`、`sessions.*` |
| 群聊与协作 | `bot.group.*`、`bot.team.*`、`bot.werewolf.*` |
| 工作流与定时任务 | `workflows.*`、`workflows.tasks.*`、`routines.*`（`schedule.*` 为旧每日任务接口，客户端已不再轮询） |
| 桌面与 SSH | `computer.*`、`search.settings.set`、`ssh.servers.*`、`ssh.credentials.*`、`ssh.leases.*`、`ssh.audit.list` |
| 外壳扩展 | 由 `engine-go/internal/ipc/config.go` 分发：`config.get`、`provider.*`、`cli.*`、`agent.get/set`、`workspace.root.set` 等 |

Wails 外壳只允许前端调用白名单中的方法（`native/desktop-wails/engine_methods.go`），未知方法返回 `unknown_method`；同步请求默认 20 秒超时，`workflows.plan` 为 3 分钟，`provider.models/provider.test/model.settings.set` 为 90 秒，SSH 探测与 Git/存储清理为 60 秒。

## 事件

- 主聊天任务事件使用 `taskId + seq` 作为游标，可通过 `task.subscribe`/`task.events` 从 `afterSeq` 之后追补；`task.finished`、`approval.required` 等事件驱动系统通知。
- Bot 实时事件由引擎 `PushEvent` 推送到 `engine:event`：流式增量（`bot.chat.delta`、`bot.chat.tool`）在队列满时可丢弃，审批/完成/错误/工作状态等控制事件不会静默丢弃（服务关闭时解除阻塞）。
- 交互式审批：`task.approve` 用于主聊天；`bot.approval.respond`（`allow`/`deny`）用于 Bot 对话，挂起审批 10 分钟未处理自动拒绝。`bot.approval_required` 事件会触发侧栏「需要你审批」入口、系统通知与 Dock 角标，点击后直接定位待审批对话。

## 验证入口

```sh
sh native/verification/check-protocol.sh
sh native/verification/check-live-runtime.sh
PATH="$PWD/native/desktop-wails/frontend/node_modules/.bin:$PATH" node native/desktop-wails/frontend/tests/interaction.cjs
```
