"""底部悬浮输入区（ComposerWidget）。

职责：
1. 项目选择器（选已有项目、打开原生目录选择框新增项目、清除项目）；
2. 拦截 macOS 剪贴板粘贴（支持 Finder 复制的图片文件原字节与系统截屏内存图），本地预览与移除；
3. 中文输入法（IME）安全回车：拼音选字时不误发送，Enter 发送、Shift+Enter 换行；
4. 模型选择器（标识视觉/纯文本模型）、模拟场景选择（仅 mock 模式可见）及发送/停止按钮。
"""

from __future__ import annotations

from pathlib import Path
import uuid

from PySide6.QtCore import QMimeData, QSize, Qt, Signal
from PySide6.QtGui import QFontMetricsF, QImage, QInputMethodEvent, QKeyEvent, QPixmap
from PySide6.QtWidgets import (
    QComboBox,
    QFileDialog,
    QFrame,
    QHBoxLayout,
    QLabel,
    QMenu,
    QPlainTextEdit,
    QPushButton,
    QVBoxLayout,
    QWidget,
)

from ...engine.image_loader import (
    AsyncImageCache,
    encode_qimage_png,
    read_image_file,
    validate_image_bytes,
)
from ...engine.protocol import ImageAttachment, ModelInfo, ProjectRecord
from ...theme import TOKENS, format_bytes, svg_icon

MOCK_SCENARIOS: tuple[tuple[str, str], ...] = (
    ("reply", "默认回复"),
    ("search", "联网搜索"),
    ("artifact", "文件改动与撤销"),
    ("slow", "慢响应（测取消/忙碌）"),
    ("failure", "模拟失败"),
)

REASONING_TIERS: tuple[tuple[str, str], ...] = (
    ("", "默认"),
    ("none", "无"),
    ("minimal", "最少"),
    ("low", "低"),
    ("medium", "中"),
    ("high", "高"),
    ("xhigh", "极致"),
)


class ComposerTextEdit(QPlainTextEdit):
    """支持剪贴板图片拦截、IME 安全回车与自动增高的输入框。"""

    send_triggered = Signal()
    image_pasted = Signal(object)  # ImageAttachment
    paste_error = Signal(str)

    def __init__(self, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self.setObjectName("ComposerInput")
        self.setPlaceholderText("输入消息，可直接粘贴截图或拖入图片…")
        self.setVerticalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAsNeeded)
        self.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        self._max_image_bytes = 3 * 1024 * 1024
        self._ime_preedit = ""
        self.document().contentsChanged.connect(self._adjust_height)
        self._adjust_height()

    def set_max_image_bytes(self, value: int) -> None:
        self._max_image_bytes = value

    def inputMethodEvent(self, event: QInputMethodEvent) -> None:
        self._ime_preedit = event.preeditString()
        super().inputMethodEvent(event)

    def keyPressEvent(self, event: QKeyEvent) -> None:
        if event.key() in (Qt.Key.Key_Return, Qt.Key.Key_Enter):
            # 中文输入法处于选字组合态时，回车交由输入法上屏，不触发发送。
            if self._ime_preedit:
                super().keyPressEvent(event)
                return
            if not (event.modifiers() & Qt.KeyboardModifier.ShiftModifier):
                event.accept()
                self.send_triggered.emit()
                return
        super().keyPressEvent(event)

    def canInsertFromMimeData(self, source: QMimeData) -> bool:
        if source.hasImage() or source.hasUrls():
            return True
        return super().canInsertFromMimeData(source)

    def insertFromMimeData(self, source: QMimeData) -> None:
        """优先识别 Finder 复制的图片文件（保留 GIF/WebP/JPEG 原字节），其次系统截屏内存图。"""
        if source.hasUrls():
            image_paths = [
                Path(url.toLocalFile())
                for url in source.urls()
                if url.isLocalFile() and Path(url.toLocalFile()).is_file()
            ]
            handled = False
            for path in image_paths:
                raw, media_type, err = read_image_file(path, max_bytes=self._max_image_bytes)
                if raw is not None and media_type is not None:
                    self.image_pasted.emit(
                        ImageAttachment(
                            local_id=f"att-{uuid.uuid4().hex[:8]}",
                            media_type=media_type,
                            raw_bytes=raw,
                            filename=path.name,
                        )
                    )
                    handled = True
                elif path.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp", ".gif"):
                    self.paste_error.emit(err or f"无法读取图片 {path.name}")
                    handled = True
            if handled:
                return

        if source.hasImage():
            image_data = source.imageData()
            qimage: QImage | None = None
            if isinstance(image_data, QImage):
                qimage = image_data
            elif isinstance(image_data, QPixmap):
                qimage = image_data.toImage()
            if qimage is not None and not qimage.isNull():
                raw = encode_qimage_png(qimage)
                media_type, err = validate_image_bytes(raw, max_bytes=self._max_image_bytes)
                if err or media_type is None:
                    self.paste_error.emit(err or "剪贴板图片无效。")
                    return
                self.image_pasted.emit(
                    ImageAttachment(
                        local_id=f"att-{uuid.uuid4().hex[:8]}",
                        media_type=media_type,
                        raw_bytes=raw,
                        filename="剪贴板截图.png",
                    )
                )
                return

        # 普通富文本只按纯文本粘贴，避免混入乱七八糟的外站样式。
        if source.hasText():
            self.insertPlainText(source.text())

    def _adjust_height(self) -> None:
        doc_lines = max(2, min(6, int(self.document().blockCount())))
        line_h = int(QFontMetricsF(self.font()).lineSpacing()) + 2
        self.setFixedHeight(max(48, min(148, doc_lines * line_h + 14)))


