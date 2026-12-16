"""行舟原生桌面端启动入口。

按优先级定位 Go 引擎二进制：
1. 命令行 `--engine-bin` 或环境变量 `XINGZHOU_ENGINE_BIN`；
2. 打包后的 macOS `.app` 同目录 `xingzhou-engine`；
3. 仓库开发目录 `native/engine-go/dist/xingzhou-engine`。
"""

from __future__ import annotations

import argparse
import os
from pathlib import Path
import sys

from PySide6.QtWidgets import QApplication

from .controllers.app_controller import AppController
from .controllers.store import AppStore
from .engine.client import EngineClient
from .engine.image_loader import AsyncImageCache
from .theme import build_stylesheet
from .ui.main_window import MainWindow
from .ui_prefs import UiPreferencesStore


def resolve_engine_binary(explicit: str | None = None) -> str:
    """定位 Go 引擎可执行文件绝对路径。"""
    if explicit:
        return str(Path(explicit).expanduser().resolve())
    env_path = os.environ.get("XINGZHOU_ENGINE_BIN", "").strip()
    if env_path:
        return str(Path(env_path).expanduser().resolve())

    # 打包态（PyInstaller）：依次检查 .app/Contents/MacOS 与 Contents/Resources/bin
    if getattr(sys, "frozen", False):
        exe_dir = Path(sys.executable).resolve().parent
        for candidate in (
            exe_dir / "xingzhou-engine",
            exe_dir.parent / "Resources" / "bin" / "xingzhou-engine",
        ):
            if candidate.exists():
                return str(candidate)
        meipass = getattr(sys, "_MEIPASS", None)
        if meipass:
            packed = Path(meipass) / "xingzhou-engine"
            if packed.exists():
                return str(packed)

    # 开发态：沿源码目录向上找到 native/engine-go/dist/xingzhou-engine
    repo_native = Path(__file__).resolve().parents[3]
    dev_bin = repo_native / "engine-go" / "dist" / "xingzhou-engine"
    return str(dev_bin)


def build_application(
    engine_bin: str,
    mode: str = "core",
    data_dir: str | None = None,
    extra_env: dict[str, str | None] | None = None,
) -> tuple[EngineClient, AppStore, AppController, MainWindow]:
    """集中组装依赖，便于桌面启动和无头自动化测试复用同一装配逻辑。"""
    client = EngineClient(binary_path=engine_bin, mode=mode, data_dir=data_dir, extra_env=extra_env)
    store = AppStore()
    image_cache = AsyncImageCache()
    controller = AppController(client=client, store=store, image_cache=image_cache)
    ui_prefs_store = None if (mode == "mock" and data_dir is None) else UiPreferencesStore(data_dir=data_dir)
    window = MainWindow(store=store, controller=controller, ui_prefs_store=ui_prefs_store)
    return client, store, controller, window


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="行舟原生 macOS 桌面端（PySide6）")
    parser.add_argument("--engine-bin", help="Go 引擎二进制绝对路径")
    parser.add_argument(
        "--mode",
        choices=("mock", "core", "live"),
        default=os.environ.get("XINGZHOU_ENGINE_MODE", "core"),
        help="引擎运行模式（默认 core 真实模式，mock 为模拟模式）",
    )
    parser.add_argument(
        "--data-dir",
        default=os.environ.get("XINGZHOU_DATA_DIR") or None,
        help="指定独立 SQLite 资料目录（默认 ~/Library/Application Support/行舟 Native）",
    )
    args = parser.parse_args(argv)

    app = QApplication(sys.argv)
    app.setApplicationName("行舟")
    app.setOrganizationName("Xingzhou")
    app.setStyleSheet(build_stylesheet())

    engine_bin = resolve_engine_binary(args.engine_bin)
    _client, _store, controller, window = build_application(
        engine_bin=engine_bin,
        mode=args.mode,
        data_dir=args.data_dir,
    )
    window.show()
    controller.start()
    return app.exec()


if __name__ == "__main__":
    raise SystemExit(main())
