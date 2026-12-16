"""构建原生 macOS 行舟 .app（PyInstaller + 内置 Go 引擎二进制）。

用法（在仓库根目录执行）：
    native/desktop-py/.venv/bin/python native/desktop-py/scripts/package_macos.py --smoke-test
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import plistlib
import shutil
import stat
import subprocess
import sys
import tempfile
import time

APP_NAME = "行舟"
BUNDLE_ID = "com.xingzhou.desktop"
APP_VERSION = "0.1.0"

# 排除桌面端不使用的重型 Qt 模块，缩小 .app 体积并加快冷启动。
EXCLUDED_QT_MODULES = (
    "PySide6.QtWebEngineCore",
    "PySide6.QtWebEngineWidgets",
    "PySide6.QtWebEngineQuick",
    "PySide6.QtQuick",
    "PySide6.QtQuickWidgets",
    "PySide6.QtQml",
    "PySide6.Qt3DCore",
    "PySide6.Qt3DRender",
    "PySide6.QtMultimedia",
    "PySide6.QtMultimediaWidgets",
    "PySide6.QtCharts",
    "PySide6.QtDataVisualization",
    "PySide6.QtBluetooth",
    "PySide6.QtNfc",
    "PySide6.QtPositioning",
    "PySide6.QtSensors",
    "PySide6.QtSerialPort",
    "PySide6.QtSql",
    "PySide6.QtTest",
    "PySide6.QtDesigner",
    "PySide6.QtHelp",
)


def build_go_engine(go_dir: Path, output_path: Path) -> Path:
    """编译当前架构的 Go 引擎二进制（macOS 开启 CGO 以启用系统钥匙串）。"""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env["PATH"] = f"/usr/local/go/bin:/opt/homebrew/bin:{env.get('PATH', '')}"
    if sys.platform == "darwin":
        env["CGO_ENABLED"] = "1"
    subprocess.run(
        ["go", "build", "-trimpath", "-o", str(output_path), "./cmd/engine"],
        cwd=str(go_dir),
        env=env,
        check=True,
    )
    output_path.chmod(output_path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return output_path


def patch_info_plist(app_bundle: Path) -> None:
    """补充 macOS Retina、最低系统版本与中文展示名。"""
    plist_path = app_bundle / "Contents" / "Info.plist"
    if not plist_path.is_file():
        return
    with plist_path.open("rb") as fp:
        info = plistlib.load(fp)
    info["CFBundleDisplayName"] = APP_NAME
    info["CFBundleName"] = APP_NAME
    info["CFBundleIdentifier"] = BUNDLE_ID
    info["CFBundleShortVersionString"] = APP_VERSION
    info["CFBundleVersion"] = APP_VERSION
    info["NSHighResolutionCapable"] = True
    info["LSMinimumSystemVersion"] = "13.0"
    info["NSRequiresAquaSystemAppearance"] = False
    with plist_path.open("wb") as fp:
        plistlib.dump(info, fp)


def run_smoke_test(app_bundle: Path) -> None:
    """对产出的 .app 做无窗口干净档案冒烟校验：引擎握手 + 主程序离线启动。"""
    bundled_engine = app_bundle / "Contents" / "MacOS" / "xingzhou-engine"
    bundled_gui = app_bundle / "Contents" / "MacOS" / APP_NAME
    if not bundled_engine.is_file():
        raise RuntimeError(f"打包产物缺少内置 Go 引擎：{bundled_engine}")
    if not bundled_gui.is_file():
        raise RuntimeError(f"打包产物缺少桌面主可执行文件：{bundled_gui}")

    with tempfile.TemporaryDirectory(prefix="xingzhou-app-smoke-") as tmp:
        profile_dir = Path(tmp) / "clean-profile"
        # 1. 校验内置 Go 引擎在干净目录可正常完成 v1 core 握手
        hello_req = json.dumps({"id": "smoke-1", "method": "hello", "params": {"protocolVersion": 1}}) + "\n"
        proc = subprocess.run(
            [str(bundled_engine), "--mode", "core", "--data-dir", str(profile_dir)],
            input=hello_req.encode("utf-8"),
            capture_output=True,
            timeout=10,
            check=True,
        )
        first_line = proc.stdout.decode("utf-8").splitlines()[0]
        frame = json.loads(first_line)
        result = frame.get("result") or {}
        if result.get("protocolVersion") != 1 or result.get("mode") != "core":
            raise RuntimeError(f"内置 Go 引擎握手结果异常：{frame}")

        # 2. 以 offscreen 模式启动打包后的 .app 主进程，校验无缺失依赖并创建 SQLite
        gui_profile = Path(tmp) / "gui-profile"
        gui_env = dict(os.environ)
        gui_env["QT_QPA_PLATFORM"] = "offscreen"
        gui_env["XINGZHOU_DATA_DIR"] = str(gui_profile)
        gui_proc = subprocess.Popen(
            [str(bundled_gui), "--mode", "core", "--data-dir", str(gui_profile)],
            env=gui_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            deadline = time.monotonic() + 8.0
            sqlite_path = gui_profile / "engine.sqlite"
            while time.monotonic() < deadline:
                if gui_proc.poll() is not None:
                    stderr = (gui_proc.stderr.read() if gui_proc.stderr else b"").decode("utf-8", errors="replace")
                    raise RuntimeError(f".app 提前退出（code={gui_proc.returncode}）：{stderr}")
                if sqlite_path.is_file():
                    break
                time.sleep(0.15)
            if not sqlite_path.is_file():
                raise RuntimeError("打包后的 .app 启动超时，未在干净档案目录生成 engine.sqlite。")
        finally:
            gui_proc.terminate()
            try:
                gui_proc.wait(timeout=4)
            except subprocess.TimeoutExpired:
                gui_proc.kill()
                gui_proc.wait(timeout=3)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="打包原生 macOS 行舟 .app")
    parser.add_argument("--output-dir", type=Path, help="输出目录（默认 native/desktop-py/dist）")
    parser.add_argument("--engine-bin", type=Path, help="复用已有 Go 引擎二进制，跳过 go build")
    parser.add_argument("--smoke-test", action="store_true", help="打包后在临时干净档案中执行无窗口冒烟测试")
    args = parser.parse_args(argv)

    desktop_root = Path(__file__).resolve().parents[1]
    native_root = desktop_root.parent
    go_dir = native_root / "engine-go"
    dist_dir = (args.output_dir or (desktop_root / "dist")).resolve()
    work_dir = dist_dir / "_build"
    spec_dir = work_dir / "spec"
    dist_dir.mkdir(parents=True, exist_ok=True)
    work_dir.mkdir(parents=True, exist_ok=True)
    spec_dir.mkdir(parents=True, exist_ok=True)

    if args.engine_bin:
        engine_bin = args.engine_bin.resolve()
        if not engine_bin.is_file():
            raise SystemExit(f"指定的 Go 引擎不存在：{engine_bin}")
    else:
        engine_bin = build_go_engine(go_dir, work_dir / "xingzhou-engine")

    cmd = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--noconfirm",
        "--clean",
        "--onedir",
        "--windowed",
        "--name",
        APP_NAME,
        "--osx-bundle-identifier",
        BUNDLE_ID,
        "--distpath",
        str(dist_dir),
        "--workpath",
        str(work_dir / "pyinstaller"),
        "--specpath",
        str(spec_dir),
        "--paths",
        str(desktop_root / "src"),
        "--add-data",
        f"{desktop_root / 'src' / 'xingzhou_desktop' / 'assets'}:xingzhou_desktop/assets",
    ]
    for module in EXCLUDED_QT_MODULES:
        cmd.extend(["--exclude-module", module])
    cmd.append(str(desktop_root / "scripts" / "launcher.py"))

    pyi_env = dict(os.environ)
    pyi_env.setdefault("PYINSTALLER_CONFIG_DIR", str(work_dir / "pyinstaller-cache"))
    subprocess.run(cmd, cwd=str(desktop_root), env=pyi_env, check=True)

    app_bundle = dist_dir / f"{APP_NAME}.app"
    if not app_bundle.is_dir():
        raise SystemExit(f"未生成预期的 macOS 应用包：{app_bundle}")

    target_engine = app_bundle / "Contents" / "MacOS" / "xingzhou-engine"
    shutil.copy2(engine_bin, target_engine)
    target_engine.chmod(target_engine.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    patch_info_plist(app_bundle)

    # 清理同名裸目录副本，仅保留完整 .app 包。
    raw_dir = dist_dir / APP_NAME
    if raw_dir.is_dir():
        shutil.rmtree(raw_dir)

    print(f"已生成 macOS 应用包：{app_bundle}")
    if args.smoke_test:
        run_smoke_test(app_bundle)
        print("无窗口干净档案冒烟校验通过（内置引擎握手 + SQLite 初始化）。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
