# 行舟 Xingzhou Agent

本仓库是行舟 Agent 的本地桌面智能体项目骨架，采用 TypeScript、Node.js、Electron + React、SQLite 与 npm workspaces。计划中的调度器默认同时运行 3 个任务，并发数可配置，超出时自动排队。

## 开发入口

- `apps/desktop/`：Electron + React 桌面应用（后续实现）
- `apps/cli/`：命令行入口（后续实现）
- `packages/engine/`：任务执行引擎（后续实现）
- `packages/protocol/`：跨应用共享的请求、返回与事件类型
- `docs/protocol.md`：共享协议 v0 说明

安装依赖后，运行根类型检查。根检查会先构建共享协议声明文件，再通过独立的 TypeScript NodeNext 消费者验证 `@xingzhou/protocol` 的类型导入：

```sh
npm install
npm run typecheck
```

也可单独运行 `npm run build` 生成 `packages/protocol/dist/index.d.ts`，或运行 `npm run verify:protocol` 重复执行协议构建和 NodeNext 消费验证。桌面端、CLI 与引擎可在协议构建后使用 `import type` 从 `@xingzhou/protocol` 导入共享类型。

日常回归用 `npm run check:no-ui`：根类型检查、engine/desktop 构建和纯 Node 测试，不会创建窗口。桌面端的 UI 用例默认在隐藏窗口里跑，不留可见窗口；详见 `AGENTS.md` 与 `apps/desktop/README.md`。

## M0 范围

M0 建立仓库基础配置与桌面端、CLI、引擎之间的共享协议。此阶段定义任务记录、事件流以及任务操作的请求和返回类型，并确保协议包可独立类型检查。前端传输适配、SQLite 存储、UI 和引擎执行逻辑由后续阶段负责。

事件采用递增的任务内 `seq`，调用方使用 `getEvents(afterSeq)` 获取游标之后的事件。终态类型包括完成、失败、取消和中断；具体执行与持久化策略留给实现层。
