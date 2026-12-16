"""主窗口（MainWindow）：组装原生 macOS 极简三栏布局并绑定 Store 与 Controller。"""

from __future__ import annotations

from pathlib import Path
import sys

from PySide6.QtCore import QProcess, Qt, QTimer, QUrl
from PySide6.QtGui import QCloseEvent, QDesktopServices, QKeySequence, QShortcut
from PySide6.QtWidgets import (
    QApplication,
    QHBoxLayout,
    QLabel,
    QMainWindow,
    QPushButton,
    QSizePolicy,
    QSplitter,
    QVBoxLayout,
    QWidget,
)

from ..controllers.app_controller import AppController
from ..controllers.store import AppStore
from ..engine.protocol import MessageRecord, TaskInfo, TaskResult
from ..theme import TOKENS, build_stylesheet, svg_icon
from ..ui_prefs import UiPreferences, UiPreferencesStore
from .chat.composer import ComposerWidget
from .chat.thread_view import ThreadView
from .chat.usage_popup import UsageButton
from .provider_settings import SettingsDialog
from .review.review_drawer import ReviewDrawer
from .sidebar.sidebar_panel import SidebarPanel

_STATUS_TEXT = {
    "queued": "排队中",
    "running": "执行中",
    "completed": "已完成",
    "failed": "失败",
    "cancelled": "已停止",
    "interrupted": "运行已中断",
}


