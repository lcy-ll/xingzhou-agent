"""原生 macOS 极简左侧栏：基于 Model/View 虚拟化渲染会话列表。

采用 QListView + QAbstractListModel + QStyledItemDelegate，
上千条历史会话也能 0 卡顿滚动，1 分钟定时刷新相对时间仅触发 viewport 重绘。
"""

from __future__ import annotations

from PySide6.QtCore import QAbstractListModel, QModelIndex, QPoint, QRectF, QSize, Qt, QTimer, Signal
from PySide6.QtGui import QColor, QFont, QFontMetrics, QPainter
from PySide6.QtWidgets import (
    QHBoxLayout,
    QInputDialog,
    QLabel,
    QLineEdit,
    QListView,
    QMenu,
    QMessageBox,
    QPushButton,
    QStyle,
    QStyledItemDelegate,
    QStyleOptionViewItem,
    QVBoxLayout,
    QWidget,
)

from ...engine.protocol import ChatRecord, ProjectRecord
from ...theme import TOKENS, format_relative_time, svg_icon

ROLE_CHAT_ID = Qt.ItemDataRole.UserRole + 1
ROLE_PROJECT_NAME = Qt.ItemDataRole.UserRole + 2
ROLE_UPDATED_AT = Qt.ItemDataRole.UserRole + 3
ROLE_IS_ACTIVE = Qt.ItemDataRole.UserRole + 4
ROLE_IS_PINNED = Qt.ItemDataRole.UserRole + 5


class SessionListModel(QAbstractListModel):
    """会话列表数据模型，支持按关键词即时过滤。"""

    def __init__(self, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self._all_chats: list[ChatRecord] = []
        self._visible_chats: list[ChatRecord] = []
        self._projects: dict[str, ProjectRecord] = {}
        self._query = ""

    def set_data(self, chats: list[ChatRecord], projects: dict[str, ProjectRecord]) -> None:
        self._all_chats = list(chats)
        self._projects = dict(projects)
        self._rebuild_visible()

    def set_filter(self, query: str) -> None:
        cleaned = query.strip().lower()
        if cleaned == self._query:
            return
        self._query = cleaned
        self._rebuild_visible()

    def index_of_chat(self, chat_id: str) -> QModelIndex:
        for row, item in enumerate(self._visible_chats):
            if item.id == chat_id:
                return self.index(row, 0)
        return QModelIndex()

    def rowCount(self, parent: QModelIndex = QModelIndex()) -> int:
        if parent.isValid():
            return 0
        return len(self._visible_chats)

    def data(self, index: QModelIndex, role: int = Qt.ItemDataRole.DisplayRole):
        if not index.isValid() or not (0 <= index.row() < len(self._visible_chats)):
            return None
        chat = self._visible_chats[index.row()]
        if role == Qt.ItemDataRole.DisplayRole:
            return chat.title or "新聊天"
        if role == ROLE_CHAT_ID:
            return chat.id
        if role == ROLE_PROJECT_NAME:
            proj = self._projects.get(chat.project_id) if chat.project_id else None
            return proj.name if proj else ""
        if role == ROLE_UPDATED_AT:
            return chat.updated_at or chat.created_at
        if role == ROLE_IS_ACTIVE:
            return bool(chat.active_task_id)
        if role == ROLE_IS_PINNED:
            return bool(chat.pinned)
        return None

    def _rebuild_visible(self) -> None:
        self.beginResetModel()
        if not self._query:
            self._visible_chats = list(self._all_chats)
        else:
            self._visible_chats = [
                chat
                for chat in self._all_chats
                if self._query in (chat.title or "").lower()
                or (
                    chat.project_id
                    and chat.project_id in self._projects
                    and self._query in self._projects[chat.project_id].name.lower()
                )
            ]
        self.endResetModel()


class SessionItemDelegate(QStyledItemDelegate):
    """自绘原生 macOS 风格会话行：圆角选中胶囊、标题省略、右侧相对时间与活跃圆点。"""

    def sizeHint(self, _option: QStyleOptionViewItem, _index: QModelIndex) -> QSize:
        return QSize(200, 44)

    def paint(self, painter: QPainter, option: QStyleOptionViewItem, index: QModelIndex) -> None:
        painter.save()
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)

        rect = QRectF(option.rect).adjusted(2, 2, -2, -2)
        selected = bool(option.state & QStyle.StateFlag.State_Selected)
        hovered = bool(option.state & QStyle.StateFlag.State_MouseOver)

        if selected:
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(QColor(TOKENS.active_bg))
            painter.drawRoundedRect(rect, 8.0, 8.0)
        elif hovered:
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(QColor(TOKENS.hover_bg))
            painter.drawRoundedRect(rect, 8.0, 8.0)

        title = str(index.data(Qt.ItemDataRole.DisplayRole) or "新聊天")
        project_name = str(index.data(ROLE_PROJECT_NAME) or "")
        updated_at = str(index.data(ROLE_UPDATED_AT) or "")
        is_running = bool(index.data(ROLE_IS_ACTIVE))
        is_pinned = bool(index.data(ROLE_IS_PINNED))
        rel_time = format_relative_time(updated_at)

        # 置顶会话左侧点缀一条克制的蓝色竖线，不额外增加冗余角标。
        if is_pinned:
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(QColor(TOKENS.accent))
            painter.drawRoundedRect(QRectF(rect.left() + 2.5, rect.top() + 9.0, 2.5, rect.height() - 18.0), 1.2, 1.2)

        # 右侧时间与运行中蓝点
        right_edge = rect.right() - 9.0
        if is_running:
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(QColor(TOKENS.accent))
            painter.drawEllipse(QRectF(right_edge - 6.0, rect.top() + 10.0, 6.0, 6.0))
            right_edge -= 11.0

        time_font = QFont(option.font)
        time_font.setPixelSize(11)
        time_metrics = QFontMetrics(time_font)
        time_width = time_metrics.horizontalAdvance(rel_time) if rel_time else 0
        if rel_time:
            painter.setFont(time_font)
            painter.setPen(QColor(TOKENS.text_secondary if selected else TOKENS.text_tertiary))
            painter.drawText(
                QRectF(right_edge - time_width, rect.top() + 5.0, time_width, 16.0),
                Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter,
                rel_time,
            )
            right_edge -= time_width + 8.0

        # 标题行
        title_font = QFont(option.font)
        title_font.setPixelSize(13)
        title_font.setWeight(QFont.Weight.DemiBold if selected else QFont.Weight.Medium)
        title_metrics = QFontMetrics(title_font)
        title_avail = max(40, int(right_edge - (rect.left() + 10.0)))
        elided_title = title_metrics.elidedText(title, Qt.TextElideMode.ElideRight, title_avail)
        painter.setFont(title_font)
        painter.setPen(QColor(TOKENS.text_primary if selected else TOKENS.text_body))
        title_y = rect.top() + (5.0 if project_name else 11.0)
        painter.drawText(
            QRectF(rect.left() + 10.0, title_y, title_avail, 18.0),
            Qt.AlignmentFlag.AlignLeft | Qt.AlignmentFlag.AlignVCenter,
            elided_title,
        )

        # 次行：所属项目名（无项目时留白更简洁）
        if project_name:
            sub_font = QFont(option.font)
            sub_font.setPixelSize(11)
            sub_metrics = QFontMetrics(sub_font)
            sub_avail = max(40, int(rect.width() - 20.0))
            elided_sub = sub_metrics.elidedText(project_name, Qt.TextElideMode.ElideRight, sub_avail)
            painter.setFont(sub_font)
            painter.setPen(QColor(TOKENS.text_tertiary))
            painter.drawText(
                QRectF(rect.left() + 10.0, rect.top() + 22.0, sub_avail, 15.0),
                Qt.AlignmentFlag.AlignLeft | Qt.AlignmentFlag.AlignVCenter,
                elided_sub,
            )

        painter.restore()


