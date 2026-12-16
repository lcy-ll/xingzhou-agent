"""极简产出条：只在存在实际改动文件、网页来源或可撤销状态时显示。"""

from __future__ import annotations

from PySide6.QtCore import QPoint, Qt, QUrl, Signal
from PySide6.QtGui import QDesktopServices
from PySide6.QtWidgets import QHBoxLayout, QLabel, QMenu, QPushButton, QWidget

from ...engine.protocol import TaskResult
from ...theme import TOKENS, svg_icon


def count_diff_lines(diff: str) -> tuple[int, int]:
    """统计统一差异文本的新增与删除行数。"""
    added = 0
    removed = 0
    for line in diff.splitlines():
        if line.startswith("+++") or line.startswith("---"):
            continue
        if line.startswith("+"):
            added += 1
        elif line.startswith("-"):
            removed += 1
    return added, removed


class OutputChipsBar(QWidget):
    """展示单轮任务产出的文件芯片、网页来源芯片及撤销按钮。"""

    file_clicked = Signal(str, str)  # task_id, file_path
    file_open_requested = Signal(str, str)  # task_id, file_path
    file_reveal_requested = Signal(str, str)  # task_id, file_path
    undo_requested = Signal(str)  # task_id

    def __init__(self, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self._layout = QHBoxLayout(self)
        self._layout.setContentsMargins(0, 4, 0, 0)
        self._layout.setSpacing(6)
        self._result: TaskResult | None = None
        self.setVisible(False)

    def set_result(self, result: TaskResult | None) -> None:
        self._result = result
        while self._layout.count():
            item = self._layout.takeAt(0)
            widget = item.widget()
            if widget is not None:
                widget.deleteLater()

        if result is None or (not result.files and not result.sources and result.undo == "unavailable"):
            self.setVisible(False)
            return

        for file_diff in result.files:
            added, removed = count_diff_lines(file_diff.diff)
            delta = ""
            if added or removed:
                delta = f"  +{added} −{removed}"
            btn = QPushButton(f"{file_diff.path}{delta}", self)
            btn.setProperty("variant", "chip")
            btn.setIcon(svg_icon("file", "#6BB4FF", 13))
            btn.setCursor(Qt.CursorShape.PointingHandCursor)
            btn.setToolTip(f"左键查看 {file_diff.path} 差异，右键本地打开或在 Finder 显示")
            btn.setContextMenuPolicy(Qt.ContextMenuPolicy.CustomContextMenu)
            btn.clicked.connect(
                lambda _checked=False, tid=result.task_id, p=file_diff.path: self.file_clicked.emit(tid, p)
            )
            btn.customContextMenuRequested.connect(
                lambda pos, b=btn, tid=result.task_id, p=file_diff.path: self._open_file_menu(b, pos, tid, p)
            )
            self._layout.addWidget(btn)

        for source in result.sources:
            btn = QPushButton(source.title or source.url, self)
            btn.setProperty("variant", "source-chip")
            btn.setIcon(svg_icon("link", TOKENS.text_secondary, 13))
            btn.setCursor(Qt.CursorShape.PointingHandCursor)
            btn.setToolTip(source.url)
            btn.clicked.connect(lambda _checked=False, url=source.url: self._open_source(url))
            self._layout.addWidget(btn)

        if result.undo == "available":
            undo_btn = QPushButton("撤销改动", self)
            undo_btn.setProperty("variant", "outline")
            undo_btn.setIcon(svg_icon("undo", TOKENS.text_primary, 13))
            undo_btn.setCursor(Qt.CursorShape.PointingHandCursor)
            undo_btn.clicked.connect(lambda _checked=False, tid=result.task_id: self.undo_requested.emit(tid))
            self._layout.addWidget(undo_btn)
        elif result.undo == "undone":
            tag = QLabel("已撤销", self)
            tag.setStyleSheet(f"color: {TOKENS.text_tertiary}; font-size: 11.5px; padding: 0 4px;")
            self._layout.addWidget(tag)

        self._layout.addStretch(1)
        self.setVisible(True)

    def _open_file_menu(self, button: QPushButton, pos: QPoint, task_id: str, file_path: str) -> None:
        menu = QMenu(button)
        menu.addAction("查看差异").triggered.connect(lambda: self.file_clicked.emit(task_id, file_path))
        menu.addAction("本地打开（浏览器 / 默认应用）").triggered.connect(
            lambda: self.file_open_requested.emit(task_id, file_path)
        )
        menu.addAction("在 Finder 中显示").triggered.connect(
            lambda: self.file_reveal_requested.emit(task_id, file_path)
        )
        menu.exec(button.mapToGlobal(pos))

    @staticmethod
    def _open_source(raw_url: str) -> None:
        url = QUrl(raw_url)
        if url.isValid() and url.scheme().lower() in ("http", "https"):
            QDesktopServices.openUrl(url)
