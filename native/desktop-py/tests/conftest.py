"""无头 Qt 测试夹具：自动构建 Go 模拟引擎并提供事件循环等待工具。"""

from __future__ import annotations

import os
from pathlib import Path
import struct
import subprocess
import time
import zlib

import pytest
from PySide6.QtWidgets import QApplication

# 默认强制使用 offscreen 平台，防止自动化测试弹窗。
os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")


@pytest.fixture(scope="session")
def qapp() -> QApplication:
    app = QApplication.instance()
    if app is None:
        app = QApplication([])
    return app  # type: ignore[return-value]


@pytest.fixture(scope="session")
def mock_engine_bin(tmp_path_factory: pytest.TempPathFactory) -> str:
    """优先使用外部指定的引擎二进制，否则在临时目录编译最新 Go 模拟引擎。"""
    override = os.environ.get("XINGZHOU_ENGINE_BIN", "").strip()
    if override and Path(override).is_file():
        return str(Path(override).resolve())

    repo_native = Path(__file__).resolve().parents[2]
    go_dir = repo_native / "engine-go"
    out_bin = tmp_path_factory.mktemp("xingzhou-engine") / "xingzhou-engine"

    env = dict(os.environ)
    env["PATH"] = f"/usr/local/go/bin:/opt/homebrew/bin:{env.get('PATH', '')}"
    subprocess.run(
        ["go", "build", "-trimpath", "-o", str(out_bin), "./cmd/engine"],
        cwd=str(go_dir),
        env=env,
        check=True,
    )
    return str(out_bin)


def wait_until(predicate, timeout_s: float = 8.0, step_ms: int = 20) -> None:
    """驱动 Qt 事件循环直到条件成立，超时抛出清晰断言失败。"""
    app = QApplication.instance()
    assert app is not None
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        app.processEvents()
        if predicate():
            return
        time.sleep(step_ms / 1000.0)
    app.processEvents()
    assert predicate(), f"等待条件超时（{timeout_s:.1f}s）"


def make_png_bytes(width: int = 4, height: int = 4) -> bytes:
    """生成最小合法 PNG 字节，用于贴图与附件边界测试。"""

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    raw_scanlines = b"".join(b"\x00" + b"\x20\x80\xff" * width for _ in range(height))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw_scanlines)) + chunk(b"IEND", b"")
