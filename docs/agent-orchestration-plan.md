# 行舟多机器人协作方案

行舟继续使用 Go 引擎、SQLite、Wails 和 React。由 Go 统一管理任务依赖、运行状态、消息、工作目录和产物。模型负责提议拆分、实现与审查，调度器依据实际执行结果决定下一步。普通聊天沿用单机器人链路。首期先完成「调查 → 实现 → 独立验收 → 交付」。

## 阅读范围

| 项目 | 阅读版本 | 源码范围 |
| --- | --- | --- |
| T3 Code | `fdfc053eaf4d` | MCP 委派入口、父子投影、启动配额、结果唤醒与持久化 |
| TaroBird | `46fbffc20f3f` | Superagent 工单、机器人消息、Team work 运行器 |
| Orca | `f882ed9b27bf` | Coordinator、Worker 认领与启动确认、工作树、结果回报与评测 |

用户给的是 TaroBird 中文站。站点仓库存放静态页面，协作代码在应用仓库。Orca 采用面向编码机器人的 `stablyai/orca`。[TaroBird 站点仓库](https://github.com/cloveric/tarobird-site) · [TaroBird 应用仓库](https://github.com/cloveric/tarobird) · [Orca 应用仓库](https://github.com/stablyai/orca)

### T3 Code 的委派和恢复

- 模型通过 MCP 查询可选 Provider、模型和运行模式。委派只传任务简报，服务端把稳定请求 ID 转成命令 ID，创建有明确父会话、父运行和执行节点的子任务。支持异步和短等待。共享目录是默认选项，可显式用父提交创建独立 worktree。[委派契约](https://github.com/pingdotgg/t3code/blob/fdfc053eaf4d34386acff913d70f6c101bf53582/packages/contracts/src/orchestratorMcp.ts#L192) · [委派入口](https://github.com/pingdotgg/t3code/blob/fdfc053eaf4d34386acff913d70f6c101bf53582/apps/server/src/mcp/OrchestratorMcpService.ts#L3303) · [子任务状态创建](https://github.com/pingdotgg/t3code/blob/fdfc053eaf4d34386acff913d70f6c101bf53582/apps/server/src/orchestration-v2/Orchestrator.ts#L11154)
- 区分本轮输出结束、等待后代和结果可交付。结果或待答问题可唤醒父会话，读取结果后标记已交付。命令回执、事件和待执行副作用支持重放与恢复。启动队列按供应商账户和工作目录处理限流，轮转不同父任务。[结果读回](https://github.com/pingdotgg/t3code/blob/fdfc053eaf4d34386acff913d70f6c101bf53582/apps/server/src/mcp/OrchestratorMcpService.ts#L2188) · [问题唤醒](https://github.com/pingdotgg/t3code/blob/fdfc053eaf4d34386acff913d70f6c101bf53582/apps/server/src/orchestration-v2/DelegatedTaskQuestionReactor.ts#L35) · [待执行记录](https://github.com/pingdotgg/t3code/blob/fdfc053eaf4d34386acff913d70f6c101bf53582/apps/server/src/orchestration-v2/EffectOutbox.ts#L285) · [启动调度](https://github.com/pingdotgg/t3code/blob/fdfc053eaf4d34386acff913d70f6c101bf53582/apps/server/src/orchestration-v2/DelegateLaunches.ts#L330)

行舟采用统一适配器和可恢复的父子关系。子任务回传结果和证据引用，父任务醒来后继续，不依赖模型自行轮询。

### TaroBird 的机器人通信与流程

- **工单调度**。Superagent 调度器保存工单及历次尝试，按引擎可用性、授权、并发、额度和设备负载挑选执行方。机器人执行完成时工单可以进入待验收，由用户另行接受。跨机启动不确定时先查源端记录。[工单契约](https://github.com/cloveric/tarobird/blob/46fbffc20f3fed0bac638c809063a10ba2c2f008/src/client-protocol/dispatch.ts#L47) · [节点筛选](https://github.com/cloveric/tarobird/blob/46fbffc20f3fed0bac638c809063a10ba2c2f008/src/hub/dispatch-planner.ts#L66) · [工单结算](https://github.com/cloveric/tarobird/blob/46fbffc20f3fed0bac638c809063a10ba2c2f008/src/hub/dispatch.ts#L2350)
- **机器人收件箱**。消息标记发件方、收件方和请求 ID。重复请求复用已有记录，内容冲突时拒绝。跨机消息核验签名与授权方向。运行中的机器人可收到插话，能力或状态不匹配时转入队列。[消息授权](https://github.com/cloveric/tarobird/blob/46fbffc20f3fed0bac638c809063a10ba2c2f008/src/hub/bot-messages.ts#L453) · [消息去重](https://github.com/cloveric/tarobird/blob/46fbffc20f3fed0bac638c809063a10ba2c2f008/src/hub/bot-messages.ts#L1102) · [跨机签名](https://github.com/cloveric/tarobird/blob/46fbffc20f3fed0bac638c809063a10ba2c2f008/src/hub/bot-message-transport.ts#L68) · [插话回退](https://github.com/cloveric/tarobird/blob/46fbffc20f3fed0bac638c809063a10ba2c2f008/src/hub/bot-message-steering.ts#L19)
- **流程运行器**。Team work 用节点和边组织并行分发、交接、汇合和有上限的审查返工。执行记录包含已交付的边、待运行节点和附件。Hub 有后台运行器，客户端也有独立运行管理，以及待同步结果的本地记录。独立评议模式让不同机器人先各自作答，再汇总意见。[流程设计](https://github.com/cloveric/tarobird/blob/46fbffc20f3fed0bac638c809063a10ba2c2f008/docs/teamwork-design.md#L18) · [Hub 运行器](https://github.com/cloveric/tarobird/blob/46fbffc20f3fed0bac638c809063a10ba2c2f008/src/hub/teamwork-runner.ts#L840) · [客户端运行器](https://github.com/cloveric/tarobird/blob/46fbffc20f3fed0bac638c809063a10ba2c2f008/client/src/teamwork/orchestrator.ts#L1439) · [结果保存](https://github.com/cloveric/tarobird/blob/46fbffc20f3fed0bac638c809063a10ba2c2f008/client/src/teamwork/run-outbox.ts#L39) · [独立评议](https://github.com/cloveric/tarobird/blob/46fbffc20f3fed0bac638c809063a10ba2c2f008/src/hub/group-discussions.ts#L1038)

行舟采用工单、可追踪的消息和独立复核。运行状态归 Go 引擎，界面负责即时展示及编辑流程。

### Orca 的执行隔离和证据

- **调度与放置**。Coordinator 处理收件箱、决策门和依赖已满足的任务。Worker 启动前会认领任务，可进入已有工作区，也可选用新的 Git worktree。实际启动的引擎、工作目录和执行方式都有回执。[Coordinator](https://github.com/stablyai/orca/blob/f882ed9b27bfa6964a90f757d7b186c6e86d9a86/src/main/runtime/orchestration/coordinator/coordinator.ts#L163) · [启动认领](https://github.com/stablyai/orca/blob/f882ed9b27bfa6964a90f757d7b186c6e86d9a86/src/main/runtime/orchestration/db/tasks/task-start-claim.ts#L13) · [工作区放置](https://github.com/stablyai/orca/blob/f882ed9b27bfa6964a90f757d7b186c6e86d9a86/src/main/runtime/rpc/methods/orchestration/worker/start/placement/worker-start-agent-placement.ts#L87)
- **启动、存活与交付**。终端输入写入与实际启动有独立状态，不能确认时保留待核对记录。回报绑定对应 dispatch 和工作进程身份，停止中或已换代的进程不能覆盖当前任务结果。待用户确认的门会阻塞依赖。[启动证据](https://github.com/stablyai/orca/blob/f882ed9b27bfa6964a90f757d7b186c6e86d9a86/src/main/runtime/rpc/methods/orchestration/worker/start/readiness/worker-start-turn-observation.ts#L6) · [回报校验](https://github.com/stablyai/orca/blob/f882ed9b27bfa6964a90f757d7b186c6e86d9a86/src/main/runtime/orchestration/workers/reports/worker-report-admission.ts#L27) · [决策门](https://github.com/stablyai/orca/blob/f882ed9b27bfa6964a90f757d7b186c6e86d9a86/src/main/runtime/orchestration/coordinator/decision-gates/coordinator-decision-gates.ts#L74)
- **评测编排质量**。源码有独立的场景和评分器，检查任务派到了哪个项目、启动调用是否被接受、回复能否对应实际产物。这比只测按钮和协议更贴近行舟现在的问题。[场景](https://github.com/stablyai/orca/blob/f882ed9b27bfa6964a90f757d7b186c6e86d9a86/src/cli/bot-orchestration-eval/bot-orchestration-eval-scenarios.ts#L74) · [评分器](https://github.com/stablyai/orca/blob/f882ed9b27bfa6964a90f757d7b186c6e86d9a86/src/cli/bot-orchestration-eval/bot-orchestration-eval-grading.ts#L53)

行舟让可写工单各有工作区，并分别记录派发、开工、交付和验收。由应用管理工作区和最终集成。

## 推荐架构

```mermaid
flowchart TD
    U[用户描述目标] --> P[主机器人提出任务和验收条件]
    P --> Q[Go 调度器检查依赖与权限]
    Q --> E[只读调查机器人]
    Q --> W[独立工作树中的实现机器人]
    E --> Q
    W --> V[独立验收机器人检查改动和测试证据]
    V --> Q
    Q --> S[SQLite 保存工单、消息、事件和产物]
    S --> D[聊天中的协作卡片]
    D -->|插话、审批、重试或接受| Q
```

### 接入行舟已有代码

| 现有能力 | 拟增加的职责 |
| --- | --- |
| [原生 Go 模型循环](../native/engine-go/internal/live/runner.go)及[只读探索](../native/engine-go/internal/live/subagent.go) | 增加统一执行适配器。现有 API 模型先作为默认实现。主机器人决定拆分时生成结构化任务，调度器负责执行与状态 |
| [任务服务](../native/engine-go/internal/task/runs.go)、[插话与提问](../native/engine-go/internal/task/interaction.go) | 在 `internal/orchestration` 管理协作运行、子任务和尝试。复用聊天、任务和审批卡片，增加子任务来源和结果关联 |
| [SQLite](../native/engine-go/internal/storage/sqlite.go)和[本机协议](../native/contracts/README.md) | 同事务记录状态、事件、待启动或待通知操作。前端按序号补拉；断线后的同一请求 ID 返回同一结果 |
| [Git 工作树](../native/engine-go/internal/workspace/repository.go)、[文件变更和撤销](../native/engine-go/internal/workspace/journal.go) | 把已有手动 worktree 入口拆出可复用服务。每个可写任务绑定基准 SHA、分支和受管目录，结果包括补丁或提交引用 |
| 聊天、用时与审查面板 | 在聊天内增加「协作」卡片和简洁任务列表，显示负责机器人、状态、依赖、待确认问题、文件与测试；详情链接到真实子会话和差异 |

### 最小数据和执行约定

- **协作运行**保存父会话、目标、基准 SHA、方案版本和队列策略。**任务**保存目标、依赖、允许访问的工作区和验收条件。**尝试**保存引擎、会话、工作区、真实启动状态和结果。**消息**保存双方身份、关联问题及幂等 ID。**产物**保存路径、差异或提交引用，以及命令、退出码和输出引用。
- 并行适用于独立调查或写入范围清晰的工单。跨文件联动只委派给一个写入者。首期每个协作运行默认最多两个活跃子任务，按账户和写入目录限流。等待中释放模型请求并发名额，保留任务和工作区占用。普通简短任务由主机器人直接做。
- 首期用模板和成功依赖调度。派发事务绑定 `requestId` 与 `attemptId`，同一尝试同时只有一个执行者。已确认启动的尝试通过原会话接续。依赖失败时标记受阻。待答或待审批时只暂停相关分支，其他独立支线继续。同一接收方一次处理一个消息回合，限定委派层数和返工轮数。
- 区分「已排队、启动中、进行中、待答、待验收、已验收、失败、已取消、启动待核对」。外部引擎只有看到可靠启动事件才标记进行中。超时或崩溃后先恢复已有会话、回执、工作树和产物；按尝试 ID 接收结果，旧尝试迟到时仅留记录。
- 首期只读调查由 Go 白名单工具执行。写入者使用独立 worktree，工作树负责文件版本隔离，命令和外部引擎的访问权限仍由各自执行策略约束。任务批准、命令审批和最终合入保留各自入口。跨机阶段添加方向授权与产物传输策略。
- 结果以证据交付。实现者给出文件、改动和检查记录。验收者单独读取实际差异，运行约定检查，给出通过、失败或返工。通过后在集成工作树验证合并结果，主聊天展示差异。出现冲突保留两份候选，用户决定怎么合。用户现有未提交改动保留在原目录。
- 通用适配器统一提供能力查询、启动、插话、停止、事件和恢复。原生工具和外部 CLI 按实际能力接入。外部引擎的进程、会话与输出索引保持可追踪。用户点名的引擎不可用时在工单显示原因，改用其他引擎遵循用户配置。

## 开发顺序

| 阶段 | 交付 | 验收 |
| --- | --- | --- |
| **1. 本机协作** | Go 持久化调度、父子任务、模板依赖、事件唤醒、提问回原会话、暂停与恢复。主机器人写代码。调查者和验收者使用只读文件工具；验收命令走现有审批，界面标明发起工单 | 两个独立调查可并行，结果各汇总一次。进程重启后能查到原任务。取消后停止派发，等待用户期间独立支线继续 |
| **2. 隔离交付** | 可写工单从指定提交创建独立 worktree，增加检查证据、有限返工和集成预览 | 两个工单不互踩；冲突可见；验收失败只重跑相关工单或验收节点。主目录的在改文件都在 |
| **3. 多引擎和工作流** | 接入有结构化协议的现有 CLI，开放机器人问答、独立评议、可保存流程模板和画布；增加全员/任一汇合、有限返工、队列额度退避 | 各引擎真实启动、停止和接续能单独验证。一个引擎限流时其他支线推进。重开界面能继续查看同一运行 |
| **4. 跨机协作** | 接收方按方向授权，调度考虑目标项目、设备能力、容量和额度。用版本化消息与受控产物交接，支持离线与接回 | 未授权目标拒收；网络重试复用同一派发；离线时有明确状态；迟到结果仍归原尝试 |

首个可验收的模板用「修复分页重复加载」。两个只读机器人分别找触发路径和现有回归测试，主机器人依据它们给出的文件与行号修改，验收者对实际差异和测试结果独立复核。首期前端只需聊天内协作卡片，后续独立工单和画布复用这些状态。实现者的汇报提供调查入口，验收者以用户目标、实际差异和检查输出独立判断。

## 如何判断行舟变强

用同一模型、服务地址、推理等级和仓库基准做对照。A 跑当前单机器人流程，B 跑同模型协作流程，固定可用预算并记录实际消耗。接通外部 CLI 后可增加 C 组，单独观察原生执行器对同名模型的影响。三组用同一套独立测试和差异核对。

| 样本 | 判分 |
| --- | --- |
| 跨模块错误、带既有用户改动的修复、类型迁移、长任务接续 | 真实验收通过率、无关改动、首次交付时长、人工接手次数、总 token 和实际费用 |
| 小范围修复、简单回答 | 仍走单任务；验证额外延迟和成本 |
| 两任务改同一文件、执行进程退出、服务限流、重启、重复投递、停止后迟到 | 重复派发数、错误合入数、恢复后保留的任务数、状态与实际执行是否一致 |

先跑可重复的引擎夹具，随后用真实模型和真实仓库任务复测。以验收通过率与人工返工为主要结果，耗时和费用作为代价记录。

## 源码借鉴方式

采用各项目的调度行为和交互思路，在行舟现有 Go 与 React 架构里独立实现。源码阅读版本中 T3 Code 与 Orca 的仓库主要许可证为 MIT，TaroBird 的主要许可证为 AGPL-3.0-only。[T3 Code 许可证](https://github.com/pingdotgg/t3code/blob/fdfc053eaf4d34386acff913d70f6c101bf53582/LICENSE) · [Orca 许可证](https://github.com/stablyai/orca/blob/f882ed9b27bfa6964a90f757d7b186c6e86d9a86/LICENSE) · [TaroBird 授权说明](https://github.com/cloveric/tarobird/blob/46fbffc20f3fed0bac638c809063a10ba2c2f008/LICENSING.md)
