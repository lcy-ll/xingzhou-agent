# @xingzhou/engine

本地 Agent 执行引擎（M1）。只依赖 Node.js 内置模块与 `@xingzhou/protocol` 类型，不引入运行时第三方依赖。

## 范围

已实现：

- 本地 Agent 循环：模型 → 工具调用校验 → 执行 → 观察 → 下一轮，直到模型收尾或触达步数上限。
- 流式工具调用：参数以增量下发，流结束后拼装完整、做 JSON 解析与 JSON Schema 校验，校验通过才执行。
- 六项工具：`list_dir`、`search`、`read_lines`、`create_file`、`edit_file`、`run_command`。
- 受控命令：显式授权列表 + 始终禁止列表 + 拒绝正则，不经 shell，支持超时、取消、输出截断与摘要。
- 编辑安全：唯一匹配校验；**先持久化可核验的改前状态再改项目文件**（备份 + 前后指纹 + 记录清单全部落盘后才写），新增文件记录「原本不存在」；写入失败或中断时按实际内容把记录定案为未应用 / 已应用 / 无法确认。文本按无损 UTF-8 严格解码，非法字节拒绝改写，撤销冲突时保留原字节。
- 检查项：任务结束后运行配置的检查命令，产出 `check_result` 事件；必需检查失败会使任务失败。
- 统一 diff：基于改动记录生成，不依赖 git，支持新增/删除/多次编辑的净 diff。
- 撤销：按记录倒序核验改后指纹，匹配才回滚（新增文件则删除）；手工编辑或删除保留用户状态并报冲突，同一文件更早的历史不跨过冲突覆盖，其余文件照常恢复；重复撤销是空操作。
- 协议事件：`status`、`text_delta`、`tool_started`、`tool_result`、`file_changed`、`check_result`、`usage`、`terminal`。
- 两个模型适配器：确定性脚本适配器与单个 OpenAI 兼容 API 适配器。

未实现（按工单留给后续）：

- SQLite 持久化与跨进程事件回放。
- 真实并发多任务调度与 worktree 隔离。
- `replyToTask` / `waiting_input` 交互流程。
- 真实模型密钥联调（适配器与本地 SSE 桩测试已就绪）。

## 构建与测试

```sh
npx tsc -p packages/engine/tsconfig.json          # 构建到 packages/engine/dist
node --test packages/engine/test/*.test.mjs       # 60 项单元/集成测试
node apps/cli/dist/index.js demo                 # 端到端演示（见 apps/cli）
```

`npm test`（在本包目录）等价于先构建再跑测试。

测试覆盖：schema 校验、diff、编辑唯一性与备份、备份失败保持原件、写入失败区分未应用/已应用、撤销冲突与重复撤销、非 UTF-8 原件的拒绝与字节保留（含 BOM / U+FFFD）、进程组清理（含后代不继承管道且忽略 SIGTERM、Promise 返回前后代已退出）、路径越界、命令授权/超时/取消、Agent 循环、参数校验门禁、取消与步数上限、检查失败、OpenAI 兼容适配器（本地 HTTP 桩，无真实密钥）。

## 目录

```
src/
  agent.ts            主循环、事件编排、检查与 diff 汇总
  engine.ts           TaskSession（取消 / 事件 / diff / 撤销）
  events.ts           协议事件总线（taskId + seq + at）
  schema.ts           最小 JSON Schema 子集与校验器
  workspace.ts        项目根内的路径解析与读写保护
  journal.ts          两阶段改动记录（备份/清单落盘 → 写入 → 核验定案）、指纹校验撤销
  diff.ts             行级 LCS 统一 diff
  exec.ts             子进程执行（超时、取消、输出截断与摘要）
  policy.ts           命令授权与禁止规则
  checks.ts           检查项执行
  prompt.ts           系统提示（由工具注册表生成）
  tools/              六项工具、注册表与写前持久化辅助（journaled-write.ts）
  model/scripted.ts   确定性脚本适配器
  model/openai.ts     OpenAI 兼容流式适配器
  demo.ts             临时项目 + 脚本模型的确定性演示
```

## 循环语义

