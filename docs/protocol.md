# 共享协议 v0

`@xingzhou/protocol` 是桌面应用、CLI 与引擎共同使用的 TypeScript 契约。该包只包含类型，不规定传输层、存储实现或运行时验证方式。

## 任务

`TaskRecord` 包含任务标识、项目目录、用户提示、当前状态、工作目录及创建/更新时间。状态为 `queued`、`running`、`waiting_input`、`completed`、`failed`、`cancelled` 或 `interrupted`。

## 事件

`TaskEvent` 以 `taskId` 与任务内单调递增的 `seq` 标识顺序，并带有时间 `at`。其 `type` 是判别字段，决定 `data` 的形状。v0 覆盖状态变化、文本增量、工具开始与结果、文件变更、检查结果、用量和终态事件。消费者可从指定序号之后继续读取。

## 操作

协议定义 `startTask`、`listTasks`、`getTask`、`getEvents(afterSeq)`、`cancelTask`、`getDiff`、`undoTask` 与 `replyToTask` 的请求和返回类型。返回值保持为数据契约；错误映射、认证、IPC/HTTP 传输与存储行为由各自适配层定义。

## 桌面任务历史

真实任务历史保存在主进程内存中。默认跨项目保留 **100 个已结算任务**，按创建先后淘汰最旧的任务。排队、运行、待答复、结算未释放及正在写入式撤销的任务单独保留，释放后重新裁剪。已淘汰任务不再提供详情、diff 或撤销。界面会提示并回到当前项目最近的任务，若没有任务则回到指令输入页。

每个真实任务默认保留 **500 条最近事件**。桌面测试可用正整数环境变量 `XINGZHOU_DESKTOP_TASK_HISTORY_LIMIT` 和 `XINGZHOU_DESKTOP_TASK_EVENT_LIMIT` 缩小窗口。序号从 1 开始，裁剪后继续递增。`afterSeq` 是已读的最后一条序号。可选的 `limit` 限制单页条数，`nextSeq` 是本页最后一条序号，空页则回传请求游标。`hasMore` 为真时可继续读下一页。如果 `afterSeq + 1 < firstAvailableSeq`，中间的事件已经裁剪，响应从仍可读的最早一条开始。

渲染进程只持有当前对话的事件和结果，事件最多保留 500 条。真实任务的结果版本变化时才重新取得 diff 和检查摘要，检查结果即使离开事件窗口仍可查看。演示适配器沿用原来的接口，前端限制演示历史列表，并在收到新事件时更新演示结果。列表轮询仍读取保留窗口内的任务摘要。

真实桌面任务关闭了 `TaskSession.getEvents()` 的额外回放副本，CLI 和其他调用方保留默认行为。此窗口按任务数和事件条数计算，不限制单条事件、diff 或引擎运行中事件总线和模型上下文的字节数。淘汰只释放桌面进程中的引用，不删除磁盘事件日志、引擎产物或撤销备份，也不引入持久化数据库。

专项验证使用临时项目和本地模型，在隐藏的 Electron 窗口中运行。先运行 `npm run check:no-ui`，再运行 `env -u XINGZHOU_VISIBLE_UI XINGZHOU_TEST_HIDDEN=1 node --test apps/desktop/test/task-history.test.cjs`。