class _DraftImageCard(QFrame):
    """单张待发送图片的缩略图预览卡，带右上角移除按钮。"""

    removed = Signal(str)  # local_id

    def __init__(self, attachment: ImageAttachment, cache: AsyncImageCache, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self.local_id = attachment.local_id
        self.setFixedSize(76, 62)
        self.setStyleSheet(
            f"QFrame {{ background-color: {TOKENS.canvas_bg}; border: 1px solid {TOKENS.border_strong}; border-radius: 8px; }}"
        )

        self._thumb = QLabel(self)
        self._thumb.setGeometry(1, 1, 74, 60)
        self._thumb.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self._thumb.setToolTip(f"{attachment.filename} · {format_bytes(attachment.size_bytes)}")

        remove_btn = QPushButton("×", self)
        remove_btn.setGeometry(54, 3, 19, 19)
        remove_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        remove_btn.setAccessibleName(f"移除图片 {attachment.filename}")
        remove_btn.setStyleSheet(
            "QPushButton { background-color: rgba(20, 20, 22, 210); color: #FFFFFF; "
            "border: 1px solid #48484F; border-radius: 9px; font-size: 12px; padding: 0; }"
            "QPushButton:hover { background-color: #FF453A; border-color: #FF453A; }"
        )
        remove_btn.clicked.connect(lambda: self.removed.emit(self.local_id))

        cache.decode_bytes(
            f"draft:{attachment.local_id}",
            attachment.raw_bytes,
            QSize(152, 124),
            self._on_pixmap,
        )

    def _on_pixmap(self, pixmap: QPixmap | None) -> None:
        if pixmap is None or pixmap.isNull():
            self._thumb.setText("图片")
            return
        scaled = pixmap.scaled(
            self._thumb.size(),
            Qt.AspectRatioMode.KeepAspectRatioByExpanding,
            Qt.TransformationMode.SmoothTransformation,
        )
        self._thumb.setPixmap(scaled)


class ComposerWidget(QWidget):
    """完整底部输入区组件，向外只通过明确信号上报用户操作。"""

    send_requested = Signal(str, str)  # text, scenario
    cancel_requested = Signal()
    project_selected = Signal(object)  # str | None
    project_folder_added = Signal(str)  # absolute path
    model_selected = Signal(str)  # model_id
    reasoning_selected = Signal(str)  # "" | none | minimal | low | medium | high | xhigh
    image_added = Signal(object)  # ImageAttachment
    image_removed = Signal(str)  # local_id
    draft_text_changed = Signal(str)
    notice_requested = Signal(str, str)  # level, message

    def __init__(self, image_cache: AsyncImageCache, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self._image_cache = image_cache
        self._projects: list[ProjectRecord] = []
        self._current_project_id: str | None = None
        self._models: list[ModelInfo] = []
        self._active_model_id: str | None = None
        self._reasoning_override: str = ""
        self._draft_images: list[ImageAttachment] = []
        self._running = False
        self._can_send = True
        self._max_image_bytes = 3 * 1024 * 1024

        outer = QHBoxLayout(self)
        outer.setContentsMargins(24, 6, 28, 16)
        outer.addStretch(1)

        self._card = QFrame(self)
        self._card.setObjectName("ComposerCard")
        self._card.setMaximumWidth(760)
        self._card.setMinimumWidth(360)
        card = self._card
        card_layout = QVBoxLayout(card)
        card_layout.setContentsMargins(12, 9, 12, 9)
        card_layout.setSpacing(6)

        # 顶行：项目选择器 + 待发图片计数提示
        top_row = QHBoxLayout()
        top_row.setContentsMargins(0, 0, 0, 0)
        top_row.setSpacing(8)

        self.project_btn = QPushButton("未选项目", card)
        self.project_btn.setProperty("variant", "outline")
        self.project_btn.setIcon(svg_icon("chat", TOKENS.text_secondary, 14))
        self.project_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.project_btn.clicked.connect(self._open_project_menu)
        top_row.addWidget(self.project_btn)

        self._scenario_box = QComboBox(card)
        for key, label in MOCK_SCENARIOS:
            self._scenario_box.addItem(f"模拟：{label}", key)
        self._scenario_box.setVisible(False)
        self._scenario_box.setStyleSheet(
            f"QComboBox {{ background-color: {TOKENS.canvas_bg}; color: {TOKENS.text_secondary}; "
            f"border: 1px solid {TOKENS.border}; border-radius: 6px; padding: 3px 8px; font-size: 11.5px; }}"
        )
        top_row.addWidget(self._scenario_box)
        top_row.addStretch(1)
        card_layout.addLayout(top_row)

        # 待发图片预览行
        self._image_strip = QWidget(card)
        self._image_strip_layout = QHBoxLayout(self._image_strip)
        self._image_strip_layout.setContentsMargins(0, 2, 0, 2)
        self._image_strip_layout.setSpacing(7)
        self._image_strip.setVisible(False)
        card_layout.addWidget(self._image_strip)

        # 输入框本体
        self.editor = ComposerTextEdit(card)
        self.editor.send_triggered.connect(self._emit_send)
        self.editor.image_pasted.connect(self.image_added.emit)
        self.editor.paste_error.connect(lambda msg: self.notice_requested.emit("warn", msg))
        self.editor.textChanged.connect(self._on_text_changed)
        card_layout.addWidget(self.editor)

        # 底栏：选图、提示、模型选择器、发送/停止
        foot_row = QHBoxLayout()
        foot_row.setContentsMargins(0, 2, 0, 0)
        foot_row.setSpacing(8)

        self.attach_btn = QPushButton("图片", card)
        self.attach_btn.setProperty("variant", "ghost")
        self.attach_btn.setIcon(svg_icon("image", TOKENS.text_secondary, 14))
        self.attach_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.attach_btn.setToolTip("选择本地图片（也可直接 Cmd+V 粘贴截图）")
        self.attach_btn.clicked.connect(self._choose_image_files)
        foot_row.addWidget(self.attach_btn)

        self._hint_label = QLabel("Enter 发送 · Shift+Enter 换行", card)
        self._hint_label.setStyleSheet(f"color: {TOKENS.text_tertiary}; font-size: 11.5px;")
        foot_row.addWidget(self._hint_label, 1)

        self.model_btn = QPushButton("选择模型", card)
        self.model_btn.setProperty("variant", "ghost")
        self.model_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.model_btn.clicked.connect(self._open_model_menu)
        foot_row.addWidget(self.model_btn)

        self.reasoning_btn = QPushButton("推理：默认", card)
        self.reasoning_btn.setProperty("variant", "ghost")
        self.reasoning_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.reasoning_btn.setToolTip("切换本次发送的推理等级（含「极致」）")
        self.reasoning_btn.clicked.connect(self._open_reasoning_menu)
        foot_row.addWidget(self.reasoning_btn)

        self.send_btn = QPushButton("发送", card)
        self.send_btn.setObjectName("SendButton")
        self.send_btn.setIcon(svg_icon("send", "#FFFFFF", 14))
        self.send_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.send_btn.clicked.connect(self._emit_send)
        foot_row.addWidget(self.send_btn)

        self.stop_btn = QPushButton("停止", card)
        self.stop_btn.setObjectName("StopButton")
        self.stop_btn.setIcon(svg_icon("stop", "#FFB4AE", 13))
        self.stop_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.stop_btn.setVisible(False)
        self.stop_btn.clicked.connect(self.cancel_requested.emit)
        foot_row.addWidget(self.stop_btn)

        card_layout.addLayout(foot_row)
        outer.addWidget(card, 1)
        outer.addStretch(1)
        self._sync_send_enabled()

    def set_mock_mode(self, enabled: bool) -> None:
        self._scenario_box.setVisible(enabled)

    def set_content_width(self, width: int) -> None:
        self._card.setMaximumWidth(max(620, min(1080, width)))

    def set_limits(self, max_image_bytes: int) -> None:
        self._max_image_bytes = max_image_bytes
        self.editor.set_max_image_bytes(max_image_bytes)

    def set_can_send(self, can_send: bool) -> None:
        self._can_send = can_send
        self._sync_send_enabled()

    def set_running(self, running: bool) -> None:
        self._running = running
        self.send_btn.setVisible(not running)
        self.stop_btn.setVisible(running)
        self._sync_send_enabled()

    def set_projects(self, projects: list[ProjectRecord], current_project_id: str | None) -> None:
        self._projects = list(projects)
        self._current_project_id = current_project_id
        current = next((p for p in projects if p.id == current_project_id), None)
        if current is not None:
            self.project_btn.setText(current.name)
            self.project_btn.setIcon(svg_icon("folder", TOKENS.accent, 14))
            self.project_btn.setToolTip(f"当前项目：{current.path}")
        else:
            self.project_btn.setText("选择项目")
            self.project_btn.setIcon(svg_icon("chat", TOKENS.text_secondary, 14))
            self.project_btn.setToolTip("当前未绑定项目，可点击选择项目目录")

    def set_models(self, models: list[ModelInfo], active_model_id: str | None) -> None:
        self._models = list(models)
        self._active_model_id = active_model_id
        active = next((m for m in models if m.id == active_model_id), None)
        if active is not None:
            suffix = "" if active.supports_image else "（纯文本）"
            self.model_btn.setText(f"{active.name}{suffix}")
            self.model_btn.setToolTip(f"当前模型：{active.id}")
        else:
            self.model_btn.setText("选择模型")
        self._refresh_reasoning_label()

    def set_reasoning_effort(self, effort: str) -> None:
        self._reasoning_override = effort
        self._refresh_reasoning_label()

    def _refresh_reasoning_label(self) -> None:
        labels = dict(REASONING_TIERS)
        if self._reasoning_override:
            label = labels.get(self._reasoning_override, self._reasoning_override)
            self.reasoning_btn.setText(f"推理：{label}")
            return
        active = next((m for m in self._models if m.id == self._active_model_id), None)
        default_effort = active.reasoning_effort if active else ""
        if default_effort:
            self.reasoning_btn.setText(f"推理：{labels.get(default_effort, default_effort)}")
        else:
            self.reasoning_btn.setText("推理：默认")

    def set_draft(self, text: str, images: list[ImageAttachment]) -> None:
        if self.editor.toPlainText() != text:
            self.editor.blockSignals(True)
            self.editor.setPlainText(text)
            self.editor.blockSignals(False)
        self._draft_images = list(images)
        self._rebuild_image_strip()
        self._sync_send_enabled()

    def focus_input(self) -> None:
        self.editor.setFocus()

    def current_scenario(self) -> str:
        if not self._scenario_box.isVisible():
            return ""
        return str(self._scenario_box.currentData() or "reply")

    def _rebuild_image_strip(self) -> None:
        while self._image_strip_layout.count():
            item = self._image_strip_layout.takeAt(0)
            widget = item.widget()
            if widget is not None:
                widget.deleteLater()

        for att in self._draft_images:
            card = _DraftImageCard(att, self._image_cache, self._image_strip)
            card.removed.connect(self.image_removed.emit)
            self._image_strip_layout.addWidget(card)
        self._image_strip_layout.addStretch(1)
        self._image_strip.setVisible(len(self._draft_images) > 0)

    def _on_text_changed(self) -> None:
        self.draft_text_changed.emit(self.editor.toPlainText())
        self._sync_send_enabled()

    def _sync_send_enabled(self) -> None:
        has_content = bool(self.editor.toPlainText().strip()) or len(self._draft_images) > 0
        self.send_btn.setEnabled(self._can_send and not self._running and has_content)

    def _emit_send(self) -> None:
        if not self.send_btn.isEnabled():
            return
        self.send_requested.emit(self.editor.toPlainText(), self.current_scenario())

    def _open_project_menu(self) -> None:
        menu = QMenu(self)
        clear_action = menu.addAction("不在项目中工作（清除项目）")
        clear_action.setCheckable(True)
        clear_action.setChecked(self._current_project_id is None)
        clear_action.triggered.connect(lambda: self.project_selected.emit(None))

        if self._projects:
            menu.addSeparator()
            for proj in self._projects:
                action = menu.addAction(f"{proj.name}  ({proj.path})")
                action.setCheckable(True)
                action.setChecked(proj.id == self._current_project_id)
                action.triggered.connect(lambda _checked=False, pid=proj.id: self.project_selected.emit(pid))

        menu.addSeparator()
        browse_action = menu.addAction("选择本地项目文件夹…")
        browse_action.triggered.connect(self._choose_project_folder)
        menu.exec(self.project_btn.mapToGlobal(self.project_btn.rect().bottomLeft()))

    def _choose_project_folder(self) -> None:
        folder = QFileDialog.getExistingDirectory(self, "选择项目文件夹")
        if folder:
            self.project_folder_added.emit(folder)

    def _open_model_menu(self) -> None:
        if not self._models:
            return
        menu = QMenu(self)
        for model in self._models:
            tag = "视觉" if model.supports_image else "纯文本"
            action = menu.addAction(f"{model.name} · {tag}")
            action.setCheckable(True)
            action.setChecked(model.id == self._active_model_id)
            action.triggered.connect(lambda _checked=False, mid=model.id: self.model_selected.emit(mid))
        menu.exec(self.model_btn.mapToGlobal(self.model_btn.rect().topLeft()))

    def _open_reasoning_menu(self) -> None:
        menu = QMenu(self)
        for value, label in REASONING_TIERS:
            display = f"{label}（跟随模型设置）" if value == "" else f"{label}（{value}）"
            action = menu.addAction(display)
            action.setCheckable(True)
            action.setChecked(self._reasoning_override == value)
            action.triggered.connect(lambda _checked=False, v=value: self._pick_reasoning(v))
        menu.exec(self.reasoning_btn.mapToGlobal(self.reasoning_btn.rect().topLeft()))

    def _pick_reasoning(self, effort: str) -> None:
        self._reasoning_override = effort
        self._refresh_reasoning_label()
        self.reasoning_selected.emit(effort)

    def _choose_image_files(self) -> None:
        files, _ = QFileDialog.getOpenFileNames(
            self,
            "选择图片",
            "",
            "图片文件 (*.png *.jpg *.jpeg *.webp *.gif)",
        )
        for file_path in files:
            path = Path(file_path)
            raw, media_type, err = read_image_file(path, max_bytes=self._max_image_bytes)
            if raw is not None and media_type is not None:
                self.image_added.emit(
                    ImageAttachment(
                        local_id=f"att-{uuid.uuid4().hex[:8]}",
                        media_type=media_type,
                        raw_bytes=raw,
                        filename=path.name,
                    )
                )
            elif err:
                self.notice_requested.emit("warn", err)
