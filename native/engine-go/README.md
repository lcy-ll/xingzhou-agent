# 行舟 Go 引擎骨架

入口位于 `cmd/engine`。从本目录用 Go 1.22 或更新版本构建。骨架仅依赖 Go 标准库。

```sh
mkdir -p dist
go build -trimpath -o dist/xingzhou-engine ./cmd/engine
./dist/xingzhou-engine --mode mock
```

程序从 stdin 等待一行一条的 JSON 请求，stdout 输出响应和事件，stderr 输出进程诊断。在终端启动后没有提示符，第一条请求发 `hello`。GUI 接入命令和完整流程见[反重力对接说明](../contracts/python-handoff.md)。

| 目录 | 职责 |
| --- | --- |
| `cmd/engine` | 选择模式、组装运行器、管理进程生命周期 |
| `internal/ipc` | 版本握手、消息校验、路由、事件订阅与回放 |
| `internal/task` | 内存项目、聊天、图片和任务状态，通过 `Runner` 接入执行 |
| `internal/task/mock.go` | 确定性的回复、搜索、慢任务、错误和模拟产物 |

默认 `--mode core` 从空状态启动，可以验证握手、新聊天和项目选择。显式 `--mode mock` 增加种子历史以及模拟模型、图片、工具结果和撤销。项目路径只在内存中登记。模型、搜索、产物和撤销都用本地模拟数据，工作区文件不会被读写。两种模式的状态随进程退出清空。

在本目录运行 `go test -race ./...` 和 `go vet ./...`。在仓库根运行 `native/verification/check-protocol.sh`，脚本会构建真实子进程并用 Python 标准库验证协议。Go 编译缓存路径按环境配置；若默认缓存目录不可写，可为 `GOCACHE` 指定一个可写的绝对路径。
