"""轻量界面外观偏好持久化（仅保存非敏感的字号与列宽，与引擎 SQLite 解耦）。"""

from __future__ import annotations

from dataclasses import asdict, dataclass
import json
import os
from pathlib import Path
import sys


def default_profile_dir() -> Path:
    """返回与 Go 引擎一致的默认资料目录。"""
    env_dir = os.environ.get("XINGZHOU_DATA_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser()
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "行舟 Native"
    return Path.home() / ".xingzhou-native"


@dataclass(frozen=True)
class UiPreferences:
    ui_font_size: int = 13
    content_width: int = 740


class UiPreferencesStore:
    """在资料目录读写 `desktop-ui-prefs.json`，读写失败时静默回退默认值。"""

    def __init__(self, data_dir: str | Path | None = None) -> None:
        base = Path(data_dir).expanduser() if data_dir else default_profile_dir()
        self.path = base / "desktop-ui-prefs.json"

    def load(self) -> UiPreferences:
        if not self.path.is_file():
            return UiPreferences()
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return UiPreferences()
        if not isinstance(raw, dict):
            return UiPreferences()
        font_size = max(11, min(16, int(raw.get("ui_font_size") or 13)))
        width = max(620, min(1080, int(raw.get("content_width") or 740)))
        return UiPreferences(ui_font_size=font_size, content_width=width)

    def save(self, prefs: UiPreferences) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.write_text(json.dumps(asdict(prefs), indent=2), encoding="utf-8")
        except OSError:
            pass
