"""上下文用量环形指示器与原生 macOS 浮层，展示实报/估算上下文及任务累计 token。"""

from __future__ import annotations

from PySide6.QtCore import QRectF, Qt
from PySide6.QtGui import QColor, QIcon, QPainter, QPen, QPixmap
from PySide6.QtWidgets import QFrame, QLabel, QProgressBar, QPushButton, QVBoxLayout, QWidget

from ...engine.protocol import ContextUsage
from ...theme import TOKENS


def _format_compact_tokens(tokens: int) -> str:
    if tokens >= 1_000_000:
        return f"{tokens / 1_000_000:.1f}M"
    if tokens >= 1_000:
        return f"{tokens / 1_000:.1f}K"
    return str(tokens)


def _ring_icon(ratio: float | None, size: int = 16) -> QIcon:
    """用 QPainter 2x 清晰度绘制极简上下文进度圆环。"""
    dpr = 2
    pixmap = QPixmap(size * dpr, size * dpr)
    pixmap.setDevicePixelRatio(dpr)
    pixmap.fill(Qt.GlobalColor.transparent)

    painter = QPainter(pixmap)
    painter.setRenderHint(QPainter.RenderHint.Antialiasing)
    rect = QRectF(2.2, 2.2, size - 4.4, size - 4.4)

    # 底环
    track_pen = QPen(QColor("#3E3E44"), 2.0)
    track_pen.setCapStyle(Qt.PenCapStyle.RoundCap)
    painter.setPen(track_pen)
    painter.drawArc(rect, 0, 360 * 16)

    # 进度弧：按占用比例平滑切换蓝 → 琥珀 → 红
    if ratio is not None:
        clamped = max(0.04, min(1.0, ratio))
        if clamped >= 0.85:
            color = TOKENS.red
        elif clamped >= 0.65:
            color = TOKENS.amber
        else:
            color = TOKENS.accent
        arc_pen = QPen(QColor(color), 2.1)
        arc_pen.setCapStyle(Qt.PenCapStyle.RoundCap)
        painter.setPen(arc_pen)
        painter.drawArc(rect, 90 * 16, -int(clamped * 360 * 16))
    painter.end()
    return QIcon(pixmap)


class UsageButton(QPushButton):
    """顶栏上下文用量环形按钮，点击展开精简用量浮层。"""

    def __init__(self, parent: QWidget | None = None) -> None:
        super().__init__("", parent)
        self.setProperty("variant", "ghost")
        self.setCursor(Qt.CursorShape.PointingHandCursor)
        self.setToolTip("查看当前对话上下文与任务 token 用量")
        self.setIcon(_ring_icon(None))
        self._usage: ContextUsage | None = None
        self.clicked.connect(self._open)

        self._popup = QFrame(self, Qt.WindowType.Popup)
        self._popup.setObjectName("UsagePopup")
        layout = QVBoxLayout(self._popup)
        layout.setContentsMargins(14, 12, 14, 12)
        layout.setSpacing(8)

        self._description = QLabel(self._popup)
        self._description.setTextFormat(Qt.TextFormat.PlainText)
        self._description.setStyleSheet(f"color: {TOKENS.text_body}; font-size: 12px;")
        layout.addWidget(self._description)

        self._progress = QProgressBar(self._popup)
        self._progress.setRange(0, 100)
        self._progress.setTextVisible(False)
        self._progress.setFixedHeight(7)
        layout.addWidget(self._progress)
        self.setVisible(False)

    def set_usage(self, usage: ContextUsage | None) -> None:
        self._usage = usage
        self.setVisible(usage is not None)
        if usage is None:
            self._popup.hide()
            return

        source_map = {"reported": "服务商实报", "estimated": "本地估算", "mixed": "实报与估算混合"}
        ratio: float | None = None
        if usage.context_window > 0:
            ratio = usage.context_tokens / usage.context_window
            pct = min(100, round(ratio * 100))
            self.setText(f"{pct}%")
            window_text = f" / {usage.context_window:,}（{pct}%）"
            self._progress.setValue(pct)
            self._progress.setVisible(True)
        else:
            self.setText(_format_compact_tokens(usage.context_tokens))
            window_text = "（窗口未知）"
            self._progress.setVisible(False)

        self.setIcon(_ring_icon(ratio))
        self._description.setText(
            f"本轮上下文  {usage.context_tokens:,}{window_text}\n"
            f"口径：{source_map.get(usage.context_source, '未知')}\n\n"
            f"任务累计  {usage.total_tokens:,} token\n"
            f"输入 {usage.input_tokens:,}  ·  输出 {usage.output_tokens:,}\n"
            f"{usage.rounds} 次模型请求  ·  {source_map.get(usage.source, '未知')}"
        )
        self._popup.adjustSize()

    def _open(self) -> None:
        if self._usage is not None:
            pos = self.mapToGlobal(self.rect().bottomRight())
            self._popup.adjustSize()
            self._popup.move(pos.x() - self._popup.width(), pos.y() + 6)
            self._popup.show()
