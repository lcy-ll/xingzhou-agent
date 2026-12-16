"""对话流视图（ThreadView）：集成居中阅读区、智能跟底滚动与左侧轮次导航。"""

from __future__ import annotations

from PySide6.QtCore import Qt, QTimer, Signal
from PySide6.QtWidgets import QFrame, QHBoxLayout, QLabel, QScrollArea, QSizePolicy, QVBoxLayout, QWidget

from ...engine.protocol import MessageRecord, TaskResult
from ...theme import TOKENS, svg_icon
from .markdown_view import plain_excerpt
from .message_widget import AssistantMessageWidget, ImageLoaderFn, UserMessageWidget
from .turn_nav import TurnItem, TurnNavigationRail


class ThreadView(QWidget):
    """承载整段对话流，并支持按消息 ID 精准跳转到历史轮次。"""

    file_clicked = Signal(str, str)  # task_id, file_path
    file_open_requested = Signal(str, str)  # task_id, file_path
    file_reveal_requested = Signal(str, str)  # task_id, file_path
    undo_requested = Signal(str)  # task_id

    def __init__(self, image_loader: ImageLoaderFn, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self._image_loader = image_loader
        self._chat_id: str = ""
        self._stick_to_bottom = True
        self._message_widgets: dict[str, QWidget] = {}
        self._assistant_by_task: dict[str, AssistantMessageWidget] = {}
        self._user_turn_ids: list[str] = []

        root = QHBoxLayout(self)
        root.setContentsMargins(0, 0, 0, 0)
        root.setSpacing(0)

        # 左侧极简轮次导航条
        self.turn_nav = TurnNavigationRail(self)
        self.turn_nav.turn_selected.connect(self.jump_to_message)
        root.addWidget(self.turn_nav)

        # 中央对话滚动区
        self.scroll = QScrollArea(self)
        self.scroll.setObjectName("ThreadScroll")
        self.scroll.setWidgetResizable(True)
        self.scroll.setFrameShape(QFrame.Shape.NoFrame)
        self.scroll.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        self.scroll.verticalScrollBar().valueChanged.connect(self._on_scrolled)

        viewport_host = QWidget(self.scroll)
        viewport_host.setObjectName("ThreadViewport")
        host_layout = QHBoxLayout(viewport_host)
        host_layout.setContentsMargins(24, 20, 28, 16)
        host_layout.addStretch(1)

        self._column = QWidget(viewport_host)
        self._column.setMaximumWidth(760)
        self._column.setMinimumWidth(360)
        self._column.setSizePolicy(QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Preferred)
        self._col_layout = QVBoxLayout(self._column)
        self._col_layout.setContentsMargins(0, 0, 0, 0)
        self._col_layout.setSpacing(16)

        # 空会话欢迎视图
        self._empty_state = self._build_empty_state()
        self._col_layout.addWidget(self._empty_state)

        self._messages_layout = QVBoxLayout()
        self._messages_layout.setContentsMargins(0, 0, 0, 0)
        self._messages_layout.setSpacing(14)
        self._col_layout.addLayout(self._messages_layout)

        # 工具执行状态胶囊（仅在运行中显示）
        self._tool_pill = QLabel(self._column)
        self._tool_pill.setObjectName("ToolStatusPill")
        self._tool_pill.setVisible(False)
        self._col_layout.addWidget(self._tool_pill, 0, Qt.AlignmentFlag.AlignLeft)

        self._col_layout.addStretch(1)
        host_layout.addWidget(self._column, 1000)
        host_layout.addStretch(1)

        self.scroll.setWidget(viewport_host)
        root.addWidget(self.scroll, 1)

    def _build_empty_state(self) -> QWidget:
        box = QWidget(self)
        layout = QVBoxLayout(box)
        layout.setContentsMargins(0, 72, 0, 32)
        layout.setSpacing(8)
        layout.setAlignment(Qt.AlignmentFlag.AlignCenter)

        icon_label = QLabel(box)
        icon_label.setPixmap(svg_icon("sparkle", TOKENS.accent, 28).pixmap(28, 28))
        icon_label.setAlignment(Qt.AlignmentFlag.AlignCenter)

        title = QLabel("新聊天", box)
        title.setAlignment(Qt.AlignmentFlag.AlignCenter)
        title.setStyleSheet(f"font-size: 20px; font-weight: 600; color: {TOKENS.text_primary};")

        self._empty_subtitle = QLabel("直接提问、粘贴截图，或选择一个项目目录开展工作。", box)
        self._empty_subtitle.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self._empty_subtitle.setStyleSheet(f"font-size: 13px; color: {TOKENS.text_secondary};")

        layout.addWidget(icon_label)
        layout.addWidget(title)
        layout.addWidget(self._empty_subtitle)
        return box

    def set_empty_subtitle(self, text: str) -> None:
        self._empty_subtitle.setText(text)

    def set_content_width(self, width: int) -> None:
        self._column.setMaximumWidth(max(620, min(1080, width)))

    def set_messages(
        self,
        chat_id: str,
        messages: list[MessageRecord],
        results_by_task: dict[str, TaskResult] | None = None,
    ) -> None:
        """全量重建当前会话的消息列表（切换会话或首次加载时调用）。"""
        self._chat_id = chat_id
        self._clear_widgets()
        results_by_task = results_by_task or {}

        for message in messages:
            self._append_widget(message)
            if message.role == "assistant" and message.task_id and message.task_id in results_by_task:
                self.update_task_result(results_by_task[message.task_id])

        self._empty_state.setVisible(len(messages) == 0)
        self._rebuild_turn_nav(messages)
        self._stick_to_bottom = True
        QTimer.singleShot(0, self.scroll_to_bottom)

    def add_message(self, chat_id: str, message: MessageRecord, all_messages: list[MessageRecord]) -> None:
        if chat_id != self._chat_id:
            return
        if message.id in self._message_widgets:
            self.update_message_text(chat_id, message.id, message.text)
            return
        self._append_widget(message)
        self._empty_state.setVisible(False)
        self._rebuild_turn_nav(all_messages)
        if self._stick_to_bottom:
            QTimer.singleShot(0, self.scroll_to_bottom)

    def update_message_text(self, chat_id: str, message_id: str, full_text: str) -> None:
        if chat_id != self._chat_id:
            return
        widget = self._message_widgets.get(message_id)
        if isinstance(widget, AssistantMessageWidget):
            widget.set_text(full_text)
            if self._stick_to_bottom:
                QTimer.singleShot(0, self.scroll_to_bottom)

    def update_task_error(self, task_id: str, error_text: str | None) -> None:
        widget = self._assistant_by_task.get(task_id)
        if widget is not None:
            widget.set_error(error_text)

    def update_task_result(self, result: TaskResult) -> None:
        widget = self._assistant_by_task.get(result.task_id)
        if widget is not None:
            widget.set_result(result)
            if self._stick_to_bottom:
                QTimer.singleShot(0, self.scroll_to_bottom)

    def set_tool_status(self, tool_name: str, status: str) -> None:
        if tool_name and status == "running":
            self._tool_pill.setText(f"正在调用工具：{tool_name}…")
            self._tool_pill.setVisible(True)
            if self._stick_to_bottom:
                QTimer.singleShot(0, self.scroll_to_bottom)
        else:
            self._tool_pill.setVisible(False)

    def jump_to_message(self, message_id: str) -> None:
        """从左侧导航跳到指定消息，同时暂停自动跟底。"""
        widget = self._message_widgets.get(message_id)
        if widget is None:
            return
        self._stick_to_bottom = False
        self.scroll.ensureWidgetVisible(widget, 0, 24)
        # 精确将目标轮次滚到顶部略下方，阅读位置更自然。
        target_y = max(0, widget.y() - 12)
        self.scroll.verticalScrollBar().setValue(target_y)
        self.turn_nav.set_active_turn(message_id)

    def scroll_to_bottom(self) -> None:
        bar = self.scroll.verticalScrollBar()
        bar.setValue(bar.maximum())

    def assistant_widget_for(self, message_id: str) -> AssistantMessageWidget | None:
        widget = self._message_widgets.get(message_id)
        return widget if isinstance(widget, AssistantMessageWidget) else None

    def _append_widget(self, message: MessageRecord) -> None:
        if message.role == "user":
            widget: QWidget = UserMessageWidget(self._chat_id, message, self._image_loader, self._column)
        else:
            assistant = AssistantMessageWidget(message, self._column)
            assistant.file_clicked.connect(self.file_clicked.emit)
            assistant.file_open_requested.connect(self.file_open_requested.emit)
            assistant.file_reveal_requested.connect(self.file_reveal_requested.emit)
            assistant.undo_requested.connect(self.undo_requested.emit)
            if message.task_id:
                self._assistant_by_task[message.task_id] = assistant
            widget = assistant
        self._message_widgets[message.id] = widget
        self._messages_layout.addWidget(widget)

    def _clear_widgets(self) -> None:
        self._message_widgets.clear()
        self._assistant_by_task.clear()
        self._user_turn_ids.clear()
        self._tool_pill.setVisible(False)
        while self._messages_layout.count():
            item = self._messages_layout.takeAt(0)
            widget = item.widget()
            if widget is not None:
                widget.deleteLater()

    def _rebuild_turn_nav(self, messages: list[MessageRecord]) -> None:
        turns: list[TurnItem] = []
        self._user_turn_ids.clear()
        for msg in messages:
            if msg.role != "user":
                continue
            self._user_turn_ids.append(msg.id)
            label = plain_excerpt(msg.text, 72) if msg.text.strip() else f"图片消息（{len(msg.images)} 张）"
            turns.append(TurnItem(message_id=msg.id, index=len(turns), preview=label))
        self.turn_nav.set_turns(turns)

    def _on_scrolled(self, value: int) -> None:
        bar = self.scroll.verticalScrollBar()
        self._stick_to_bottom = (bar.maximum() - value) < 48
        if len(self._user_turn_ids) < 2:
            return
        cutoff = value + 40
        current = self._user_turn_ids[0]
        for msg_id in self._user_turn_ids:
            widget = self._message_widgets.get(msg_id)
            if widget is None:
                continue
            if widget.y() > cutoff:
                break
            current = msg_id
        self.turn_nav.set_active_turn(current)
