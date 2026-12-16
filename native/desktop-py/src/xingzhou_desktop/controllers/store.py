"""桌面端集中状态容器（AppStore）。

持久业务事实以 Go 引擎为准；Store 负责缓存当前窗口展示所需的数据，
合并高频流式文本刷新，并通过细粒度 Qt 信号通知对应界面组件更新。
"""

from __future__ import annotations

from PySide6.QtCore import QObject, QTimer, Signal

from ..engine.protocol import (
    ChatRecord,
    EngineCapabilities,
    EngineLimits,
    FileDiff,
    HelloResult,
    ImageAttachment,
    MessageRecord,
    ModelInfo,
    ProjectRecord,
    TaskInfo,
    TaskResult,
    WebSource,
)


NEW_CHAT_DRAFT_KEY = "__new_chat__"


class AppStore(QObject):
    """单向数据流状态仓库。"""

    connection_changed = Signal(bool, str)  # connected, status_message
    projects_changed = Signal()
    chats_changed = Signal()
    active_chat_changed = Signal(str)  # chat_id（空字符串表示无选中）
    chat_updated = Signal(str)  # chat_id
    messages_reset = Signal(str)  # chat_id
    message_added = Signal(str, object)  # chat_id, MessageRecord
    message_text_updated = Signal(str, str, str)  # chat_id, message_id, full_text
    task_updated = Signal(str, object)  # chat_id, TaskInfo
    tool_status_changed = Signal(str, str, str)  # chat_id, tool_name, status
    task_result_changed = Signal(str, object)  # chat_id, TaskResult
    models_changed = Signal()
    active_model_changed = Signal(str)
    draft_changed = Signal(str)  # chat_id
    notice_raised = Signal(str, str)  # level: info|warn|error, text

    def __init__(self, flush_interval_ms: int = 35, parent: QObject | None = None) -> None:
        super().__init__(parent)
        self.connected: bool = False
        self.connection_message: str = "正在连接引擎…"
        self.hello: HelloResult | None = None

        self.projects: dict[str, ProjectRecord] = {}
        self.project_order: list[str] = []

        self.chats: dict[str, ChatRecord] = {}
        self.chat_order: list[str] = []
        self.active_chat_id: str | None = None

        self.messages_by_chat: dict[str, list[MessageRecord]] = {}
        self.tasks_by_id: dict[str, TaskInfo] = {}
        self.results_by_task: dict[str, TaskResult] = {}
        self.tool_status_by_chat: dict[str, tuple[str, str] | None] = {}
        self.last_seq_by_task: dict[str, int] = {}

        self.models: list[ModelInfo] = []
        self.active_model_id: str | None = None
        # 输入框底部单次/会话级推理等级覆盖（空字符串表示沿用模型默认）
        self.reasoning_effort_override: str = ""

        # 每个会话独立保留草稿文本与待发送图片，切会话不丢失。
        self.draft_text_by_chat: dict[str, str] = {}
        self.draft_images_by_chat: dict[str, list[ImageAttachment]] = {}

        # 流式 delta 批量刷新缓冲，避免逐字触发 Qt 重排。
        self._dirty_messages: dict[tuple[str, str], str] = {}
        self._flush_timer = QTimer(self)
        self._flush_timer.setSingleShot(True)
        self._flush_timer.setInterval(flush_interval_ms)
        self._flush_timer.timeout.connect(self.flush_deltas)

    @property
    def capabilities(self) -> EngineCapabilities:
        return self.hello.capabilities if self.hello else EngineCapabilities()

    @property
    def limits(self) -> EngineLimits:
        return self.hello.limits if self.hello else EngineLimits()

    @property
    def active_chat(self) -> ChatRecord | None:
        if not self.active_chat_id:
            return None
        return self.chats.get(self.active_chat_id)

    @property
    def active_model(self) -> ModelInfo | None:
        if not self.active_model_id:
            return None
        for model in self.models:
            if model.id == self.active_model_id:
                return model
        return None

    def ordered_projects(self) -> list[ProjectRecord]:
        return [self.projects[pid] for pid in self.project_order if pid in self.projects]

    def ordered_chats(self) -> list[ChatRecord]:
        """侧栏置顶优先，同组按最近更新时间倒序展示。"""
        items = [self.chats[cid] for cid in self.chat_order if cid in self.chats]
        return sorted(items, key=lambda item: (item.pinned, item.updated_at, item.created_at), reverse=True)

    def messages_for(self, chat_id: str) -> list[MessageRecord]:
        return self.messages_by_chat.get(chat_id, [])

    def active_task_for_chat(self, chat_id: str) -> TaskInfo | None:
        chat = self.chats.get(chat_id)
        if not chat or not chat.active_task_id:
            return None
        return self.tasks_by_id.get(chat.active_task_id)

    def latest_result_for_chat(self, chat_id: str) -> TaskResult | None:
        messages = self.messages_by_chat.get(chat_id, [])
        for msg in reversed(messages):
            if msg.task_id and msg.task_id in self.results_by_task:
                return self.results_by_task[msg.task_id]
        return None

    def set_connected(self, hello: HelloResult) -> None:
        self.hello = hello
        self.connected = True
        self.connection_message = ""
        if not hello.capabilities.persistence:
            # 模拟或无持久化模式重启后，旧进程的 ID 和事件游标全部废弃。
            self.reset_ephemeral_state()
        else:
            # 持久化模式重启后清空旧进程内存里的事件游标与运行态缓存，保留 active_chat_id 供重载。
            self._flush_timer.stop()
            self._dirty_messages.clear()
            self.tasks_by_id.clear()
            self.tool_status_by_chat.clear()
            self.last_seq_by_task.clear()
        self.connection_changed.emit(True, "")

    def set_disconnected(self, reason: str) -> None:
        self.flush_deltas()
        self.connected = False
        self.connection_message = reason
        self.connection_changed.emit(False, reason)

    def reset_ephemeral_state(self) -> None:
        self._flush_timer.stop()
        self._dirty_messages.clear()
        self.projects.clear()
        self.project_order.clear()
        self.chats.clear()
        self.chat_order.clear()
        self.active_chat_id = None
        self.messages_by_chat.clear()
        self.tasks_by_id.clear()
        self.results_by_task.clear()
        self.tool_status_by_chat.clear()
        self.last_seq_by_task.clear()
        self.models.clear()
        self.active_model_id = None

    def set_projects(self, items: list[ProjectRecord]) -> None:
        self.projects = {item.id: item for item in items}
        self.project_order = [item.id for item in items]
        self.projects_changed.emit()

    def upsert_project(self, item: ProjectRecord) -> None:
        is_new = item.id not in self.projects
        self.projects[item.id] = item
        if is_new:
            self.project_order.append(item.id)
        self.projects_changed.emit()

    def set_chats(self, items: list[ChatRecord]) -> None:
        self.chats = {item.id: item for item in items}
        self.chat_order = [item.id for item in items]
        self.chats_changed.emit()

    def upsert_chat(self, item: ChatRecord) -> None:
        is_new = item.id not in self.chats
        self.chats[item.id] = item
        if is_new:
            self.chat_order.append(item.id)
            self.chats_changed.emit()
        else:
            self.chat_updated.emit(item.id)
            self.chats_changed.emit()

    def remove_chat(self, chat_id: str) -> None:
        if chat_id not in self.chats:
            return
        self.chats.pop(chat_id, None)
        self.chat_order = [cid for cid in self.chat_order if cid != chat_id]
        self.messages_by_chat.pop(chat_id, None)
        self.draft_text_by_chat.pop(chat_id, None)
        self.draft_images_by_chat.pop(chat_id, None)
        self.tool_status_by_chat.pop(chat_id, None)
        if self.active_chat_id == chat_id:
            remaining = self.ordered_chats()
            next_id = remaining[0].id if remaining else None
            self.set_active_chat(next_id)
        self.chats_changed.emit()

    def set_active_chat(self, chat_id: str | None) -> None:
        if self.active_chat_id == chat_id:
            return
        self.flush_deltas()
        self.active_chat_id = chat_id
        self.active_chat_changed.emit(chat_id or "")

    def set_messages(self, chat_id: str, messages: list[MessageRecord]) -> None:
        self.messages_by_chat[chat_id] = list(messages)
        self.messages_reset.emit(chat_id)

    def upsert_message(self, chat_id: str, message: MessageRecord) -> None:
        items = self.messages_by_chat.setdefault(chat_id, [])
        for idx, existing in enumerate(items):
            if existing.id == message.id:
                items[idx] = message
                self.message_text_updated.emit(chat_id, message.id, message.text)
                return
        items.append(message)
        self.message_added.emit(chat_id, message)

    def append_message_delta(self, chat_id: str, message_id: str, delta: str) -> None:
        if not delta:
            return
        items = self.messages_by_chat.setdefault(chat_id, [])
        target: MessageRecord | None = None
        for msg in reversed(items):
            if msg.id == message_id:
                target = msg
                break
        if target is None:
            target = MessageRecord(id=message_id, role="assistant", text=delta)
            items.append(target)
            self.message_added.emit(chat_id, target)
            return

        target.text += delta
        self._dirty_messages[(chat_id, message_id)] = target.text
        if not self._flush_timer.isActive():
            self._flush_timer.start()

    def replace_message_text(self, chat_id: str, message_id: str, text: str) -> None:
        items = self.messages_by_chat.setdefault(chat_id, [])
        for msg in reversed(items):
            if msg.id == message_id:
                msg.text = text
                self._dirty_messages.pop((chat_id, message_id), None)
                self.message_text_updated.emit(chat_id, message_id, text)
                return

    def flush_deltas(self) -> None:
        """立刻把节流队列中的流式正文同步到界面。"""
        if self._flush_timer.isActive():
            self._flush_timer.stop()
        if not self._dirty_messages:
            return
        batch = list(self._dirty_messages.items())
        self._dirty_messages.clear()
        for (chat_id, message_id), full_text in batch:
            self.message_text_updated.emit(chat_id, message_id, full_text)

    def set_task(self, task: TaskInfo) -> None:
        self.tasks_by_id[task.id] = task
        chat = self.chats.get(task.chat_id)
        if chat is not None:
            next_active = task.id if task.is_active else (None if chat.active_task_id == task.id else chat.active_task_id)
            if next_active != chat.active_task_id:
                self.chats[chat.id] = ChatRecord(
                    id=chat.id,
                    title=chat.title,
                    project_id=chat.project_id,
                    created_at=chat.created_at,
                    updated_at=chat.updated_at,
                    active_task_id=next_active,
                    pinned=chat.pinned,
                )
                self.chat_updated.emit(chat.id)
                self.chats_changed.emit()
        self.task_updated.emit(task.chat_id, task)

    def set_tool_status(self, chat_id: str, tool_name: str, status: str) -> None:
        self.tool_status_by_chat[chat_id] = (tool_name, status) if status else None
        self.tool_status_changed.emit(chat_id, tool_name, status)

    def set_task_result(self, chat_id: str, result: TaskResult) -> None:
        self.results_by_task[result.task_id] = result
        self.task_result_changed.emit(chat_id, result)

    def merge_preview_file(self, chat_id: str, task_id: str, file_diff: FileDiff) -> None:
        existing = self.results_by_task.get(task_id) or TaskResult(task_id=task_id)
        files = [f for f in existing.files if f.path != file_diff.path]
        files.append(file_diff)
        updated = TaskResult(task_id=task_id, files=tuple(files), sources=existing.sources, undo=existing.undo)
        self.set_task_result(chat_id, updated)

    def merge_search_source(self, chat_id: str, task_id: str, source: WebSource) -> None:
        existing = self.results_by_task.get(task_id) or TaskResult(task_id=task_id)
        sources = [s for s in existing.sources if s.url != source.url]
        sources.append(source)
        updated = TaskResult(task_id=task_id, files=existing.files, sources=tuple(sources), undo=existing.undo)
        self.set_task_result(chat_id, updated)

    def set_models(self, models: list[ModelInfo]) -> None:
        self.models = list(models)
        self.models_changed.emit()

    def set_active_model(self, model_id: str | None) -> None:
        self.active_model_id = model_id
        self.active_model_changed.emit(model_id or "")

    def draft_key(self, chat_id: str | None) -> str:
        return chat_id if chat_id else NEW_CHAT_DRAFT_KEY

    def draft_text(self, chat_id: str | None) -> str:
        return self.draft_text_by_chat.get(self.draft_key(chat_id), "")

    def set_draft_text(self, chat_id: str | None, text: str) -> None:
        self.draft_text_by_chat[self.draft_key(chat_id)] = text

    def draft_images(self, chat_id: str | None) -> list[ImageAttachment]:
        return list(self.draft_images_by_chat.get(self.draft_key(chat_id), []))

    def set_draft_images(self, chat_id: str | None, images: list[ImageAttachment]) -> None:
        key = self.draft_key(chat_id)
        self.draft_images_by_chat[key] = list(images)
        self.draft_changed.emit(chat_id or "")

    def clear_draft(self, chat_id: str | None) -> None:
        key = self.draft_key(chat_id)
        self.draft_text_by_chat.pop(key, None)
        self.draft_images_by_chat.pop(key, None)
        self.draft_changed.emit(chat_id or "")

    def raise_notice(self, level: str, message: str) -> None:
        self.notice_raised.emit(level, message)
