# 仓库协作约定

Go 与 Python 新版开发先读 [native/AGENTS.md](native/AGENTS.md)，从[架构方案](docs/go-python-migration.md)查看目录、分工和验收项。

## 默认验证

- 类型检查、构建和纯 Node 测试：`npm run check:no-ui`（= 根 `typecheck`、engine/desktop 构建、engine 与 cli 的 `node --test`），不会启动 Electron。
- 单独入口：`npm run typecheck`、`npm run build --workspace …`、`npm test --workspace @xingzhou/engine|@xingzhou/cli`。
- `npm install` / `npm ci` 之后，桌面端的 `start` 和 `test:e2e*` 会先自动补装 Electron 二进制。直接用 `node --test` 跑 `apps/desktop/test/` 下的 Electron 测试也可以：夹具通过 `require('electron')` 取可执行文件，缺二进制时会自动补装（`electron.test.mjs` 的命令场景要执行 `tsc`，直接跑时需保证 `PATH` 里有 `node_modules/.bin`，例如 `PATH="$PWD/node_modules/.bin:$PATH" node --test test/electron.test.mjs`；用 `npm run test:e2e*` 则不用管）。如果仍报「Electron 二进制自动补装失败」，在仓库根运行 `npm run install-electron --workspace @xingzhou/desktop` 后重试，再检查网络与 npm 的 electron 镜像配置；不需要手工运行 `node node_modules/electron/install.js`，也不要改 electron 版本或 lock 文件。

## UI 回归：默认隐藏窗口，不弹窗

- `apps/desktop/test/` 下的 `electron.test.mjs`、`project-persistence.test.mjs`、`file-draft.test.mjs` 会启动真实 Electron（main → preload → renderer）。它们默认以 `show: false` 创建窗口并隐藏 Dock 图标（`XINGZHOU_TEST_HIDDEN=1`，见 `src/main/index.ts`），桌面上不会出现窗口，可以直接运行：
  - `npm run test:e2e --workspace @xingzhou/desktop`
  - `npm run test:e2e:persistence --workspace @xingzhou/desktop`
  - `npm run test:e2e:file-draft --workspace @xingzhou/desktop`（文件编辑器未保存草稿的确认）
- 用例名带 `[hidden window]` 表示当前是隐藏模式；夹具会断言 `window.isVisible() === false`，隐藏失效时立即关窗并报错。
- 只有需要人工看界面时才用 `XINGZHOU_VISIBLE_UI=1`，这会真的弹窗，必须先征得用户同意；不要为了“确认一下”反复打开。
- 不要用 `npm start --workspace @xingzhou/desktop` 做自动化验证；它只用于用户主动要求查看界面，用完即关。

## 依赖与 node_modules：两条硬规则

- **不要绕过 `require` 直接读 `node_modules` 内部文件**（例如 electron 的 `path.txt`、`dist/`）。包自己维护的不变量（按需补装二进制、路径解析、`ELECTRON_OVERRIDE_DIST_PATH` 等环境变量）只有走包的入口才会生效；直接读文件会让这些 invariant 失效（已踩过：夹具直读 electron 的 `path.txt`，二进制缺失时永远不触发自动补装）。
- **禁止在主工作树 `/Users/lcy/code/xingzhou-agent` 跑 `npm install` / `npm ci`**：它的 `node_modules` 被全部 worktree 共享，一次 install 会连带影响所有 worktree（已踩过：主工作树 install 后 electron 的 `path.txt` 与 `dist/` 被删，e2e 与 `npm start` 全部起不来）。需要重装依赖时，在自己的任务 worktree 里做（`npm ci`，或 `npm install --no-audit --no-fund --prefer-offline`）。

## 提交约定

- 每个任务完成、验证通过后**提交一次**，不要攒着，也不要一个任务拆成多次提交。
- 提交信息第一行：`<任务号> <一句话说明>`，空行后写改动文件与验证命令结果。没有任务号的写成 `fix:` / `feat:` / `test:` 前缀。
- 只提交源码、测试、文档；`node_modules/`、`dist/`、`coverage/` 已在 `.gitignore`，不要用 `-f` 强加。
- 不改写别人的提交（不用 `git commit --amend` 动已推送/已验收的提交，不 `rebase` 别人的分支）。
- 基线提交：`6fede4e baseline: 行舟 M1 可运行基线`。新任务从这个点往后排。
