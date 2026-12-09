# 共享协议 v0

`@xingzhou/protocol` 是桌面应用、CLI 与引擎共同使用的 TypeScript 契约。该包只包含类型，不规定传输层、存储实现或运行时验证方式。

## 任务

`TaskRecord` 包含任务标识、项目目录、用户提示、当前状态、工作目录及创建/更新时间。状态为 `queued`、`running`、`waiting_input`、`completed`、`failed`、`cancelled` 或 `interrupted`。

## 事件

`TaskEvent` 以 `taskId` 与任务内单调递增的 `seq` 标识顺序，并带有时间 `at`。其 `type` 是判别字段，决定 `data` 的形状。v0 覆盖状态变化、文本增量、工具开始与结果、文件变更、检查结果、用量和终态事件。消费者可从指定序号之后继续读取。

## 操作

协议定义 `startTask`、`listTasks`、`getTask`、`getEvents(afterSeq)`、`cancelTask`、`getDiff`、`undoTask` 与 `replyToTask` 的请求和返回类型。返回值保持为数据契约；错误映射、认证、IPC/HTTP 传输与存储行为由各自适配层定义。