1. 每轮把消息与工具清单交给适配器，`text_delta` 实时转成协议事件。
2. 工具调用按 `index` 拼装 `id`、`name`、`arguments`；只有适配器 `finish` 之后才解析。
3. 参数先 `JSON.parse`，再按工具 `parameters` 校验；失败则发出 `tool_started`（携带原始参数）+ `tool_result` 错误，**不执行工具**，把错误回传给模型。
4. 校验通过才执行；执行结果与错误都回填为 tool 消息。连续 3 次参数校验失败或未知工具，任务以失败结束。
5. 模型不再发起调用即进入收尾：运行检查 → 生成 diff → 发出 `status` 与 `terminal`。
6. 全程响应 `AbortSignal`：取消时终止子进程，终态为 `cancelled`。

## 工具

| 工具 | 作用 | 关键约束 |
| --- | --- | --- |
| `list_dir` | 列出目录结构 | 只读，跳过 `.git`、`node_modules` 等 |
| `search` | 按内容搜索，返回 `文件:行:列` | 只读，可用 `include` 通配、上下文行、正则 |
| `read_lines` | 按行号读取，带行号输出 | 单次行数上限，超出给出 `nextStartLine` |
| `create_file` | 新建文件 | 默认不覆盖；覆盖需 `overwrite: true` |
| `edit_file` | 唯一匹配编辑 | 默认必须唯一；`replaceAll` 才允许批量；写入前备份 |
| `run_command` | 运行已授权命令 | 不经 shell；授权 + 禁止规则；超时/取消/摘要 |

路径一律相对项目根；绝对路径、`..` 越界、指向项目外的符号链接都会被拒绝；`.git` 与 `node_modules` 不可写。

文本工具只在文件可无损解码为 UTF-8 时工作：非法字节返回 `invalid_utf8` 并保持原字节不变（不会用 U+FFFD 替换后写回）；合法的 U+FFFD 与 UTF-8 BOM 按原字节保留。

## 命令授权

`CommandPolicy` 由任务启动时的 `authorization` 决定：

```ts
{ allowedCommands: ["node", "npm"], deniedPatterns: ["danger"], maxTimeoutMs: 15_000, allowOutsideProjectPaths: false }
```

- 未提供授权时 `run_command` 直接拒绝（`command_not_authorized`），不会退回默认放行。
- 始终禁止：`sudo`、`rm`、`chmod`、`kill` 等。
- 默认拒绝正则：`git push/commit/reset/checkout/...`、`npm install/publish/...`、`curl/wget/ssh`、`node -e`。
- 参数中的绝对路径默认拒绝；`..` 逃逸会被解析后检查。
- 子进程只继承最小环境变量（`PATH`、`HOME`、`LANG` 等），不透传密钥。

检查项来自用户显式配置，即使未给模型授权命令，也把检查项自身的命令视为已授权。

## 检查、diff 与撤销

```ts
checks: [{ name: "unit-tests", command: "node", args: ["test/check.mjs"], required: true }]
```

- 每项检查产生 `check_result` 事件（含退出码、耗时、输出摘要）。
- `required` 检查失败 → 任务 `failed`，原因写入 `terminal.error`。
- diff 来自 `FileJournal`：记录每次写入的 before/after，同一文件取最初 before 与最终 after。
- 原内容备份默认写到 `<os.tmpdir()>/xingzhou/<taskId>/backup/`，可用 `artifactsDir` 覆盖。
- `result.undo()` 或 `TaskSession.undo()` 返回实际恢复的路径；`undoDetailed()` 额外返回冲突明细，`lastUndo` 保留最近一次报告。SQLite 接入后这一步会改为跨进程读记录。

### 写入顺序与记录状态

每次 `create_file` / `edit_file` 分两步：

1. `journal.prepare`：把改前内容写入备份目录（`fsync` 后回读比对指纹）、把记录（改前/改后哈希、字节数、`beforeExists`、`state: "pending"`）原子写入 `backup/journal.json`。任一步失败即放弃修改，项目文件保持原样（`journal_failed`）。新增文件以 `beforeExists: false` + `beforeHash: null` 记录"原本不存在"。
2. 写入项目文件后 `journal.settle`：按当前文件内容核验，定案为
   - `applied`：内容等于改后指纹（即使写入调用抛错，只要内容已落地也算已应用）；
   - `not_applied`：内容仍等于改前指纹；
   - `unknown`：两者都不是（例如被外部并发改动），撤销时不会被自动覆盖。

