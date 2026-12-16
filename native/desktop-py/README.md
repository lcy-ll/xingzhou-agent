# 行舟原生 macOS 桌面端（Python + PySide6）

纯 Qt Widgets 原生桌面界面（不引入 `QtWebEngine`），通过 `QProcess` 异步连接 Go 引擎（`native/engine-go`），完整遵循 [本机协议 v1](../contracts/README.md) 与 [新版开发约定](../AGENTS.md)。

## 目录分层

```text
native/desktop-py/
├── scripts/
│   ├── launcher.py           # PyInstaller 打包入口
│   └── package_macos.py      # macOS .app 一键构建与无窗口干净档案冒烟校验
├── src/xingzhou_desktop/
│   ├── engine/               # Go 子进程通信、协议对象、图片校验与后台缩略图缓存
│   ├── controllers/          # AppStore 单向状态流（35ms 节流）与 AppController 业务编排
│   ├── ui/
│   │   ├── sidebar/          # Model/View 虚拟化会话侧栏 + 左下角设置入口
│   │   ├── chat/             # Markdown 分块流式渲染、轮次导航、用量环形浮层、IME 安全输入框
│   │   ├── review/           # 右侧文件差异审查、命令输出与撤销抽屉
│   │   ├── provider_settings.py  # 模型提供商（钥匙串）、联网搜索与常规显示设置弹窗
│   │   └── main_window.py    # 原生 macOS 极简三栏主窗口
│   ├── theme.py              # Apple HIG 深色配色、2x SVG 图标与 QSS
│   └── app.py                # 入口与引擎二进制定位
└── tests/                    # 无头（offscreen）单元测试、mock 与 core 真实引擎回归
```

## 环境准备

在 `native/desktop-py/` 下建立独立虚拟环境（不改动仓库根的 `node_modules`）：

```sh
python3 -m venv native/desktop-py/.venv
native/desktop-py/.venv/bin/pip install -e "native/desktop-py[dev,packaging]"
```

编译 Go 引擎：

```sh
(cd native/engine-go && mkdir -p dist && go build -trimpath -o dist/xingzhou-engine ./cmd/engine)
```

## 自动化测试（无窗口，不弹窗）

```sh
QT_QPA_PLATFORM=offscreen native/desktop-py/.venv/bin/python -m pytest native/desktop-py -v
```

测试涵盖：
- `test_markdown_and_images.py`：Markdown 分块冻结、图片魔数校验、剪贴板贴图、IME 安全回车
- `test_desktop_e2e.py`：真实 `QProcess` 拉起 `--mode mock` 模拟引擎全链路回归
- `test_provider_settings.py`：提供商配置、钥匙串状态与用量浮层联动
- `test_live_desktop_e2e.py`：真实 `--mode core` 引擎（SQLite 持久化、实时上下文用量、真实文件写入与撤销冲突、强杀 `interrupted` 恢复、外观设置）

## 本地启动桌面界面

真实核心模式（默认，SQLite 持久化 + 设置弹窗配置模型/钥匙串）：

```sh
PYTHONPATH=native/desktop-py/src native/desktop-py/.venv/bin/python -m xingzhou_desktop --mode core
```

模拟联调模式（内存态，含 5 类内置场景）：

```sh
PYTHONPATH=native/desktop-py/src native/desktop-py/.venv/bin/python -m xingzhou_desktop --mode mock
```

## macOS `.app` 打包与冒烟校验

```sh
native/desktop-py/.venv/bin/python native/desktop-py/scripts/package_macos.py --smoke-test
```

默认产出 `native/desktop-py/dist/行舟.app`（内置当前架构 `xingzhou-engine` 二进制，排除未使用的 `QtWebEngine`/`QtQuick`/`Qt3D` 模块）。`--smoke-test` 会在临时干净档案目录中无窗口验证内置引擎握手与 `.app` 离线启动初始化 SQLite。
