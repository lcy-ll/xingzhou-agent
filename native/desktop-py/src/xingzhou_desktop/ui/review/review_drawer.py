"""右侧代码审查与结果抽屉（ReviewDrawer）。

默认隐藏；点击产出文件芯片或顶栏审查按钮时展开，
使用 QPlainTextEdit + DiffSyntaxHighlighter 流畅展示大文件差异并支持一键撤销。
"""

from __future__ import annotations

from PySide6.QtCore import Qt, QUrl, Signal
from PySide6.QtGui import QColor, QDesktopServices, QSyntaxHighlighter, QTextCharFormat, QTextOption
from PySide6.QtWidgets import (
    QHBoxLayout,
    QLabel,
    QPlainTextEdit,
    QPushButton,
    QVBoxLayout,
    QWidget,
)

from ...engine.protocol import TaskResult
from ...theme import TOKENS, svg_icon


class DiffSyntaxHighlighter(QSyntaxHighlighter):
    """为统一差异文本着色：新增绿、删除红、块头蓝。"""

    def __init__(self, parent) -> None:
        super().__init__(parent)
        self._added = QTextCharFormat()
        self._added.setForeground(QColor("#8CE39D"))
        self._added.setBackground(QColor("#14291B"))

        self._removed = QTextCharFormat()
        self._removed.setForeground(QColor("#FFADA6"))
        self._removed.setBackground(QColor("#2E1718"))

        self._hunk = QTextCharFormat()
        self._hunk.setForeground(QColor("#7FB6FF"))
        self._hunk.setBackground(QColor("#172233"))

        self._meta = QTextCharFormat()
        self._meta.setForeground(QColor(TOKENS.text_secondary))

    def highlightBlock(self, text: str) -> None:
        if text.startswith("@@"):
            self.setFormat(0, len(text), self._hunk)
        elif text.startswith(("+++", "---")):
            self.setFormat(0, len(text), self._meta)
        elif text.startswith("+"):
            self.setFormat(0, len(text), self._added)
        elif text.startswith("-"):
            self.setFormat(0, len(text), self._removed)


