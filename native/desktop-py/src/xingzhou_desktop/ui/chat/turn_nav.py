"""对话区左侧轮次导航条（TurnNavigationRail）。

以极简横向细条标记每个用户提问轮次：
- 点击任意细条跳转到对应消息；
- 悬停时展示简洁提问预览；
- 滚动时高亮跟随当前可见轮次，支持键盘上下键切换。
"""

from __future__ import annotations

from dataclasses import dataclass

from PySide6.QtCore import QEvent, QPoint, QRectF, Qt, Signal
from PySide6.QtGui import QColor, QKeyEvent, QPainter, QPaintEvent
from PySide6.QtWidgets import QFrame, QLabel, QScrollArea, QVBoxLayout, QWidget

from ...theme import TOKENS


@dataclass(frozen=True)
class TurnItem:
    message_id: str
    index: int
    preview: str


class _TurnMarkerButton(QWidget):
    """单条圆角胶囊刻度，采用 QPainter 抗锯齿自绘确保 Retina 锐利。"""

    clicked = Signal(str)
    hovered = Signal(str, QPoint)
    unhovered = Signal()

    def __init__(self, item: TurnItem, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self.item = item
        self._active = False
        self._hover = False
        self.setFixedSize(26, 15)
        self.setCursor(Qt.CursorShape.PointingHandCursor)
        self.setFocusPolicy(Qt.FocusPolicy.TabFocus)
        self.setAccessibleName(f"第 {item.index + 1} 轮：{item.preview}")

    def set_active(self, active: bool) -> None:
        if self._active != active:
            self._active = active
            self.update()

    def enterEvent(self, event: QEvent) -> None:
        super().enterEvent(event)
        self._hover = True
        self.update()
        anchor = self.mapToGlobal(QPoint(self.width() + 8, self.height() // 2))
        self.hovered.emit(self.item.message_id, anchor)

    def leaveEvent(self, event: QEvent) -> None:
        super().leaveEvent(event)
        self._hover = False
        self.update()
        self.unhovered.emit()

    def mousePressEvent(self, event) -> None:  # type: ignore[override]
        if event.button() == Qt.MouseButton.LeftButton:
            self.clicked.emit(self.item.message_id)
        super().mousePressEvent(event)

    def keyPressEvent(self, event: QKeyEvent) -> None:
        if event.key() in (Qt.Key.Key_Return, Qt.Key.Key_Enter, Qt.Key.Key_Space):
            self.clicked.emit(self.item.message_id)
            return
        super().keyPressEvent(event)

    def paintEvent(self, _event: QPaintEvent) -> None:
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        if self._active or self._hover:
            bar_width = 18.0
            color = QColor(TOKENS.accent)
        else:
            bar_width = 13.0 if self.item.index % 2 == 1 else 9.0
            color = QColor("#63636A")
        rect = QRectF(4.0, (self.height() - 3.0) / 2.0, bar_width, 3.0)
        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(color)
        painter.drawRoundedRect(rect, 1.5, 1.5)
        painter.end()


class _TurnPreviewPopup(QFrame):
    """悬停刻度时出现的轻量悬浮预览卡片。"""

    def __init__(self, parent: QWidget | None = None) -> None:
        super().__init__(parent, Qt.WindowType.ToolTip | Qt.WindowType.FramelessWindowHint)
        self.setObjectName("TurnPreviewTooltip")
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        layout = QVBoxLayout(self)
        layout.setContentsMargins(10, 7, 10, 7)
        layout.setSpacing(2)

        self._title = QLabel(self)
        self._title.setStyleSheet(f"color: {TOKENS.text_secondary}; font-size: 11px;")
        self._body = QLabel(self)
        self._body.setWordWrap(True)
        self._body.setMaximumWidth(240)
        self._body.setStyleSheet(f"color: {TOKENS.text_primary}; font-size: 12px;")
        layout.addWidget(self._title)
        layout.addWidget(self._body)

    def show_preview(self, item: TurnItem, global_pos: QPoint) -> None:
        self._title.setText(f"第 {item.index + 1} 轮")
        self._body.setText(item.preview or "图片消息")
        self.adjustSize()
        self.move(global_pos.x(), max(8, global_pos.y() - self.height() // 2))
        self.show()


class TurnNavigationRail(QWidget):
    """管理全部轮次刻度及当前高亮状态。"""

    turn_selected = Signal(str)  # message_id

    def __init__(self, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self.setObjectName("TurnNavRail")
        self.setFixedWidth(30)

        outer = QVBoxLayout(self)
        outer.setContentsMargins(2, 0, 2, 0)
        outer.addStretch(1)

        self._scroll = QScrollArea(self)
        self._scroll.setWidgetResizable(True)
        self._scroll.setFrameShape(QFrame.Shape.NoFrame)
        self._scroll.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        self._scroll.setVerticalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        self._scroll.setMaximumHeight(320)
        self._scroll.setStyleSheet("QScrollArea { background: transparent; border: none; }")

        self._container = QWidget(self._scroll)
        self._container.setStyleSheet("background: transparent;")
        self._list_layout = QVBoxLayout(self._container)
        self._list_layout.setContentsMargins(0, 4, 0, 4)
        self._list_layout.setSpacing(2)
        self._scroll.setWidget(self._container)

        outer.addWidget(self._scroll)
        outer.addStretch(1)

        self._markers: dict[str, _TurnMarkerButton] = {}
        self._items_by_id: dict[str, TurnItem] = {}
        self._active_id: str | None = None
        self._popup = _TurnPreviewPopup(self)

    @property
    def active_message_id(self) -> str | None:
        return self._active_id

    def turn_count(self) -> int:
        return len(self._markers)

    def set_turns(self, turns: list[TurnItem]) -> None:
        self._popup.hide()
        for marker in self._markers.values():
            self._list_layout.removeWidget(marker)
            marker.deleteLater()
        self._markers.clear()
        self._items_by_id.clear()

        for item in turns:
            marker = _TurnMarkerButton(item, self._container)
            marker.clicked.connect(self.turn_selected.emit)
            marker.hovered.connect(self._on_hovered)
            marker.unhovered.connect(self._popup.hide)
            self._markers[item.message_id] = marker
            self._items_by_id[item.message_id] = item
            self._list_layout.addWidget(marker)

        self.setVisible(len(turns) >= 2)
        if self._active_id in self._markers:
            self._markers[self._active_id].set_active(True)
        elif turns:
            self.set_active_turn(turns[-1].message_id)

    def set_active_turn(self, message_id: str) -> None:
        if self._active_id == message_id:
            return
        if self._active_id and self._active_id in self._markers:
            self._markers[self._active_id].set_active(False)
        self._active_id = message_id
        marker = self._markers.get(message_id)
        if marker is not None:
            marker.set_active(True)
            self._scroll.ensureWidgetVisible(marker, 0, 12)

    def _on_hovered(self, message_id: str, global_pos: QPoint) -> None:
        item = self._items_by_id.get(message_id)
        if item is not None:
            self._popup.show_preview(item, global_pos)
