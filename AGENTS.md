# 仓库协作约定

## 默认验证

- 类型检查、构建和纯 Node 测试：`npm run check:no-ui`（= 根 `typecheck`、engine/desktop 构建、engine 与 cli 的 `node --test`），不会启动 Electron。
- 单独入口：`npm run typecheck`、`npm run build --workspace …`、`npm test --workspace @xingzhou/engine|@xingzhou/cli`。

## UI 回归：默认隐藏窗口，不弹窗

- `apps/desktop/test/electron.test.mjs` 与 `test/project-persistence.test.mjs` 会启动真实 Electron（main → preload → renderer）。它们默认以 `show: false` 创建窗口并隐藏 Dock 图标（`XINGZHOU_TEST_HIDDEN=1`，见 `src/main/index.ts`），桌面上不会出现窗口，可以直接运行：
  - `npm run test:e2e --workspace @xingzhou/desktop`
  - `npm run test:e2e:persistence --workspace @xingzhou/desktop`
- 用例名带 `[hidden window]` 表示当前是隐藏模式；夹具会断言 `window.isVisible() === false`，隐藏失效时立即关窗并报错。
- 只有需要人工看界面时才用 `XINGZHOU_VISIBLE_UI=1`，这会真的弹窗，必须先征得用户同意；不要为了“确认一下”反复打开。
- 不要用 `npm start --workspace @xingzhou/desktop` 做自动化验证；它只用于用户主动要求查看界面，用完即关。
