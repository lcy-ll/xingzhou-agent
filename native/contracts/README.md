# 行舟本机协议 v1

[Wails 桌面端说明](../desktop-wails/README.md)提供当前构建命令和桥接入口。[examples/](examples/) 中的 JSON Lines 样例由[实际子进程验证](../verification/check-protocol.sh)。

## 传输与生命周期

- Wails 外壳启动 Go 引擎，通过 stdin/stdout 双向传输 UTF-8 JSON Lines。每行一个 JSON 对象，发送方用 LF 结束。stderr 是独立日志流。一次读到的字节可能是半行、几行或半个 UTF-8 字符。
- 请求为 `{"id":"r1","method":"hello","params":{"protocolVersion":1}}`。当前连接内由客户端为每个在途请求分配不同的非空字符串 ID，最长 128 字节。`params` 可以省略，有参数时传对象。服务器校验字段和类型。
- 首条请求发 `hello`。成功回复包含 `protocolVersion`、`engineVersion`、`mode`、`capabilities` 和 `limits`。默认模式是 `core`，模拟端为 `mock`。能力为 `false` 时，界面应禁用相应入口。支持的协议目前为整数 `1`。
- 成功响应为 `{"type":"response","id":"r1","result":{...}}`，失败响应把 `result` 换成 `"error":{"code":"…","message":"…","details":{...}}`。`details` 可省略。无法识别请求 ID 的错误使用 `id:null`。事件可在其他请求等待响应时到达。
- 请求上限为每行 18 MiB，能够容纳四张各 3 MiB 的图片经 Base64 编码后的请求。超限属于传输错误，进程退出。写端关闭或进程终止会结束连接。进程重启后重新握手并刷新列表，清空旧进程的待响应请求。按 `persistence` 判断旧聊天、图片和任务 ID 是否可以重新打开。真实模式见[运行配置](../engine-go/README.md#启动真实引擎)。
- `capabilities` 的键为 `projects`、`chats`、`taskEvents`、`chatSend`、`images`、`modelSettings`、`search`、`fileResults`、`undo`、`persistence`、`realExecution`、`providerSettings`、`tokenUsage`、`commandExecution`、`fileEditor`、`contextInsights`、`projectBots`、`artifacts` 和 `werewolf`。其中 `chatSend` 表示当前至少有一个可选模型（含本机自动发现的 Gemini.app 与已保存的本地 CLI）；空档案且本机未发现本地 Agent 时为 `false`，此时 `chat.send` 返回 `model_not_configured`。`limits` 提供 `maxFrameBytes`、`maxImagesPerMessage`、`maxImageBytes`、`maxTextBytes` 和 `maxPageSize`。

## 请求方法

下表中 `?` 表示字段可省略。分页结果为 `{items, nextCursor}`，最后一页的游标为 `null`。默认 20 条，最多 50 条。聊天列表按创建顺序从早到晚返回，消息按轮次顺序从早到晚返回。客户端可自行排列侧栏。

| 方法 | 参数 | 成功结果 |
| --- | --- | --- |
| `hello` | `{protocolVersion}` | 版本、模式、能力和限制 |
| `project.list` | 空 | `Project[]` |
| `project.add` | `{path, name?}` | `Project`。路径须为绝对路径，同一规范化路径返回已有记录 |
| `project.rename` | `{projectId, name}` | 重命名后的 `Project` |
| `project.remove` | `{projectId}` | `{removed: true, projectId}`。清除关联聊天的项目绑定；有运行中任务返回 `busy` |
| `project.listFiles` | `{projectId, dir?}` | `[{name, kind}]`，列出项目内相对目录的文件与文件夹（自动跳过 `.git`、`node_modules`） |
| `chat.create` | `{projectId?, hidden?}` | `Chat`。省略或传 `null` 时创建无项目聊天；`hidden:true` 用于侧边提问，不出现在 `chat.list` |
| `chat.list` | `{cursor?, limit?}` | `Chat` 分页 |
| `chat.get` | `{chatId}` | `Chat` |
| `chat.setProject` | `{chatId, projectId}` | 当前 `Chat`。清除项目传 `null` |
| `chat.rename` | `{chatId, title}` | 重命名后的 `Chat` |
| `chat.react` | `{chatId, messageId, reaction}` | 为消息保存表情反馈并返回更新后的 `Message`；`reaction` 为空表示取消。允许的表情：👍 ❤️ 😂 😮 😢 🙏 👎 🎉 🤔 ✅ ❌ 🔥 👀；对助手消息的非空反馈会写入长期记忆（满意类记为 preference 偏好记忆、不满意类记为 correction 纠正记忆，项目会话存项目范围，否则全局） |
| `chat.setPinned` | `{chatId, pinned}` | 置顶状态更新后的 `Chat` |
| `chat.setArchived` | `{chatId, archived}` | 归档状态更新后的 `Chat` |
| `chat.setUnread` | `{chatId, unread}` | 未读状态更新后的 `Chat` |
| `chat.fork` | `{chatId}` | 复制消息与图片附件后的新分支 `Chat` |
| `chat.delete` | `{chatId}` | `{deleted: true, chatId}`。运行中返回 `busy` |
| `chat.messages` | `{chatId, cursor?, limit?}` | `Message` 分页 |
| `chat.send` | `{chatId, clientMessageId, text?, images?, modelId?, reasoningEffort?, planOnly?, requireApproval?, scenario?, draft?, retryTaskId?}` | `{task, userMessage, assistantMessage, lastSeq}`。`planOnly:true` 仅允许只读分析工具。`requireApproval:true` 启用安全审批模式。 |
| `image.get` | `{chatId, imageId}` | 图片元数据和 `dataBase64` |
| `model.list` | 空 | `Model[]` |
| `model.settings.get` | 空 | `{modelId}`，无模型时值为 `null` |
| `model.settings.set` | `{modelId}` | `{modelId}` |
| `task.get` | `{taskId}` | `{task, assistantMessage, firstAvailableSeq, lastSeq, pendingApproval?}`，同一时刻的快照；`task.planOnly` 标识该任务是否仅规划模式 |
| `task.retryDraft` | `{chatId, taskId}` | `{taskId, projectId, text, images, draft?, planOnly, scenario?}`，读取失败、停止或中断任务的原稿 |
| `task.events` | `{taskId, afterSeq?, limit?}` | `{events, nextSeq, firstAvailableSeq, lastSeq, hasMore}` |
| `task.subscribe` | `{taskId, afterSeq?}` | `{taskId, afterSeq, firstAvailableSeq, lastSeq}`，之后推送事件 |
| `task.unsubscribe` | `{taskId}` | `{unsubscribed}` |
| `task.cancel` | `{taskId}` | `Task`。等待 `task.finished` 确认取消；对已结束任务返回当前状态 |
| `task.approve` | `{taskId, approvalId, decision}` | `{approvalId, decision, approved}`。`decision` 为 `allow_once`、`allow_category`、`allow_all`、`allow_task` 或 `deny`。电脑/浏览器操控等 `noCache:true` 审批只放行本次，即使传 `allow_category`/`allow_all` 也归一化为 `allow_once`，不写入会话缓存；`allow_task` 仅对带 `allowTaskGrant:true` 的审批有效，授权当前任务后续电脑/浏览器操控直到任务结束（不跨任务继承） |
| `task.result` | `{taskId}` | `{taskId, files, sources, undo, usage?, contextSteps?, commands?, toolSteps?}` |
| `context.insights` | `{chatId}` | `{chatId, title, generatedAt, steps, totals, tools, files, commands}` |
| `chat.artifacts` | `{chatId}` | `Artifact[]`：当前会话任务产生的可预览产物（网页/文档/表格/图片/幻灯片/画布/数据），包含编辑工具直接写入的文件与任务执行期间通过命令行脚本生成/修改的文件，同一路径保留最新任务版本，按时间倒序；已撤销或普通源码文件不列出 |
| `task.undo` | `{taskId}` | 更新后的任务结果。重复撤销返回同一状态 |

### 数据对象

| 对象 | 字段 |
| --- | --- |
| `Project` | `id, name, path, directoryKey?`。目录身份由引擎管理 |
| `Chat` | `id, title, projectId, pinned?, archived?, unread?, createdAt, updatedAt, activeTaskId`，项目和进行中任务可为 `null` |
| `Message` | `id, role, text, images, taskId, teamBrief?, reaction?, createdAt, durationMs?, toolStepCount?`，用时和步骤数由助手消息携带；`teamBrief: true` 表示该用户消息是多 Bot 协作步骤的内部简报（界面默认折叠为摘要行）；`reaction` 为用户对消息的表情反馈 |
| `Image` | `id, mediaType, sizeBytes` |
| `Model` | `id, name, supportsImage, reasoningEffort?, contextWindow?, provider?, local?`（`provider` 为提供商或本地 CLI 引擎名称，`local:true` 表示来自本机地址的模型提供商） |
| `Task` | `id, chatId, projectId, userMessageId, assistantMessageId, modelId, status, planOnly?, createdAt, error?` |
| `Artifact` | `taskId, chatId, projectId?, path, absolutePath?, title, kind, change, undone?, added?, removed?, createdAt`。`kind` 为 `web`、`doc`、`slide`、`sheet`、`image`、`data` 或 `canvas` |
| `File` | `path, absolutePath?, change, diff, added?, removed?`，`diff` 是统一差异预览，可能裁剪。`added` 和 `removed` 统计完整差异。`absolutePath` 为实际写入位置 |
| `Source` | `title, url` |

时间使用 UTC RFC 3339，ID 当作不透明字符串处理。任务状态为 `queued`、`running`、`completed`、`failed`、`cancelled` 或 `interrupted`。SQLite 恢复时会将未结算任务标为 `interrupted`，并保留已保存的消息。结果中 `files`、`sources` 始终为数组，`undo` 为 `unavailable`、`available` 或 `undone`。

`images` 输入为 `[{mediaType, dataBase64}]`，用标准 Base64，允许 PNG、JPEG、WebP 和 GIF。一条消息可只发图片，文字上限为 64 KiB。客户端给每次发送生成一个 `clientMessageId`，如果因超时重试，使用同一 ID 和完整的原参数。服务在同一聊天内复用已有任务。重复 ID 的输入发生变化时返回 `conflict`。同一聊天一次运行一个任务，任务运行中切换项目返回 `busy`。

### 事件与恢复

事件外层为 `{"type":"event","event":{...}}`。事件含 `taskId`、从 1 开始的整数 `seq`、`at`、`type` 和 `data`。

| 事件类型 | data |
| --- | --- |
| `task.status` | `{status}` |
| `message.delta` | `{messageId, text}`，只把新文本追加到对应助手消息 |
| `tool.status` | `{name, status, detail?}`，状态为 `running`、`completed` 或 `failed` |
| `search.source` | `{title, url}` |
| `file.preview` | `{path, absolutePath?, change, diff, added?, removed?}` |
| `task.usage` | `Usage`，本轮模型流结束后的累计快照 |
| `command.result` | `CommandResult`，一条项目命令的结算结果 |
| `task.activity` | `{phase, label, tool?, detail?, bytes?}`，实时上报思考、生成工具参数与执行进度 |
| `approval.required` | `{id, tool, action, target, detail?, category, noCache?, allowTaskGrant?, preview?}`，等待用户确认；`preview` 为写入/编辑/批量补丁类审批的内存 unified diff 预览（不落盘）；`noCache:true` 表示不可记住同类授权且不受「允许完全访问」跳过（电脑/浏览器操控）；`allowTaskGrant:true` 表示允许用户选择「本任务内允许」 |
| `approval.resolved` | `{approvalId, decision}`，审批已处理或取消 |
| `task.finished` | `{status, error?, durationMs?, toolStepCount?}`，该次任务结束 |
| `task.undo` | `{status:"undone"}` |

- 新一轮发送成功后，用返回的消息 ID 创建或更新聊天轮次，订阅时将返回的 `lastSeq` 传给 `afterSeq`。这样重试拿到已部分生成的助手消息时，可以从快照末尾继续。想查看完整事件历史可以单独从 0 分页读取。同一任务至多一个订阅。订阅响应先返回，随后按序号回放到实时事件。同一任务重新订阅可要求重新回放，客户端按 `(taskId, seq)` 去重。
- 若界面重开聊天且任务仍运行，调用 `task.get`，以其 `assistantMessage` 覆盖已显示文本，再以其 `lastSeq` 订阅。已有辅助栏若需搜索来源或差异，可单独调用 `task.result`，避免在完整快照上重叠追加旧增量。
- 回放只取 `seq > afterSeq`。每个任务最多保留最近 128 条事件。游标落在保留范围前会收到 `event_gap`。若订阅推送时遇到缺口，收到 `{"type":"subscription_error","taskId":"…","error":{...}}`，该订阅已解除。按上一条重新获取快照和订阅。
- 连接仍在时，等待响应超时可按原参数重试发送或读取任务快照。进程退出时清理等待状态；若新进程报告 `persistence:false`，旧 ID 和游标一并废弃。

错误码可用于 UI 提示。请求阶段包括 `invalid_request`、`invalid_params`、`handshake_required`、`version_mismatch`、`unknown_method`、`unsupported`。数据和执行阶段包括 `not_found`、`invalid_cursor`、`event_gap`、`conflict`、`busy`、`capacity_exceeded`、`invalid_image`、`image_too_large`、`model_image_unsupported`、`model_not_configured`、`project_required`、`workspace_error`、`storage_error`、`model_error`、`tool_limit`、`interrupted`、`undo_unavailable`、`undo_conflict`、`internal_error`。

## 项目 Bot 与本地 CLI

真实模式在 `hello.capabilities.projectBots` 报告项目 Bot 支持。Bot 复用 `Chat`，用 `botModelId` 保存选定模型。成员任务复用任务事件、审批和结果接口，并带 `teamId`、`teamRole`。Bot 本身不改变全局默认模型。

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `bot.create` | `{projectId?, name, modelId}` | 带 `botModelId` 的 `Chat`；`projectId` 省略或为空表示不绑定项目的纯聊天 Bot，任务不带项目上下文 |
| `bot.setModel` | `{chatId, modelId}` | 更新后的 `Chat`，任务或协作中返回 `busy` |
| `bot.team.start` | `{requestId, projectId, leadId, helperIds, goal, requireApproval?, mode?, maxRework?, useWorktree?}` | 协作状态。`leadId` 是指挥官（下发任务并审查验收），`helperIds` 是协作人员（并行只读调查，第一位负责开发与返工修复）。`mode` 支持 `pipeline`（默认：调查→开发→审查与自动返工）和 `deliberate`（多 Bot 并行只读独立评议）；`useWorktree:true` 在独立 Git Worktree 中执行开发与审查 |
| `bot.team.list` | `{projectId}` | 从新到旧的未归档协作记录（每步附带实时摘录 `excerpt`、改动文件 `files`、审查结论 `verdict` 与待审批目标）。参与 Bot 被删除的协作自动归档，不再出现在此列表 |
| `bot.team.history` | `{projectId}` | `{teams, deletedChats}`：已归档协作（`archived:true`，保留各步骤最终摘要）与已删除 Bot/会话记录，供指挥台「历史记录」查看 |
| `bot.team.cancel` | `{teamId}` | 停止后状态 |
| `bot.team.retryStep` | `{teamId, stepIndex}` | 从失败/中断/停止的指定步骤单步重试并继续推进后续阶段 |
| `bot.team.rework` | `{teamId, feedback}` | 在 `completed` 或 `needs_decision` 状态下附带人工意见追加新一轮「开发→审查」 |
| `bot.team.accept` | `{teamId}` | 在 `needs_decision` 状态下接受当前结果，将协作标记为 `completed` 并清空决策提示 |
| `bot.team.pause` | `{teamId}` | 请求暂停工程协作：当前阶段继续执行到结束，之后不再派发下一阶段并进入 `paused` 状态；独立评议模式不支持暂停 |
| `bot.team.resume` | `{teamId}` | 继续已暂停或已请求暂停的协作；若当前阶段已结束，从下一个未开始步骤重新派发并继续后续阶段 |
| `bot.team.note` | `{teamId, text}` | 为进行中或已暂停的协作追加 1–2000 字补充要求（最多 20 条）：保存到 `notes`，纳入后续步骤简报与返工轮次；若当前有步骤正在运行，会同步注入该任务 |
| `bot.team.worktree` | `{teamId, action:"merge"\|"discard"}` | 将隔离 Worktree 改动合并回主分支或丢弃清理 |
| `bot.group.list` | 空 | 群聊摘要列表（成员、最近消息预览、运行状态），按最近活动倒序 |
| `bot.group.create` | `{projectId?, name, memberIds, replyMode?, discussion?}` | 创建群聊：2–8 个在用 Bot 成员；`projectId` 绑定项目时成员须同属该项目，省略或为空表示不绑定项目的纯聊天群聊（任意在用 Bot 可加入，成员隐藏会话不带项目上下文）；`replyMode` 为 `{kind:"all"\|"mentions"}` 或 `{kind:"bot", botId}`，默认 `all`；`discussion` 为 `{enabled, mode, order, rounds}` 讨论设置，`mode` 为 `sequential`（轮流发言，默认）或 `independent`（独立评议：首轮各自独立作答、后续轮次再按顺序讨论），`order` 为成员发言顺序（缺省按成员顺序），`rounds` 为 1–5（默认 1） |
| `bot.group.update` | `{groupId, name?, memberIds?, replyMode?, discussion?}` | 更新群聊名称、成员、回复模式或讨论设置；`discussion` 为 `{enabled, mode?, order, rounds}`，`mode` 为 `sequential`（默认）或 `independent`，`order` 须是当前成员的排列（可省略部分成员，缺省成员按成员顺序补在末尾），`rounds` 为 1–5，开启时至少 2 名成员；成员增删时自动同步顺序（移除离开的成员、新成员追加到末尾）；纯聊天群聊的成员可为任意在用 Bot；移除指定回复 Bot 时自动回退为 `mentions` |
| `bot.group.delete` | `{groupId}` | 删除空闲群聊及其消息与群内隐藏会话 |
| `bot.group.get` | `{groupId}` | `{group, messages}`：群聊详情与消息快照，回复轮次实时叠加任务状态、流式文本与待审批请求 |
| `bot.group.send` | `{groupId, clientMessageId, text, images?, replyTo?, requireApproval?}` | 发送群聊消息并按 @ 提及 / 回复模式触发成员回复，返回带 `turns` 的消息；群聊开启顺序讨论后改为按 `discussion.order` 顺序生成 `rounds × 成员数` 个讨论轮次（带 `discussionRound`、`discussionPosition`、`discussionTotal`，消息带 `discussion:true`），同一时刻只运行一位、前一位结束后自动接续下一位，后一位提示词包含讨论话题与此前所有成员发言；`text` 与 `images` 至少一项非空，图片最多 4 张（每张 ≤3 MiB，存储归属群聊 ID，可经 `image.get` 以 `chatId=groupId` 读取）；`replyTo` 为 `{messageId, turnId?}` 引用原消息或某个 Bot 回复，返回消息带 `quote` 摘要；同一成员上一轮未结束时新轮次排队（`queued`、无 `taskId`），结束后自动接续 |
| `bot.group.discussion` | `{groupId, messageId?, action}` | 控制进行中的群讨论：`action` 为 `pause`（当前成员发言结束后暂停派发下一位）、`resume`（继续派发剩余轮次）或 `end`（立即取消未完成轮次并记录 `discussionOutcome:"ended"` 与结论），返回更新后的消息；省略 `messageId` 时作用于最近一条进行中的讨论 |
| `bot.group.compact` | `{groupId}` | 强制压缩群聊上下文：把尚未压缩的群聊消息提炼为持久化摘要（`compactedSummary`、`compactedBeforeId`、`compactedMessages`、`compactedAt`），后续提示词以 `<compacted_group_context>` 摘要替代已压缩消息原文，群聊界面仍保留完整消息；有 Bot 正在回复时返回 `busy`，没有新的可压缩消息时返回 `invalid_params` |
| `bot.group.retry` | `{groupId, messageId, turnId?, requireApproval?}` | 重新执行消息中失败、已取消或已中断的回复轮次（不传 `turnId` 时重试全部失败轮次），返回更新后的消息 |
| `bot.group.react` | `{groupId, messageId, turnId, reaction}` | 为群聊中某个 Bot 回复设置表情反馈并返回更新后的消息；`reaction` 为空表示取消；非空反馈会写入长期记忆（绑定项目的群聊存项目范围，否则全局） |
| `cli.list` | 空 | `{engines, detected}`，已配置目录与检测到的候选路径 |
| `cli.save` | `{projectId, engine:{id, kind, name, executable, args?}}` | 配置和动态探测出的 `models:[{id,name,reasoningLevels?}]`。相同引擎 ID 刷新目录 |
| `cli.remove` | `{id}` | 移除已保存的本地 CLI，返回剩余引擎列表 |
| `computer.permissions` | `{prompt?}` | 返回 macOS 辅助功能/屏幕录制权限状态及默认受保护应用黑名单（自定义黑名单只追加，默认名单始终生效） |
| `computer.openSettings` | `{kind:"accessibility"\|"screen"}` | 打开 macOS 系统设置对应隐私授权面板 |
| `computer.abort` | 空 | 触发全局急停（`⌘⇧Esc`）、清空实时预览并立即取消所有活跃任务与协作 |
| `computer.preview` | `{since?}` | 返回最近一次桌面/浏览器操控的实时预览状态 `{version, changed, appName?, action?, detail?, updatedAt?, imageBase64?}`（仅存本机内存；`since` 等于当前版本时 `changed:false` 且不重复传输图片） |
| `computer.apps` | 空 | 返回本机常见应用目录扫描所得的应用名称列表 `{apps}`，供「禁止操作的应用」选择器使用 |

协作状态为 `investigating`、`implementing`、`reviewing`、`deliberating`、`paused`、`needs_decision`、`completed`、`failed`、`cancelled` 或 `interrupted`。每条记录包含 `steps`，其中已派发步骤有 `taskId`；步骤带 `usage`（该步骤任务 token 消耗与上下文峰值），协作整体带 `usage`（各步骤输入/输出/总 token 与请求轮次相加、上下文峰值取最大）、`notes`（进行中追加的补充要求）、`paused`（是否已请求/处于暂停）、`outcome` 与 `conclusion`（结束结论摘要）。指挥官（审查者）在回复末尾输出「结论：需返工」时会在 `maxRework`（默认 2，可设为 0–10 轮，0 表示不自动返工）内自动进入返工闭环，达上限后进入 `needs_decision` 由用户决策（填写意见继续返工，或接受当前结果收尾）；审查通过时 `outcome` 为 `passed`，`conclusion` 汇总「指挥官审查通过；改动 N 个文件；返工轮次」；用户接受当前结果时 `outcome` 为 `accepted`。独立评议成员需在回复末尾附带 ```team_stance 代码块声明结构化立场（`kind` 为 `propose`/`agree`/`disagree`/`abstain`，可带 `proposal`/`proposalId`/`summary`），解析后从可见正文中移除并记录在步骤 `stance` 字段；缺失或格式不合法视为无立场、绝不当作同意；全员提出或同意同一提案时 `outcome` 为 `consensus`，否则为 `different_views`，`conclusion` 汇总各成员最后立场（`提议 P1 — 摘要` / `未表态` 等）。协作简报会把调查报告、实现报告、审查意见、人工返工意见与用户补充要求分别包裹在 `<investigation_report>`、`<implementer_report>`、`<review_report>`、`<user_rework_feedback>`、`<user_notes>` 引用块中，并转义报告内容里可能伪造边界标签或 `team_stance` 围栏的文本；补充要求会在后续步骤与返工轮次继续带入。协作因中断、失败或停止而停留在未完成步骤时，直接给该步骤负责的 Bot 发消息会自动接回该步骤继续执行并推进后续阶段（消息文本并入步骤简报）。普通项目会话存在可用 Bot 时，引擎自动暴露 `delegate_bot` 工具供动态委派；委派任务以 `<delegated_task>` 引用块下发，返回结果附带被委派任务的 `usage`。进入 Bot 会话后用既有任务接口订阅或审批。同一项目可同时运行多条协作：每条须使用互不重叠的 Bot（执行中与暂停中的协作均占用其参战 Bot，复用返回 `busy`），工程流水线在项目已有其他执行中/暂停的工程协作时必须开启 `useWorktree`，为每条协作创建独立 Git Worktree 与分支，所有 Worktree 创建、合并与清理串行执行，避免并发改写仓库元数据；完成后可分别合并回主分支或丢弃，多条分支的改动需在主分支上兼容（冲突时返回 `git_error` 且保留 Worktree 供重试或丢弃）；只读独立评议可不受 Worktree 限制并行执行。删除 Bot（`chat.delete`）时，引用它的协作自动归档（`archived:true`、`archivedAt`）并从主屏实时协作条与 `bot.team.list` 移除，归档前会保存各步骤最终摘要与用量；已删除会话记入 `deletedChats`。归档协作只读，不可返工、重试或接受结果，仍可合并或丢弃尚未处理的隔离 Worktree。

多 Bot 群聊（`bot.group.*`）中，多个 Bot 共用一个聊天室并共享上下文。每条用户消息会按 `@成员名` / `@everyone` 显式提及优先路由；未提及时按群聊 `replyMode` 决定所有成员、指定成员或无人回复。每个成员在群内使用独立隐藏会话执行任务，提示词包含群名、成员、此前的用户消息与 Bot 回复（`<quoted_room_history>`）以及最新用户消息；历史上下文不做改写式摘要：只保留最近 8 条群聊消息原文滑窗（单条极端长文最多 800 字并标注截断，窗口总预算 4800 字，超出时从最旧消息起省略并注明条数）；更早消息不写入上下文（界面仍可回看），但更早消息中的用户原话会逐字锚定保留（`<earlier_user_messages>`，单条 300 字、总预算 2400 字，并明确要求不得改写）；图片仅记录数量，当前用户消息截断 4000 字；引用消息会在提示词中标注引用对象与摘要。未绑定项目的纯聊天群聊轮次不加载工具定义（`DisableTools`，不注入工具、不连接外部 MCP，并精简系统提示），绑定项目的群聊仍保留工具。Bot 之间的接话链：A 在回复中 @ B 时生成 `B` 的轮次（`mentionedBy` 记录提问者、`mentionedById` 记录提问 Bot ID，界面显示「A 向 B 提问」）；B 回答完毕会自动生成 A 的跟进轮次（`readFrom` 记录被阅读者、`readFromTurnId` 记录来源轮次，界面显示「A 已读 B 的回复」）。只触发尚未参与本消息的成员，Bot 接话支持指令语义：回复中用 `@成员名` 或 `[提问]/[ask] @成员名` 会唤醒对方（对方回复后触发提问者「已读」跟进）；`[告知]/[FYI] @成员名` 只告知不唤醒；整条回复以 `[进度]/[progress]` 开头时只报进度、不唤醒任何成员；接话限流为同一对成员最多 3 次、单条消息最多 12 次，超过时消息带 `pausedAfter` 并停止继续接话，用户回复可继续讨论。此外可调用 `bot.group.compact`（对应群聊头部「压缩上下文」按钮）强制执行一次上下文压缩：把尚未压缩的群聊消息提炼为持久化摘要（用户诉求节选、各成员最近一次有效观点与最近讨论结论，总预算 1600 字，包含上一次压缩摘要），后续提示词用 `<compacted_group_context>` 提供摘要并跳过已被覆盖的消息原文；群聊界面仍保留全部消息可回看，有新消息后可再次压缩并累计覆盖条数；Bot 回复进行中拒绝压缩。所有引用到提示词的历史文本、讨论发言、提案与摘要都会转义可能伪造 `<quoted_room_history>`、`<compacted_group_context>`、`<discussion_so_far>` 等区块边界的标签与围栏，避免聊天内容被当成新的指令块。回复进行中仍可继续发送消息，每个成员按消息先后顺序逐条回复（未轮到的轮次保持排队）。群聊轮次带 `reaction` 字段记录用户对这条回复的表情反馈。群聊可在 `bot.group.create` / `bot.group.update` 中开启讨论（`discussion:{enabled, mode, order, rounds}`）：`mode` 为 `sequential` 时每条用户消息按自定义发言顺序依次触发成员（默认 1 轮、最多 5 轮），`mode` 为 `independent` 时第 1 轮所有成员同时独立作答且互相看不到对方回答，第 2 轮起按顺序讨论；每位成员在提示词中看到讨论轮次、位次、用户问题与此前发言（`<discussion_topic>`、`<discussion_so_far>`，后者保留当前轮原文，总预算 7200 字）与已有提案/立场汇总（`<discussion_positions>`）；期间不触发 Bot 之间基于 @ 的自动接话。讨论成员需在回复末尾附带 ```group_stance 代码块声明结构化立场（propose/agree/disagree/abstain + proposalId/proposal/summary），解析成功后从可见正文中移除并记录在各轮次 `stance` 字段；缺失或格式不合法的立场视为无立场、绝不当作同意；当所有成员都明确同意同一个已有提案时自动达成共识（`discussionOutcome:"consensus"`），提前结束并把剩余排队轮次标记为 `skipped`，否则全部轮次结束后记录 `different_views` 与各成员最后立场摘要；`conclusion` 保存结论文本。`bot.group.discussion` 可暂停、继续或结束讨论，暂停期间当前发言结束后不再派发下一位（`discussionPaused`）；用户停止正在发言的轮次时其余排队轮次一并标记为 `cancelled`（错误「讨论已停止」）。删除 Bot 会将其移出群聊（并同步从讨论顺序中移除）与归档其群内隐藏会话。

`cli.save` 在项目工作目录启动程序，读取目录后才保存配置。支持 `codex`（自动追加 `app-server`）、`pi`（自动追加 `--mode rpc --no-session`）和 `acp`（例如 `executable:"opencode", args:["acp"]`）。普通会话仍使用 API 模型。CLI 模型由 `model.list` 返回，ID 形如 `cli:<引擎 ID>:<产品模型 ID>`，并带 `cliEngineId`。只有支持只读权限的目录项带 `cliCanReview:true`，可用于协作中的指挥官（审查）与协作人员（调查）。

## 群聊 AI 狼人杀

仅未绑定项目的群聊（`projectId` 省略或为空）可用。引擎担任裁判，按 4–9 名群成员自动配置角色并发牌（4 人：1 狼人 + 预言家 + 2 平民；5 人加女巫；6 人：2 狼 + 预言家 + 女巫 + 2 平民；7 人加猎人；8 人：3 狼 + 预言家 + 女巫 + 3 平民；9 人：3 狼 + 预言家 + 女巫 + 猎人 + 3 平民），Bot 按阶段依次调用各自模型完成狼人行动、预言家查验、女巫用药、白天发言、投票与猎人开枪；得分、放逐、平票与胜负全部由确定性规则计算。夜晚行动与内心独白只注入单个 Bot 的提示词，公开记录与白天发言进入共享上下文；未绑定项目群聊复用成员的群内隐藏会话执行任务，不加载工具。

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `bot.werewolf.get` | `{groupId}` | 本群最新一局快照（`status`、`winner`、`phase`、`phaseLabel`、`seats`、`activeSeat`、`waiting`、`lines` 等）；从未开过局返回 `null` |
| `bot.werewolf.start` | `{groupId}` | 开局并返回快照。绑定项目的群聊返回 `invalid_params`，人数不在 4–9 返回 `invalid_params`，已有进行中对局或成员正在回复群聊返回 `busy` |
| `bot.werewolf.stop` | `{groupId}` | 停止进行中的对局并返回快照；没有进行中对局返回 `not_found` |

`status` 为 `running`、`finished`、`cancelled` 或 `failed`；`winner` 为 `good`（好人阵营胜）或 `wolves`（狼人阵营胜）；`lines[].kind` 为 `narration`、`action`、`speech`、`vote` 或 `thought`，`public` 标记是否对全员公开；`thought` 为每回合私有推理草稿，结算后在复盘时间线展示。每群只保留最新一局；重启后挂起的轮次按确定性默认动作继续推进，已结束的对局原样恢复供复盘。删除群聊时若对局进行中返回 `busy`，否则一并清除记录。

## 从失败任务继续

`chat.send.draft` 是编辑器的原稿 `{text, context:{references, goal, quote, planOnly}}`。原稿独立于发给模型的 `text` 保存。文件引用项为 `{name, path, kind}`，`kind` 为 `file` 或 `directory`。客户端调用 `task.retryDraft` 获取原稿和图片 ID，再用 `image.get` 装回输入框。旧记录缺少结构化原稿时，客户端从原消息末尾恢复可识别的文件引用。

用户发送恢复草稿时附带 `retryTaskId`，引擎从同一聊天历史继续。需要保持原任务的项目绑定，切换工作区会返回 `retry_workspace_changed`。引擎在执行命令或写文件前持久化操作记录。恢复时按命令、参数、工作目录识别已记录命令，按实际路径识别写入。跳过的历史操作通过工具步骤展示，其结果不会成为新一轮的文件改动或命令输出。中断前开始但结果未确认的操作保留为待核对状态。旧任务使用已保留的变更、命令及工具步骤摘要判断。

## 手动文件编辑

真实模式报告 `fileEditor:true`。按聊天定位当前项目或本地工作区。通过历史任务打开产物时，同时传入 `taskId` 以定位任务当时的工作区。可编辑普通 UTF-8 文本文件，最大 256 KiB。

| 方法 | 参数 | 成功结果 |
| --- | --- | --- |
| `editor.list` | `{chatId, path?}` | `[{name, kind}]`，`path` 为工作区相对目录 |
| `editor.open` | `{chatId, taskId?, path}` | `{text, revision, undoId?}` |
| `editor.preview` | `{chatId, taskId?, path, revision, text}` | `{diff, added, removed}`，生成保存前差异 |
| `editor.save` | `{chatId, taskId?, path, revision, text}` | 更新后的编辑器文档 |
| `editor.undo` | `{chatId, taskId?, path, undoId}` | 撤销此文件的最近一次手动保存，返回恢复后的文档 |

`path` 在普通浏览时为规范相对路径。通过任务打开时使用任务结果中的 `File.path`。客户端保留 `editor.open` 返回的版本，预览和保存时传回。版本变化时返回 `file_conflict`。手动保存与任务撤销使用同一日志，撤销成功后可以继续撤销更早的手动保存。例：打开后用返回的版本调用 `editor.preview`，预览确认后按相同的参数调用 `editor.save`。

## 提供商、模型与搜索

这组方法由真实引擎版本 0.3 提供。收到 `providerSettings:true` 后可打开设置，即使当前 `chatSend:false`。HTTP 探测在后台执行，等待期间聊天事件照常接收。保存成功后可再次请求 `hello`、`model.list` 和 `model.settings.get` 刷新能力与选中模型。

| 方法 | 参数 | 成功结果 |
| --- | --- | --- |
| `config.get` | 空 | `{providers, search, credentialStorage:"file", environmentModel}` |
| `provider.save` | `{id, name, baseUrl, models, apiKey?, clearApiKey?}` | 最新设置，保存或更新一个提供商 |
| `provider.remove` | `{id}` | 最新设置，移除提供商及已保存的本地密钥 |
| `provider.test` | `{id?, baseUrl?, apiKey?}` | `{ok:true, modelCount, modelIds}`，以 `GET /models` 检查地址与认证，返回的 ID 可直接用于模型选择 |
| `provider.models` | `{id?, baseUrl?, apiKey?}` | `{modelIds}` 拿到建议项，由用户选择后保存自定义能力 |
| `search.settings.set` | `{enabled, provider}` | 最新设置，`provider` 为 `bing` 或 `brave` |

设置列表里的提供商为 `{id, name, baseUrl, models, hasApiKey, needsApiKey?}`。有本地密钥时返回 `hasApiKey:true`。旧档案只保存过钥匙串引用时返回 `needsApiKey:true`，提示重新输入并保存。提供商、模型和密钥统一保存在档案目录的 `models.json`，协议响应仅包含密钥状态。保存时空密钥保留旧值，`clearApiKey:true` 清除密钥。修改服务地址时重新输入或清除密钥。探测未保存的地址可以临时提供密钥，该请求不会保存它。已保存的密钥仅用于相同地址。真实远程地址使用 HTTPS，本机回环可用 HTTP。相关错误是 `credential_error`、`key_required`、`provider_error` 和 `search_config_error`。

启动和保存设置使用本地已选模型，发起 `provider.test` 或 `provider.models` 才查询远端模型列表。一次测试连接的响应例如 `{"ok":true,"modelCount":1,"modelIds":["model-a"]}`。

自定义模型填 `{id, name?, supportsImage, supportsReasoning?, reasoningEffort?, reasoningLevels?, contextWindow?, maxOutputTokens?, useResponsesApi?}`。上下文窗口与最大输出用 token 数填写，0 表示未知；`useResponsesApi:true` 时通过 OpenAI Responses API（`/responses`）通信。推理等级可选空字符串（服务默认）、`none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`，以提供商支持范围为准。请在模型支持的思考强度中配置 `max`，选择后原样发送给提供商。模型选择时使用 `model.list` 返回的 ID。搜索设置跨重启保留，Brave 凭据仍由启动环境注入。

## 上下文与命令结果

`Usage` 为 `{inputTokens, outputTokens, totalTokens, contextTokens, contextWindow?, source, contextSource, rounds, breakdown?}`。`breakdown` 与 `contextSteps[]` 记录每次模型请求的十类上下文估算（`system/skills/injected/tools/user/assistant/reasoning/toolCalls/toolResults/images`），服务商实报总量与分类估算不一致时以前者为准。每个 `contextSteps` 条目还带 `groups[]`（分类条目数、估算 token 与标签/预览明细，超限折叠为「其余 N 项」）、`replied`、`durationMs/waitMs/thinkMs/replyMs` 以及 `compactions/prunes` 事件计数。`context.insights` 汇总该聊天所有任务的逐轮快照（最多返回最近 240 轮）、`totals`（含 `steps/skillLoads/modelReplies/injections/compactions/prunes/userMessages/fileReads/fileWrites` 与 `requestMs/waitMs/thinkMs/replyMs/toolMs/otherMs`）以及工具（含累计 `durationMs`）、改动文件和命令活动。前三项累计每次模型请求的用量，重复发送到模型的上下文也计入。 `contextTokens` 是最近一次模型请求的输入量，`contextWindow` 来自该模型自定义设置。 `source` 为 `reported`、`estimated` 或 `mixed`，`contextSource` 说明最近一次上下文数的来源。任务回看直接读取 `task.result.usage`。

助手消息的 `durationMs` 记录从任务创建到结束的用时，异常退出而无法确认结束时间时省略。打开历史轮次时可通过 `task.result.toolSteps` 读取步骤，参数为 `{id, name, status, at, detail?}`。步骤独立于滚动事件窗口保存。旧档案从仍在事件窗口中的记录恢复，已裁剪的历史步骤无法找回。

`CommandResult` 为 `{command, args?, cwd, purpose?, exitCode, stdout, stderr, durationMs, timedOut, cancelled, truncated}`。模型工具 `run_command` 的参数为 `{command, args?, cwd?, timeoutMs?, purpose?}`。已绑定项目时默认使用项目根目录，无项目时默认使用此聊天在档案目录下的工作区。进程退出、超时或取消时清理该命令进程组。文件工具的撤销覆盖由该工具记录的改动。

## 智能体与桌面工作流扩展

以下示例省略 v1 外层信封。新增的方法沿用现有的错误帧，真实引擎开启设置类方法。存储、文件列表与 Git 操作走异步请求通道。

| 方法 | 参数示例 | 结果和语义 |
| --- | --- | --- |
| `project.paths` | `{"projectId":"p"}` | 相对文件名数组。排除常见构建与依赖目录，单次索引约 4 MiB。 |
| `task.steer` | `{"taskId":"t","text":"保留现有 API"}` | 返回更新后的用户消息，产生 `task.steered`。执行中的模型请求和工具继续，下一次请求追加要求。如果当前回复已是最终回复则再发起一轮。结束后返回 `task_inactive`。 |
| `task.answer` | `{"taskId":"t","questionId":"q","answers":["蓝"]}` | `{"ok":true}`。`ask_user` 依次产生 `approval.required`、`approval.resolved`，之后继续工具循环。请求带 `id/tool/target/options/multiple`，空数组表示跳过。旧问题返回 `not_found`，非法选项返回 `invalid_params`。权限审批仍用 `task.approve`。 |
| `task.undoFile` | `{"taskId":"t","path":"a.go"}` | 返回更新后的 `Result`。`task.undo` 附 `path/status`，对应 `files[].undone=true`。外部修改返回 `undo_conflict`。 |
| `chat.fork` | `{"chatId":"c","taskId":"t","rollback":true}` | 返回新聊天，复制历史至指定轮结束。仅显式勾选时逆序撤销后续轮次可撤销的文件。冲突即停，先前已撤销的轮次保持原状。省略 `taskId` 时沿用整段复制。 |
| `agent.get` 和 `agent.set` | `{"helper":"","fallback":"","servers":[{"name":"demo","command":"/path/to/server","args":[],"enabled":false}],"autoClean":false}` | 获取或整体保存上述配置。模型 ID 使用 `model.list` 的带提供商前缀的 ID。外部服务名唯一。工具从下一任务开始生效，`autoClean` 从下次引擎启动生效。 |
| `git.workspace` | `{"projectId":"p","action":"status"}` | 返回 `branch/branches/changes/diff`。项目尚未纳入 Git 时 `status` 不报错而返回 `notRepository:true`；`action:"init"` 在项目目录初始化 `main` 分支仓库。`stage/unstage` 传 `path`，`suggest` 返回 `suggestion`，`commit` 传 `message`，`switch/merge/worktree` 传 `branch`。`worktree` 返回新项目，`merge` 只快进。其他 Git 失败返回 `git_error`。 |
| `storage.info` 和 `storage.clean` | `{}` | 返回 `os/arch/go/bytes/workspaces/logs/cache/expired/removed`，单位为字节。仅清理当前档案内 30 天前的命令日志、缓存和空工作区目录。 |
| `schedule.save` | `{"jobs":[{"id":"j","name":"每日巡检","projectId":"","time":"09:00","prompt":"检查今日改动","enabled":true,"weekdays":[1,3,5]}]}` | 全量保存，返回任务数组。空项目 ID 使用本地工作区；`weekdays` 为 0（周日）…6（周六），为空表示每天。`schedule.list` 读取；`schedule.due` 在匹配本地时分、星期且当日未执行时领取，记录 `last` 与 `lastAt`，一天一次。 |

`task.result.decisions` 记录交互提问的答复。辅助模型生成标题后发送 `chat.title`。`contextSteps[].cachedTokens` 与 `context.insights.steps[].cachedTokens` 只在提供商报告时出现，零命中和未报告分开处理。

### Bot 工作台、工作流、定时任务与 SSH 扩展

真实引擎在 `projectBots:true` 时提供以下方法；Bot 实时事件通过 `engine:event` 以 `bot.*` 类型推送（流式增量可合并丢弃，审批/完成/错误等控制事件不会静默丢弃）。

| 方法 | 参数与语义 |
| --- | --- |
| `bots.list` / `bots.get` / `bots.create` / `bots.update` / `bots.setAvatar` / `bots.delete` / `agents.list` | Bot 定义（`agentId`、`model`、`grants`、`chatLevel`、`paused` 等）、头像与可用 Agent 目录。 |
| `bots.chats.list` / `bots.chats.create` / `bots.chat.rename` / `bots.chat.archive` / `bots.chat.delete` | Bot 对话管理；主对话（`kind:main`）不可归档或删除，删除会取消运行中的任务并清理消息、图片与工作区。 |
| `bots.files.list`（`dir` 可选）/ `bots.files.read`（`path`） | 列出或读取 Bot 私有工作区（`<档案>/bot-workspaces/<botId>`）内文件；拒绝越界路径、敏感文件与符号链接。 |
| `bot.chat.history` / `bot.chat.send` / `bot.chat.cancel` / `bot.chat.image` / `bot.approval.respond` | 历史与异步流式发送（`bot.chat.delta/tool/done/error/work_result`）；审批决策 `allow`/`deny`，挂起审批 10 分钟超时自动拒绝；`chatLevel=ask` 表示逐次审批。`bots.chat.setModel` 为单个对话指定后续消息使用的模型（空字符串恢复跟随 Bot 默认模型）；本地 CLI Bot 的对话也可切到内置模型（含本机部署的本地模型），引擎按所选模型自动切换执行通道（`cli:*` 走对应 CLI，其余走内置循环）。 |
| `bots.memory.list` / `bots.memory.add` / `bots.memory.delete`、`projects.meta.list` / `projects.meta.upsert` | 记忆条目与项目元数据（图标、分组、脚本、模型覆盖、置顶/归档等）。 |
| `workflows.list/create/update/delete/validate/plan`、`workflows.settings.get/save`、`workflows.tasks.*`、`workflows.approve` | 工作流定义、模型自动规划（同步调用，外壳超时 3 分钟）、任务启动/查询/取消/恢复/人工决策与报告。 |
| `routines.list/upsert/delete/next/run` | 定时任务（cron、间隔、once）；引擎后台每 30 秒调度。`schedule.*` 为旧每日任务接口，客户端已不再轮询 `schedule.due`。 |
| `ssh.servers.*` / `ssh.credentials.*` / `ssh.leases.*` / `ssh.audit.list` | SSH 服务器、凭据（私钥/密码仅保存在资料目录 `ssh-secrets.json`，权限 0600）、租约与审计日志。 |

### 典型请求与响应

```json
{"id":"req-1","method":"task.answer","params":{"taskId":"task_1","questionId":"appr_1","answers":["蓝"]}}
{"type":"response","id":"req-1","result":{"ok":true}}
```