中断留下的 `pending` 记录在撤销时先补一次核验，因此不会把"没写进去"的记录当成已应用，也不会丢掉"已经写进去"的记录。

### 撤销的冲突语义

倒序逐条校验当前文件的改后指纹：
- 指纹相符 → 回滚到改前内容（新增文件则删除），备份内容也会与记录的改前指纹比对；
- 指纹不符、读不到或当前内容不是可无损解码的 UTF-8 → 记 `conflict`，原样保留用户字节，`reason` 说明是手动修改、删除、重建还是非 UTF-8；
- 同一文件一旦冲突，其更早的记录标为 `blocked` 并跳过，**不跨过冲突覆盖**；
- 其他文件继续正常恢复；`restored` 去重后返回。

重复撤销不会二次回滚：已 `undone` / `conflict` / `blocked` / `not_applied` 的记录直接跳过，返回空结果。

### 取消与超时的进程清理

- POSIX（macOS / Linux）：子进程以 `detached: true` 启动成为进程组组长，取消/超时用 `kill(-pid)` 终止整组；先 `SIGTERM`，`graceMs`（默认 500ms）后升级 `SIGKILL`。**直接子进程先退出、后代仍存活时后代也会被清理**。
- **直接子进程的 `exit` / `close` 不能作为"整组后代已退出"的依据**：后代可能不继承 stdout/stderr，导致 `close` 先到；终止后会用 `kill(-pid, 0)` 轮询进程组，确认组内没有成员后才返回（轮询间隔 20ms）。验收点是 Promise 返回时本次启动的后代已经不在运行。
- 直接子进程退出后若后代仍持有 stdout/stderr 管道，`close` 事件可能永远不来：等 `closeGraceMs`（默认 1000ms）后终止该组，并等组内成员消失后结算，避免无限等待。
- 正常退出时若同组后代仍存活，也按 `closeGraceMs` 有界清理后再结算，不把 `close` 当成后代已退出。
- 取消/超时后最多等待 `graceMs + killWaitMs`（默认 500 + 2000ms），到点强制结算，`forced` 标记说明是等待上限触发的收尾；整组终止过会标记 `killedGroup`。
- 清理只发送到本次 spawn 的进程组（`kill(-pid)`），不按进程名做全局匹配，不会波及其他任务。
- Windows：Node 没有进程组信号语义，只终止直接子进程，后代可能残留；`killedGroup` 为 `false`，摘要会注明"仅终止直接子进程"。

## 模型适配器

```ts
interface ModelAdapter {
  readonly id: string;
  stream(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
}
```

- `ScriptedModelAdapter`：按轮次脚本输出文本与工具调用，参数也会分块下发，用于确定性演示和测试。
- `OpenAICompatibleModelAdapter`：`fetch` + SSE，兼容 OpenAI / DeepSeek 等 `/chat/completions` 接口。
  - 配置：`model`、`baseUrl`、`apiKey` 或 `apiKeyEnv`（默认 `XINGZHOU_MODEL_API_KEY`）、`temperature`、`maxOutputTokens`、`timeoutMs`。
  - 映射 `delta.content`、`delta.tool_calls[].function.arguments`、`finish_reason` 与 `usage`。
  - HTTP 错误 → `model_error`；请求/流读取超时 → `timeout`；取消 → `cancelled`。

## 与协议的对应

引擎事件直接使用 `@xingzhou/protocol` 的 `TaskEvent` 判别联合，`seq` 在任务内单调递增。`TaskSession` 提供 `getEvents(afterSeq)`、取消、`getDiff()` 与 `undo()`，形状与协议 `TaskProtocol` 的子集一致；持久化与传输层留给后续工单。

## 依赖说明

`packages/engine/package.json` 增加了开发依赖 `@types/node`（仅类型）。安装时使用了 `npm install --no-package-lock`，**没有修改根 `package.json` 与 `package-lock.json`**；下次在根目录执行 `npm install`（或 `npm ci` 前先更新锁文件）会按工作区补齐。锁文件更新需要单独批准。
