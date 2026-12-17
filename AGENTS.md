# 仓库协作约定

本项目现行架构为 **Go 独立引擎 + Wails（WKWebView）+ React/TypeScript**（旧版 Electron 与 PySide6 已移除）。开发前先读 [native/AGENTS.md](native/AGENTS.md) 与[现行桌面架构和验收状态](docs/native-desktop.md)。

## 默认验证

- 前端类型检查与构建：`npm --prefix native/desktop-wails/frontend run build`
- Go 引擎静态检查与竞态测试：`CGO_ENABLED=1 go -C native/engine-go vet ./... && CGO_ENABLED=1 go -C native/engine-go test -race ./...`
- Wails 外壳测试：`CGO_ENABLED=1 go -C native/desktop-wails test -race ./...`
- 协议与真实引擎回归：
  - `native/verification/check-protocol.sh`
  - `native/verification/check-live-runtime.sh`
- macOS 应用打包与无窗口冒烟校验：`sh native/desktop-wails/scripts/package_macos.sh`（自动执行前端构建、引擎与外壳编译、严格签名及 `--verify-bundle` 空档案重启恢复验证）。

## 窗口与界面约定

- 自动化验证均采用无窗口测试与 `--verify-bundle` 冒烟；不要在未经用户同意的情况下自动 `open .../行舟.app` 弹出可见窗口。
- 前端依赖仅维护在 `native/desktop-wails/frontend/` 内，使用 `npm --prefix native/desktop-wails/frontend ...` 操作。

## 提交约定

- 每个任务完成、验证通过后**提交一次**，不要攒着，也不要一个任务拆成多次提交。
- 提交信息第一行：`<任务号> <一句话说明>` 或 `feat:` / `fix:` / `docs:` / `chore:` / `test:` 前缀，说清做了什么、为什么，尽量不超过 72 个字符。
- 正文可选：只在需要交代背景、影响面或注意事项时写 1～3 行；改动文件和验证结果以 `git show --stat` 与 CI 为准，不再逐个罗列。
- 只提交源码、测试、资源图标与文档；`node_modules/`、`dist/` 等构建产物不纳入版本控制。
- 不改写已推送或他人的提交（不用 `git commit --amend` 或强制 `rebase` 别人的分支）。