class SidebarPanel(QWidget):
    """左侧项目与聊天导航面板。"""

    new_chat_requested = Signal()
    chat_selected = Signal(str)  # chat_id
    chat_rename_requested = Signal(str, str)  # chat_id, new_title
    chat_pin_toggled = Signal(str, bool)  # chat_id, pinned
    chat_delete_requested = Signal(str)  # chat_id
    settings_requested = Signal()

    def __init__(self, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self.setObjectName("SidebarPanel")
        self.setMinimumWidth(220)
        self.setMaximumWidth(300)

        layout = QVBoxLayout(self)
        layout.setContentsMargins(12, 14, 12, 12)
        layout.setSpacing(10)

        # 顶栏：品牌名 + 模式标记
        head = QHBoxLayout()
        head.setContentsMargins(4, 0, 2, 2)
        head.setSpacing(7)

        brand = QLabel("行舟", self)
        brand.setObjectName("BrandLabel")
        head.addWidget(brand)

        self._mode_badge = QLabel("连接中", self)
        self._mode_badge.setObjectName("ModeBadge")
        head.addWidget(self._mode_badge)
        head.addStretch(1)
        layout.addLayout(head)

        # 新聊天主入口
        self.new_chat_btn = QPushButton(" 新聊天", self)
        self.new_chat_btn.setObjectName("PrimaryActionBtn")
        self.new_chat_btn.setIcon(svg_icon("new_chat", TOKENS.accent, 15))
        self.new_chat_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.new_chat_btn.setToolTip("新建聊天（⌘N）")
        self.new_chat_btn.clicked.connect(self.new_chat_requested.emit)
        layout.addWidget(self.new_chat_btn)

        # 搜索框
        self.search_input = QLineEdit(self)
        self.search_input.setObjectName("SidebarSearch")
        self.search_input.setPlaceholderText("搜索聊天或项目…")
        self.search_input.setClearButtonEnabled(True)
        layout.addWidget(self.search_input)

        # 列表标题
        section = QLabel("最近", self)
        section.setObjectName("SidebarSectionTitle")
        layout.addWidget(section)

        # 虚拟化会话列表
        self.model = SessionListModel(self)
        self.list_view = QListView(self)
        self.list_view.setObjectName("SessionList")
        self.list_view.setModel(self.model)
        self.list_view.setItemDelegate(SessionItemDelegate(self.list_view))
        self.list_view.setMouseTracking(True)
        self.list_view.setUniformItemSizes(True)
        self.list_view.setVerticalScrollMode(QListView.ScrollMode.ScrollPerPixel)
        self.list_view.setContextMenuPolicy(Qt.ContextMenuPolicy.CustomContextMenu)
        self.list_view.clicked.connect(self._on_clicked)
        self.list_view.customContextMenuRequested.connect(self._on_context_menu)
        layout.addWidget(self.list_view, 1)

        # 左下角独立设置入口（原生 macOS 极简底部栏）
        footer = QWidget(self)
        footer.setObjectName("SidebarFooter")
        footer_layout = QHBoxLayout(footer)
        footer_layout.setContentsMargins(0, 4, 0, 0)
        footer_layout.setSpacing(6)

        self.settings_btn = QPushButton(" 设置", footer)
        self.settings_btn.setObjectName("SidebarSettingsBtn")
        self.settings_btn.setIcon(svg_icon("settings", TOKENS.text_secondary, 15))
        self.settings_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.settings_btn.setToolTip("打开设置（⌘,）")
        self.settings_btn.clicked.connect(self.settings_requested.emit)
        footer_layout.addWidget(self.settings_btn, 1)
        layout.addWidget(footer)

        self.search_input.textChanged.connect(self.model.set_filter)

        # 每分钟轻刷一次相对时间（仅重绘可见区域，无数据重建）。
        self._time_timer = QTimer(self)
        self._time_timer.setInterval(60_000)
        self._time_timer.timeout.connect(self.list_view.viewport().update)
        self._time_timer.start()

    def set_mode_label(self, text: str) -> None:
        self._mode_badge.setText(text)

    def update_sessions(
        self,
        chats: list[ChatRecord],
        projects: dict[str, ProjectRecord],
        active_chat_id: str | None,
    ) -> None:
        self.model.set_data(chats, projects)
        if active_chat_id:
            self.select_chat_id(active_chat_id)

    def select_chat_id(self, chat_id: str) -> None:
        idx = self.model.index_of_chat(chat_id)
        if idx.isValid():
            self.list_view.setCurrentIndex(idx)

    def focus_search(self) -> None:
        self.search_input.setFocus()
        self.search_input.selectAll()

    def _on_clicked(self, index: QModelIndex) -> None:
        chat_id = index.data(ROLE_CHAT_ID)
        if isinstance(chat_id, str) and chat_id:
            self.chat_selected.emit(chat_id)

    def _on_context_menu(self, pos: QPoint) -> None:
        index = self.list_view.indexAt(pos)
        if not index.isValid():
            return
        chat_id = str(index.data(ROLE_CHAT_ID) or "")
        title = str(index.data(Qt.ItemDataRole.DisplayRole) or "新聊天")
        is_pinned = bool(index.data(ROLE_IS_PINNED))
        if not chat_id:
            return

        menu = QMenu(self)
        pin_action = menu.addAction("取消置顶" if is_pinned else "置顶聊天")
        pin_action.triggered.connect(lambda: self.chat_pin_toggled.emit(chat_id, not is_pinned))

        rename_action = menu.addAction("重命名…")
        rename_action.triggered.connect(lambda: self._prompt_rename(chat_id, title))

        menu.addSeparator()
        delete_action = menu.addAction("删除聊天")
        delete_action.triggered.connect(lambda: self._confirm_delete(chat_id, title))
        menu.exec(self.list_view.viewport().mapToGlobal(pos))

    def _prompt_rename(self, chat_id: str, current_title: str) -> None:
        new_title, ok = QInputDialog.getText(self, "重命名聊天", "新标题：", text=current_title)
        if ok and new_title.strip() and new_title.strip() != current_title:
            self.chat_rename_requested.emit(chat_id, new_title.strip())

    def _confirm_delete(self, chat_id: str, title: str) -> None:
        answer = QMessageBox.question(
            self,
            "删除聊天",
            f"确定永久删除「{title}」及其历史消息和图片吗？",
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.Cancel,
            QMessageBox.StandardButton.Cancel,
        )
        if answer == QMessageBox.StandardButton.Yes:
            self.chat_delete_requested.emit(chat_id)