class MainWindow(QMainWindow):
    """行舟原生桌面端主窗口：只做装配与信号连线，业务编排全权交给 Controller。"""

    def __init__(
        self,
        store: AppStore,
        controller: AppController,
        ui_prefs_store: UiPreferencesStore | None = None,
        parent: QWidget | None = None,
    ) -> None:
        super().__init__(parent)
        self.store = store
        self.controller = controller
        self._ui_prefs_store = ui_prefs_store
        saved_prefs = ui_prefs_store.load() if ui_prefs_store is not None else UiPreferences()
        self._settings_dialog: SettingsDialog | None = None
        self._ui_font_size = saved_prefs.ui_font_size
        self._content_width = saved_prefs.content_width
        self.setWindowTitle("行舟")
        self.resize(1180, 760)
        self.setMinimumSize(860, 560)

        splitter = QSplitter(Qt.Orientation.Horizontal, self)
        splitter.setChildrenCollapsible(False)
        self.setCentralWidget(splitter)

        # 1. 左侧边栏
        self.sidebar = SidebarPanel(splitter)
        splitter.addWidget(self.sidebar)

        # 2. 中间对话主区
        center = QWidget(splitter)
        center_layout = QVBoxLayout(center)
        center_layout.setContentsMargins(0, 0, 0, 0)
        center_layout.setSpacing(0)

        center_layout.addWidget(self._build_header(center))

        # 顶部提示条（引擎断线重连 / 操作反馈）
        self._banner_host = QWidget(center)
        self._banner_layout = QHBoxLayout(self._banner_host)
        self._banner_layout.setContentsMargins(24, 8, 28, 0)
        self._banner_host.setVisible(False)

        self._notice_banner = QWidget(self._banner_host)
        self._notice_banner.setObjectName("NoticeBanner")
        banner_inner = QHBoxLayout(self._notice_banner)
        banner_inner.setContentsMargins(12, 6, 8, 6)
        banner_inner.setSpacing(8)

        self._notice_text = QLabel(self._notice_banner)
        self._notice_text.setWordWrap(True)
        banner_inner.addWidget(self._notice_text, 1)

        self._reconnect_btn = QPushButton("重新连接", self._notice_banner)
        self._reconnect_btn.setProperty("variant", "outline")
        self._reconnect_btn.setIcon(svg_icon("refresh", TOKENS.text_primary, 13))
        self._reconnect_btn.setVisible(False)
        self._reconnect_btn.clicked.connect(self.controller.restart_engine)
        banner_inner.addWidget(self._reconnect_btn)

        dismiss_btn = QPushButton(self._notice_banner)
        dismiss_btn.setProperty("variant", "ghost")
        dismiss_btn.setIcon(svg_icon("close", TOKENS.text_secondary, 13))
        dismiss_btn.clicked.connect(self._hide_notice)
        banner_inner.addWidget(dismiss_btn)

        self._banner_layout.addWidget(self._notice_banner)
        center_layout.addWidget(self._banner_host)

        # 对话流
        self.thread_view = ThreadView(self.controller.load_remote_image, center)
        center_layout.addWidget(self.thread_view, 1)

        # 底部悬浮输入框
        self.composer = ComposerWidget(self.controller.image_cache, center)
        center_layout.addWidget(self.composer)

        splitter.addWidget(center)

        # 3. 右侧代码审查抽屉（默认隐藏）
        self.review_drawer = ReviewDrawer(splitter)
        self.review_drawer.setVisible(False)
        splitter.addWidget(self.review_drawer)

        splitter.setSizes([246, 680, 340])
        splitter.setStretchFactor(0, 0)
        splitter.setStretchFactor(1, 1)
        splitter.setStretchFactor(2, 0)

        self._notice_timer = QTimer(self)
        self._notice_timer.setSingleShot(True)
        self._notice_timer.setInterval(4500)
        self._notice_timer.timeout.connect(self._hide_notice)

        self._bind_signals()
        self._setup_shortcuts()
        self.apply_appearance(self._ui_font_size, self._content_width, persist=False)

    def _build_header(self, parent: QWidget) -> QWidget:
        header = QWidget(parent)
        header.setObjectName("ChatHeader")
        header.setFixedHeight(50)
        layout = QHBoxLayout(header)
        layout.setContentsMargins(20, 0, 16, 0)
        layout.setSpacing(10)

        self._header_project = QLabel("未选项目", header)
        self._header_project.setObjectName("HeaderProjectPill")
        self._header_project.setSizePolicy(QSizePolicy.Policy.Maximum, QSizePolicy.Policy.Fixed)
        layout.addWidget(self._header_project, 0, Qt.AlignmentFlag.AlignVCenter)

        self._header_title = QLabel("新聊天", header)
        self._header_title.setObjectName("ChatTitleLabel")
        layout.addWidget(self._header_title, 1, Qt.AlignmentFlag.AlignVCenter)

        self._status_pill = QLabel(header)
        self._status_pill.setObjectName("StatusPill")
        self._status_pill.setSizePolicy(QSizePolicy.Policy.Maximum, QSizePolicy.Policy.Fixed)
        self._status_pill.setVisible(False)
        layout.addWidget(self._status_pill, 0, Qt.AlignmentFlag.AlignVCenter)

        self.usage_button = UsageButton(header)
        layout.addWidget(self.usage_button, 0, Qt.AlignmentFlag.AlignVCenter)

        self.settings_button = QPushButton("设置", header)
        self.settings_button.setProperty("variant", "ghost")
        self.settings_button.setVisible(False)
        self.settings_button.clicked.connect(self._open_settings)
        layout.addWidget(self.settings_button, 0, Qt.AlignmentFlag.AlignVCenter)

        self.review_toggle_btn = QPushButton(header)
        self.review_toggle_btn.setProperty("variant", "ghost")
        self.review_toggle_btn.setIcon(svg_icon("review", TOKENS.text_secondary, 15))
        self.review_toggle_btn.setToolTip("切换代码审查面板")
        self.review_toggle_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.review_toggle_btn.clicked.connect(self.toggle_review_drawer)
        layout.addWidget(self.review_toggle_btn, 0, Qt.AlignmentFlag.AlignVCenter)

        return header

    def _open_settings(self) -> None:
        if self._settings_dialog is not None:
            self._settings_dialog.raise_()
            return
        can_provider_settings = self.store.connected and self.store.capabilities.provider_settings
        dialog = SettingsDialog(
            self,
            ui_font_size=self._ui_font_size,
            content_width=self._content_width,
            provider_settings_enabled=can_provider_settings,
        )
        self._settings_dialog = dialog
        dialog.setAttribute(Qt.WidgetAttribute.WA_DeleteOnClose)
        dialog.appearance_changed.connect(self.apply_appearance)
        dialog.requested.connect(self.controller.request_settings)
        self.controller.settings_received.connect(dialog.receive)
        self.controller.settings_failed.connect(dialog.show_error)
        dialog.finished.connect(self._close_settings)
        dialog.open()
        if can_provider_settings:
            dialog.request("config.get", {})

    def apply_appearance(self, ui_font_size: int, content_width: int, *, persist: bool = True) -> None:
        """实时更新字号与阅读列宽，并持久化到本地偏好文件，不中断当前任务。"""
        self._ui_font_size = ui_font_size
        self._content_width = content_width
        self.thread_view.set_content_width(content_width)
        self.composer.set_content_width(content_width)
        app = QApplication.instance()
        if app is not None:
            app.setStyleSheet(build_stylesheet(ui_font_size))
        if persist and self._ui_prefs_store is not None:
            self._ui_prefs_store.save(UiPreferences(ui_font_size=ui_font_size, content_width=content_width))

    def _close_settings(self, _result: int) -> None:
        self._settings_dialog = None

    def _bind_signals(self) -> None:
        # UI -> Controller
        self.sidebar.new_chat_requested.connect(self.controller.create_new_chat)
        self.sidebar.chat_selected.connect(self.controller.select_chat)
        self.sidebar.chat_rename_requested.connect(self.controller.rename_chat)
        self.sidebar.chat_pin_toggled.connect(self.controller.set_chat_pinned)
        self.sidebar.chat_delete_requested.connect(self.controller.delete_chat)
        self.sidebar.settings_requested.connect(self._open_settings)

        self.composer.send_requested.connect(self.controller.send_message)
        self.composer.cancel_requested.connect(self.controller.cancel_active_task)
        self.composer.project_selected.connect(self.controller.set_active_chat_project)
        self.composer.project_folder_added.connect(self.controller.add_project)
        self.composer.model_selected.connect(self.controller.select_model)
        self.composer.reasoning_selected.connect(self.controller.set_reasoning_effort)
        self.composer.image_added.connect(self.controller.add_draft_image)
        self.composer.image_removed.connect(self.controller.remove_draft_image)
        self.composer.draft_text_changed.connect(self._on_draft_text_edited)
        self.composer.notice_requested.connect(self._show_notice)

        self.thread_view.file_clicked.connect(self._open_review_for_file)
        self.thread_view.file_open_requested.connect(self.open_project_file)
        self.thread_view.file_reveal_requested.connect(self.reveal_project_file)
        self.thread_view.undo_requested.connect(self._on_undo_requested)
        self.review_drawer.undo_requested.connect(self._on_undo_requested)
        self.review_drawer.file_open_requested.connect(self.open_project_file)
        self.review_drawer.file_reveal_requested.connect(self.reveal_project_file)
        self.review_drawer.close_requested.connect(lambda: self.review_drawer.setVisible(False))

        # Store -> UI
        self.store.connection_changed.connect(self._on_connection_changed)
        self.store.projects_changed.connect(self._refresh_sidebar_and_header)
        self.store.chats_changed.connect(self._refresh_sidebar_and_header)
        self.store.active_chat_changed.connect(self._on_active_chat_changed)
        self.store.chat_updated.connect(self._on_chat_updated)
        self.store.messages_reset.connect(self._on_messages_reset)
        self.store.message_added.connect(self._on_message_added)
        self.store.message_text_updated.connect(self._on_message_text_updated)
        self.store.task_updated.connect(self._on_task_updated)
        self.store.tool_status_changed.connect(self._on_tool_status_changed)
        self.store.task_result_changed.connect(self._on_task_result_changed)
        self.store.models_changed.connect(self._refresh_models)
        self.store.active_model_changed.connect(lambda _mid: self._refresh_models())
        self.store.draft_changed.connect(self._on_draft_changed)
        self.store.notice_raised.connect(self._show_notice)

    def _setup_shortcuts(self) -> None:
        QShortcut(QKeySequence("Ctrl+N"), self, activated=self.controller.create_new_chat)
        QShortcut(QKeySequence("Ctrl+F"), self, activated=self.sidebar.focus_search)
        QShortcut(QKeySequence("Ctrl+,"), self, activated=self._open_settings)

    def toggle_review_drawer(self) -> None:
        next_visible = not self.review_drawer.isVisible()
        self.review_drawer.setVisible(next_visible)
        if next_visible and self.store.active_chat_id:
            self.review_drawer.set_result(self.store.latest_result_for_chat(self.store.active_chat_id))

    def _open_review_for_file(self, task_id: str, file_path: str) -> None:
        result = self.store.results_by_task.get(task_id)
        self.review_drawer.set_result(result, focus_path=file_path)
        self.review_drawer.setVisible(True)

    def resolve_project_file(self, task_id: str, rel_path: str) -> Path | None:
        """把任务产物相对路径安全解析到所属项目目录内，阻止路径越界。"""
        task = self.store.tasks_by_id.get(task_id)
        project_id = task.project_id if task and task.project_id else None
        if project_id is None and self.store.active_chat is not None:
            project_id = self.store.active_chat.project_id
        project = self.store.projects.get(project_id) if project_id else None
        if project is None:
            return None
        root = Path(project.path).resolve()
        candidate = (root / rel_path).resolve()
        try:
            candidate.relative_to(root)
        except ValueError:
            return None
        return candidate if candidate.exists() else None

    def open_project_file(self, task_id: str, rel_path: str) -> bool:
        """用系统默认应用或浏览器打开本地产物（如 HTML / SVG / Word）。"""
        resolved = self.resolve_project_file(task_id, rel_path)
        if resolved is None:
            self._show_notice("warn", f"未在项目目录中找到文件：{rel_path}")
            return False
        opened = QDesktopServices.openUrl(QUrl.fromLocalFile(str(resolved)))
        if not opened:
            self._show_notice("warn", f"无法调用默认应用打开：{resolved.name}")
        return opened

    def reveal_project_file(self, task_id: str, rel_path: str) -> bool:
        """在 macOS Finder 中选中该产物文件。"""
        resolved = self.resolve_project_file(task_id, rel_path)
        if resolved is None:
            self._show_notice("warn", f"未在项目目录中找到文件：{rel_path}")
            return False
        if sys.platform == "darwin":
            return QProcess.startDetached("/usr/bin/open", ["-R", str(resolved)])
        return QDesktopServices.openUrl(QUrl.fromLocalFile(str(resolved.parent)))

    def _on_undo_requested(self, task_id: str) -> None:
        if self.store.active_chat_id:
            self.controller.undo_task(self.store.active_chat_id, task_id)

    def _on_connection_changed(self, connected: bool, reason: str) -> None:
        # 设置入口已固定在侧栏左下角，顶栏不再重复露出“设置”按钮以免显得杂乱。
        self.settings_button.setVisible(False)
        if connected and self.store.hello:
            mode_text = "模拟" if self.store.hello.mode == "mock" else "本地"
            self.sidebar.set_mode_label(mode_text)
            self.composer.set_mock_mode(self.store.hello.mode == "mock")
            self.composer.set_limits(self.store.limits.max_image_bytes)
            self.composer.set_can_send(self.store.capabilities.chat_send)
            self._reconnect_btn.setVisible(False)
            self._hide_notice()
        else:
            self.sidebar.set_mode_label("已断开")
            self.composer.set_can_send(False)
            self.composer.set_running(False)
            self._reconnect_btn.setVisible(True)
            self._show_notice("error", reason or "与引擎的连接已断开。", persistent=True)

    def _refresh_sidebar_and_header(self) -> None:
        self.sidebar.update_sessions(
            self.store.ordered_chats(),
            self.store.projects,
            self.store.active_chat_id,
        )
        self._sync_active_header_and_composer()

    def _on_active_chat_changed(self, chat_id: str) -> None:
        result = self.store.latest_result_for_chat(chat_id) if chat_id else None
        self.usage_button.set_usage(result.usage if result else None)
        if chat_id:
            self.sidebar.select_chat_id(chat_id)
            self.thread_view.set_messages(
                chat_id,
                self.store.messages_for(chat_id),
                self.store.results_by_task,
            )
            self.composer.set_draft(self.store.draft_text(chat_id), self.store.draft_images(chat_id))
            self.composer.focus_input()
        else:
            self.thread_view.set_messages("", [])
            self.composer.set_draft("", [])
        self._sync_active_header_and_composer()
        if self.review_drawer.isVisible():
            self.review_drawer.set_result(self.store.latest_result_for_chat(chat_id) if chat_id else None)

    def _on_chat_updated(self, chat_id: str) -> None:
        if chat_id == self.store.active_chat_id:
            self._sync_active_header_and_composer()

    def _sync_active_header_and_composer(self) -> None:
        chat = self.store.active_chat
        projects = self.store.ordered_projects()
        if chat is None:
            self._header_title.setText("新聊天")
            self._header_project.setText("未选项目")
            self._set_status_pill(None)
            self.composer.set_projects(projects, None)
            self.composer.set_running(False)
            return

        self._header_title.setText(chat.title or "新聊天")
        proj = self.store.projects.get(chat.project_id) if chat.project_id else None
        self._header_project.setText(proj.name if proj else "未选项目")
        self._header_project.setToolTip(proj.path if proj else "当前聊天未绑定项目")
        self.composer.set_projects(projects, chat.project_id)

        if proj is not None:
            self.thread_view.set_empty_subtitle(f"当前在项目「{proj.name}」中工作，可读取文件、搜索或粘贴截图。")
        else:
            self.thread_view.set_empty_subtitle("直接提问、联网搜索或粘贴截图，也可随时为对话选择项目目录。")

        active_task = self.store.active_task_for_chat(chat.id)
        self.composer.set_running(bool(active_task and active_task.is_active))
        if active_task:
            self._set_status_pill(active_task.status)
        else:
            self._set_status_pill(None)

    def _set_status_pill(self, status: str | None) -> None:
        # 正常完成后顶栏保持安静，只在运行中、中断、停止或失败时显示轻提示。
        if not status or status == "completed":
            self._status_pill.setVisible(False)
            return
        self._status_pill.setText(_STATUS_TEXT.get(status, status))
        self._status_pill.setProperty("state", status)
        self._status_pill.style().unpolish(self._status_pill)
        self._status_pill.style().polish(self._status_pill)
        self._status_pill.setVisible(True)

    def _on_messages_reset(self, chat_id: str) -> None:
        if chat_id == self.store.active_chat_id:
            self.thread_view.set_messages(chat_id, self.store.messages_for(chat_id), self.store.results_by_task)

    def _on_message_added(self, chat_id: str, message: MessageRecord) -> None:
        if chat_id == self.store.active_chat_id:
            self.thread_view.add_message(chat_id, message, self.store.messages_for(chat_id))

    def _on_message_text_updated(self, chat_id: str, message_id: str, full_text: str) -> None:
        if chat_id == self.store.active_chat_id:
            self.thread_view.update_message_text(chat_id, message_id, full_text)

    def _on_task_updated(self, chat_id: str, task: TaskInfo) -> None:
        if chat_id != self.store.active_chat_id:
            return
        self.composer.set_running(task.is_active)
        self._set_status_pill(task.status)
        if task.error:
            err_msg: str | None = task.error.message
        elif task.status == "interrupted":
            err_msg = "上次任务因进程退出而中断，已保留已生成的部分回复。"
        else:
            err_msg = None
        self.thread_view.update_task_error(task.id, err_msg)

    def _on_tool_status_changed(self, chat_id: str, tool_name: str, status: str) -> None:
        if chat_id == self.store.active_chat_id:
            self.thread_view.set_tool_status(tool_name, status)

    def _on_task_result_changed(self, chat_id: str, result: TaskResult) -> None:
        if chat_id != self.store.active_chat_id:
            return
        self.thread_view.update_task_result(result)
        latest = self.store.latest_result_for_chat(chat_id)
        self.usage_button.set_usage(latest.usage if latest else None)
        if self.review_drawer.isVisible():
            self.review_drawer.set_result(result)

    def _refresh_models(self) -> None:
        self.composer.set_models(self.store.models, self.store.active_model_id)

    def _on_draft_text_edited(self, text: str) -> None:
        self.store.set_draft_text(self.store.active_chat_id, text)

    def _on_draft_changed(self, chat_id: str) -> None:
        current = self.store.active_chat_id or ""
        if chat_id == current:
            self.composer.set_draft(self.store.draft_text(self.store.active_chat_id), self.store.draft_images(self.store.active_chat_id))

    def _show_notice(self, level: str, text: str, persistent: bool = False) -> None:
        self._notice_text.setText(text)
        self._notice_banner.setProperty("level", level)
        self._notice_banner.style().unpolish(self._notice_banner)
        self._notice_banner.style().polish(self._notice_banner)
        self._banner_host.setVisible(True)
        if persistent:
            self._notice_timer.stop()
        else:
            self._notice_timer.start()

    def _hide_notice(self) -> None:
        self._notice_timer.stop()
        self._banner_host.setVisible(False)

    def closeEvent(self, event: QCloseEvent) -> None:
        self.controller.shutdown()
        super().closeEvent(event)
