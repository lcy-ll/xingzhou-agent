"""PyInstaller macOS .app 打包入口，直接转交桌面端主程序。"""

from __future__ import annotations

import sys

from xingzhou_desktop.app import main

if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