class ReviewDrawer(QWidget):
    """展示当前任务的文件差异、网页来源及撤销操作。"""

    undo_requested = Signal(str)  # task_id
    file_open_requested = Signal(str, str)  # task_id, file_path
    file_reveal_requested = Signal(str, str)  # task_id, file_path
    close_requested = Signal()

    def __init__(self, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self.setObjectName("ReviewDrawer")
        self.setMinimumWidth(300)
        self.setMaximumWidth(460)
        self._result: TaskResult | None = None
        self._selected_path: str | None = None

        layout = QVBoxLayout(self)
        layout.setContentsMargins(14, 12, 14, 14)
        layout.setSpacing(10)

        # 顶部标题与操作栏
        head = QHBoxLayout()
        head.setContentsMargins(0, 0, 0, 0)
        title = QLabel("代码审查", self)
        title.setStyleSheet(f"font-size: 13.5px; font-weight: 600; color: {TOKENS.text_primary};")
        head.addWidget(title)
        head.addStretch(1)

        self.undo_btn = QPushButton("撤销改动", self)
        self.undo_btn.setProperty("variant", "outline")
        self.undo_btn.setIcon(svg_icon("undo", TOKENS.text_primary, 13))
        self.undo_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.undo_btn.setVisible(False)
        self.undo_btn.clicked.connect(self._on_undo)
        head.addWidget(self.undo_btn)

        close_btn = QPushButton(self)
        close_btn.setProperty("variant", "ghost")
        close_btn.setIcon(svg_icon("close", TOKENS.text_secondary, 14))
        close_btn.setToolTip("关闭代码审查")
        close_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        close_btn.clicked.connect(self.close_requested.emit)
        head.addWidget(close_btn)
        layout.addLayout(head)

        self._status_label = QLabel(self)
        self._status_label.setStyleSheet(f"color: {TOKENS.text_secondary}; font-size: 12px;")
        self._status_label.setVisible(False)
        layout.addWidget(self._status_label)

        # 文件切换行
        self._file_row = QHBoxLayout()
        self._file_row.setContentsMargins(0, 0, 0, 0)
        self._file_row.setSpacing(6)
        layout.addLayout(self._file_row)

        # 当前文件快捷操作（本地用浏览器/默认应用打开、在 Finder 中显示）
        file_actions = QHBoxLayout()
        file_actions.setContentsMargins(0, 0, 0, 0)
        file_actions.setSpacing(6)
        self.open_local_btn = QPushButton("本地打开", self)
        self.open_local_btn.setProperty("variant", "outline")
        self.open_local_btn.setIcon(svg_icon("link", TOKENS.text_primary, 13))
        self.open_local_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.open_local_btn.setToolTip("使用系统默认应用或浏览器打开当前文件（适合 HTML / SVG / Word）")
        self.open_local_btn.setVisible(False)
        self.open_local_btn.clicked.connect(self._on_open_local)
        file_actions.addWidget(self.open_local_btn)

        self.reveal_finder_btn = QPushButton("在 Finder 中显示", self)
        self.reveal_finder_btn.setProperty("variant", "ghost")
        self.reveal_finder_btn.setIcon(svg_icon("folder", TOKENS.text_secondary, 13))
        self.reveal_finder_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.reveal_finder_btn.setVisible(False)
        self.reveal_finder_btn.clicked.connect(self._on_reveal_finder)
        file_actions.addWidget(self.reveal_finder_btn)
        file_actions.addStretch(1)
        layout.addLayout(file_actions)

        # 差异查看器
        self._diff_editor = QPlainTextEdit(self)
        self._diff_editor.setObjectName("DiffEditor")
        self._diff_editor.setReadOnly(True)
        self._diff_editor.setWordWrapMode(QTextOption.WrapMode.NoWrap)
        self._highlighter = DiffSyntaxHighlighter(self._diff_editor.document())
        layout.addWidget(self._diff_editor, 1)

        self._command_output = QPlainTextEdit(self)
        self._command_output.setReadOnly(True)
        self._command_output.setPlaceholderText("命令输出")
        self._command_output.setMaximumHeight(220)
        self._command_output.setVisible(False)
        layout.addWidget(self._command_output)

        # 来源区域
        self._sources_title = QLabel("网页来源", self)
        self._sources_title.setObjectName("SidebarSectionTitle")
        self._sources_title.setVisible(False)
        layout.addWidget(self._sources_title)

        self._sources_layout = QVBoxLayout()
        self._sources_layout.setContentsMargins(0, 0, 0, 0)
        self._sources_layout.setSpacing(4)
        layout.addLayout(self._sources_layout)

        self.set_result(None)

    def set_result(self, result: TaskResult | None, focus_path: str | None = None) -> None:
        self._result = result
        commands = result.commands if result else ()
        self._command_output.setVisible(bool(commands))
        command_text = []
        for cmd in commands:
            status = "超时" if cmd.timed_out else "已取消" if cmd.cancelled else f"退出码 {cmd.exit_code}"
            header = f"{cmd.command}  ·  {cmd.cwd}  ·  {status}"
            if cmd.purpose:
                header += "\n" + cmd.purpose
            if cmd.truncated:
                header += "\n（输出已裁剪）"
            command_text.append("\n".join(part for part in (header, cmd.stdout, cmd.stderr) if part))
        self._command_output.setPlainText("\n\n".join(command_text))
        while self._file_row.count():
            item = self._file_row.takeAt(0)
            if item.widget():
                item.widget().deleteLater()
        while self._sources_layout.count():
            item = self._sources_layout.takeAt(0)
            if item.widget():
                item.widget().deleteLater()

        if result is None:
            self.undo_btn.setVisible(False)
            self.open_local_btn.setVisible(False)
            self.reveal_finder_btn.setVisible(False)
            self._selected_path = None
            self._status_label.setText("当前会话还没有文件改动或搜索来源。")
            self._status_label.setVisible(True)
            self._diff_editor.setPlainText("")
            self._sources_title.setVisible(False)
            return

        self.undo_btn.setVisible(result.undo == "available")
        has_files = bool(result.files)
        self.open_local_btn.setVisible(has_files)
        self.reveal_finder_btn.setVisible(has_files)
        if result.undo == "undone":
            self._status_label.setText("该任务的文件改动已撤销。")
            self._status_label.setVisible(True)
        elif not result.files:
            self._status_label.setText("本次任务没有文件改动。")
            self._status_label.setVisible(True)
        else:
            self._status_label.setVisible(False)

        if result.files:
            target_path = focus_path or self._selected_path or result.files[0].path
            if not any(f.path == target_path for f in result.files):
                target_path = result.files[0].path
            self._selected_path = target_path
            for f in result.files:
                btn = QPushButton(f.path, self)
                btn.setProperty("variant", "outline" if f.path == target_path else "ghost")
                btn.setCursor(Qt.CursorShape.PointingHandCursor)
                btn.clicked.connect(lambda _checked=False, p=f.path: self.set_result(result, focus_path=p))
                self._file_row.addWidget(btn)
            self._file_row.addStretch(1)
            active_file = next(f for f in result.files if f.path == target_path)
            self._diff_editor.setPlainText(active_file.diff or "（无差异内容）")
        else:
            self._selected_path = None
            self._diff_editor.setPlainText("")

        self._sources_title.setVisible(len(result.sources) > 0)
        for src in result.sources:
            btn = QPushButton(src.title or src.url, self)
            btn.setProperty("variant", "source-chip")
            btn.setIcon(svg_icon("link", TOKENS.text_secondary, 13))
            btn.setCursor(Qt.CursorShape.PointingHandCursor)
            btn.setToolTip(src.url)
            btn.clicked.connect(lambda _checked=False, u=src.url: self._open_url(u))
            self._sources_layout.addWidget(btn)

    def _on_undo(self) -> None:
        if self._result is not None:
            self.undo_requested.emit(self._result.task_id)

    def _on_open_local(self) -> None:
        if self._result is not None and self._selected_path:
            self.file_open_requested.emit(self._result.task_id, self._selected_path)

    def _on_reveal_finder(self) -> None:
        if self._result is not None and self._selected_path:
            self.file_reveal_requested.emit(self._result.task_id, self._selected_path)

    @staticmethod
    def _open_url(raw_url: str) -> None:
        url = QUrl(raw_url)
        if url.isValid() and url.scheme().lower() in ("http", "https"):
            QDesktopServices.openUrl(url)
