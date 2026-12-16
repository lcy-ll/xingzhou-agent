# 行舟原生桌面端（Python + PySide6）

原生 macOS 极简风格桌面界面，基于 PySide6（纯 Qt Widgets，无 QtWebEngine），通过 `QProcess` 异步连接 Go 引擎子进程。

## 目录结构

```text
native/desktop-py/
├── pyproject.toml                       # 依赖与 pytest 配置
├── src/xingzhou_desktop/
│   ├── app.py                           # 启动入口、引擎二进制定位与依赖组装
│   ├── theme.py                         # macOS HIG 极简深色配色令牌、SVG 图标与相对时间
│   ├── engine/
│   │   ├── protocol.py                  # 本机协议 v1 数据对象与错误码映射
│   │   ├── client.py                    # QProcess 异步 JSON Lines 管道与超时/断线处理
│   │   └── image_loader.py              # 图片魔数校验与后台 QThreadPool 缩略图解码缓存
│   ├── controllers/
│   │   ├── store.py                     # 集中状态容器、35ms 流式合并刷新与细粒度 Qt 信号
│   │   └── app_controller.py            # 会话、项目、贴图、订阅去重、缺口恢复与撤销编排
│   └── ui/
│       ├── main_window.py               # 三栏主窗口（侧栏 / 对话流 / 按需代码审查抽屉）
│       ├── sidebar/sidebar_panel.py     # QListView + 自绘 Delegate 虚拟化会话侧栏
│       ├── chat/
│       │   ├── markdown_view.py         # markdown-it-py 分块流式渲染 + 独立代码块复制
│       │   ├── turn_nav.py              # 左侧轮次刻度导航与悬停预览
│       │   ├── output_chips.py          # 极简产出条（文件差异芯片、网页来源、撤销）
│       │   ├── message_widget.py        # 用户图文气泡（按需读图）与助手消息容器
│       │   ├── thread_view.py           # 居中对话流、智能跟底与轮次跳转
│       │   └── composer.py              # 项目选择器、剪贴板贴图、IME 安全回车与模型切换
│       └── review/review_drawer.py      # 右侧代码审查抽屉（语法高亮 Diff、来源与撤销）
└── tests/                               # offscreen 单元测试与真实模拟 Go 进程端到端回归
```

## 本地环境准备

```sh
# 1. 构建 Go 模拟引擎二进制（仓库根目录运行）
(cd native/engine-go && mkdir -p dist && go build -trimpath -o dist/xingzhou-engine ./cmd/engine)

# 2. 创建独立 Python 虚拟环境并安装依赖（不动仓库根目录 node_modules）
python3.12 -m venv native/desktop-py/.venv
native/desktop-py/.venv/bin/pip install PySide6 markdown-it-py pytest
```

## 运行与测试

```sh
# 无头回归测试（不弹窗，包含 Markdown/图片单测 + 真实 Go 模拟进程端到端用例）
QT_QPA_PLATFORM=offscreen native/desktop-py/.venv/bin/python -m pytest native/desktop-py

# 本地启动界面联调（连接模拟 Go 引擎）
PYTHONPATH=native/desktop-py/src native/desktop-py/.venv/bin/python -m xingzhou_desktop.app --mode mock
```

可通过环境变量 `XINGZHOU_ENGINE_BIN` 指定自定义 Go 引擎二进制路径，通过 `--mode core` 切换真实核心引擎。
