"""单条用户消息与助手消息组件，含异步按需图片缩略图与点击预览弹窗。"""

from __future__ import annotations

from typing import Callable

from PySide6.QtCore import QSize, Qt, Signal
from PySide6.QtGui import QPixmap
from PySide6.QtWidgets import (
    QDialog,
    QFrame,
    QHBoxLayout,
    QLabel,
    QPushButton,
    QSizePolicy,
    QVBoxLayout,
    QWidget,
)

from ...engine.protocol import ImageMeta, MessageRecord, TaskResult
from ...theme import TOKENS, format_bytes
from .markdown_view import MarkdownMessageWidget
from .output_chips import OutputChipsBar

ImageLoaderFn = Callable[[str, str, QSize, Callable[[QPixmap | None], None]], None]


class ImagePreviewDialog(QDialog):
    """点击缩略图后按需加载原图的轻量预览窗口。"""

    def __init__(self, title: str, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self.setWindowTitle(title)
        self.resize(760, 560)
        layout = QVBoxLayout(self)
        layout.setContentsMargins(16, 16, 16, 16)
        layout.setSpacing(10)

        self._label = QLabel("正在加载原图…", self)
        self._label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        layout.addWidget(self._label, 1)

        close_btn = QPushButton("关闭", self)
        close_btn.setProperty("variant", "outline")
        close_btn.clicked.connect(self.accept)
        row = QHBoxLayout()
        row.addStretch(1)
        row.addWidget(close_btn)
        layout.addLayout(row)

    def set_pixmap(self, pixmap: QPixmap | None) -> None:
        if pixmap is None or pixmap.isNull():
            self._label.setText("无法加载图片。")
            return
        scaled = pixmap.scaled(
            QSize(720, 480),
            Qt.AspectRatioMode.KeepAspectRatio,
            Qt.TransformationMode.SmoothTransformation,
        )
        self._label.setPixmap(scaled)


class _RemoteImageThumb(QPushButton):
    """单张历史图片缩略图按钮，异步向 Go 引擎按需取图。"""

    def __init__(
        self,
        chat_id: str,
        meta: ImageMeta,
        loader: ImageLoaderFn,
        parent: QWidget | None = None,
    ) -> None:
        super().__init__(parent)
        self._chat_id = chat_id
        self._meta = meta
        self._loader = loader
        self.setFixedSize(112, 84)
        self.setCursor(Qt.CursorShape.PointingHandCursor)
        self.setText("图片")
        self.setToolTip(f"{meta.media_type} · {format_bytes(meta.size_bytes)}（点击放大）")
        self.setStyleSheet(
            f"QPushButton {{ background-color: #1F2E44; border: 1px solid #2F4F78; "
            f"border-radius: 8px; color: {TOKENS.text_secondary}; font-size: 11px; }}"
            f"QPushButton:hover {{ border-color: {TOKENS.accent}; }}"
        )
        self.clicked.connect(self._open_preview)
        self._loader(chat_id, meta.id, QSize(224, 168), self._on_thumb_loaded)

    def _on_thumb_loaded(self, pixmap: QPixmap | None) -> None:
        if pixmap is None or pixmap.isNull():
            self.setText("加载失败")
            return
        scaled = pixmap.scaled(
            self.size(),
            Qt.AspectRatioMode.KeepAspectRatioByExpanding,
            Qt.TransformationMode.SmoothTransformation,
        )
        self.setText("")
        self.setIcon(scaled)
        self.setIconSize(self.size())

    def _open_preview(self) -> None:
        dialog = ImagePreviewDialog(f"图片预览 · {format_bytes(self._meta.size_bytes)}", self.window())
        self._loader(self._chat_id, self._meta.id, QSize(1440, 960), dialog.set_pixmap)
        dialog.exec()


class UserMessageWidget(QWidget):
    """右对齐的 macOS 风格用户消息气泡。"""

    def __init__(
        self,
        chat_id: str,
        message: MessageRecord,
        image_loader: ImageLoaderFn,
        parent: QWidget | None = None,
    ) -> None:
        super().__init__(parent)
        self.message_id = message.id

        outer = QHBoxLayout(self)
        outer.setContentsMargins(0, 2, 0, 2)
        outer.addStretch(1)

        bubble = QFrame(self)
        bubble.setObjectName("UserBubble")
        bubble.setMaximumWidth(560)
        bubble.setSizePolicy(QSizePolicy.Policy.Maximum, QSizePolicy.Policy.Preferred)
        inner = QVBoxLayout(bubble)
        inner.setContentsMargins(13, 9, 13, 9)
        inner.setSpacing(7)

        if message.images:
            img_row = QHBoxLayout()
            img_row.setContentsMargins(0, 0, 0, 0)
            img_row.setSpacing(6)
            for meta in message.images:
                img_row.addWidget(_RemoteImageThumb(chat_id, meta, image_loader, bubble))
            img_row.addStretch(1)
            inner.addLayout(img_row)

        if message.text:
            label = QLabel(message.text, bubble)
            label.setObjectName("UserText")
            label.setWordWrap(True)
            label.setTextInteractionFlags(
                Qt.TextInteractionFlag.TextSelectableByMouse | Qt.TextInteractionFlag.TextSelectableByKeyboard
            )
            inner.addWidget(label)

        outer.addWidget(bubble)


class AssistantMessageWidget(QWidget):
    """左对齐的助手消息容器：Markdown 正文 + 错误提示 + 极简产出条。"""

    file_clicked = Signal(str, str)  # task_id, file_path
    file_open_requested = Signal(str, str)  # task_id, file_path
    file_reveal_requested = Signal(str, str)  # task_id, file_path
    undo_requested = Signal(str)  # task_id

    def __init__(self, message: MessageRecord, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self.message_id = message.id
        self.task_id = message.task_id

        layout = QVBoxLayout(self)
        layout.setContentsMargins(0, 2, 0, 4)
        layout.setSpacing(6)

        self._markdown = MarkdownMessageWidget(message.text, self)
        layout.addWidget(self._markdown)

        self._error_label = QLabel(self)
        self._error_label.setWordWrap(True)
        self._error_label.setStyleSheet(f"color: {TOKENS.red}; font-size: 12.5px;")
        self._error_label.setVisible(False)
        layout.addWidget(self._error_label)

        self._outputs = OutputChipsBar(self)
        self._outputs.file_clicked.connect(self.file_clicked.emit)
        self._outputs.file_open_requested.connect(self.file_open_requested.emit)
        self._outputs.file_reveal_requested.connect(self.file_reveal_requested.emit)
        self._outputs.undo_requested.connect(self.undo_requested.emit)
        layout.addWidget(self._outputs)

    @property
    def markdown_text(self) -> str:
        return self._markdown.raw_text

    def set_text(self, text: str) -> None:
        self._markdown.set_markdown(text)

    def set_error(self, error_text: str | None) -> None:
        if error_text:
            self._error_label.setText(error_text)
            self._error_label.setVisible(True)
        else:
            self._error_label.setVisible(False)

    def set_result(self, result: TaskResult | None) -> None:
        self._outputs.set_result(result)
