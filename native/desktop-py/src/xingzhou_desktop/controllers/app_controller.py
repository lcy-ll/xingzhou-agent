"""应用主控制器：编排用户意图、Go 引擎调用、事件去重与恢复逻辑。"""

from __future__ import annotations

import base64
from dataclasses import replace
from typing import Any, Callable
import uuid

from PySide6.QtCore import QObject, QSize, Signal
from PySide6.QtGui import QPixmap

from ..engine.client import EngineClient
from ..engine.image_loader import AsyncImageCache
from ..engine.protocol import (
    ChatRecord,
    CommandOutput,
    ContextUsage,
    EngineError,
    FileDiff,
    HelloResult,
    ImageAttachment,
    MessageRecord,
    ModelInfo,
    ProjectRecord,
    PROTOCOL_VERSION,
    TaskEvent,
    TaskInfo,
    TaskResult,
    TaskSnapshot,
    WebSource,
)
from .store import AppStore


class AppController(QObject):
    """把界面信号翻译为协议请求，并按序写回 AppStore。"""

    settings_received = Signal(str, object)
    settings_failed = Signal(str)

    def __init__(
        self,
        client: EngineClient,
        store: AppStore,
        image_cache: AsyncImageCache,
        parent: QObject | None = None,
    ) -> None:
        super().__init__(parent)
        self.client = client
        self.store = store
        self.image_cache = image_cache

        # 防止快速切换会话时，先发起、后返回的异步分页覆盖新选中的会话。
        self._chat_load_generation = 0
        self._subscribed_tasks: set[str] = set()
        # 持久化模式（core）重启引擎后，优先重新打开上次所在会话。
        self._preferred_chat_id: str | None = None

        self.client.connected.connect(self._on_connected)
        self.client.disconnected.connect(self._on_disconnected)
        self.client.event_received.connect(self._on_event)
        self.client.subscription_error.connect(self._on_subscription_error)

    def start(self) -> None:
        self.client.start()

    def restart_engine(self) -> None:
        if self.store.active_chat_id:
            self._preferred_chat_id = self.store.active_chat_id
        self._subscribed_tasks.clear()
        self.image_cache.clear()
        self.store.set_disconnected("正在重启引擎…")
        self.client.restart()

    def shutdown(self) -> None:
        self._subscribed_tasks.clear()
        self.client.stop()

    def _on_connected(self, hello: HelloResult) -> None:
        self._subscribed_tasks.clear()
        self.store.set_connected(hello)
        self.refresh_initial_state()

    def _on_disconnected(self, reason: str) -> None:
        self._subscribed_tasks.clear()
        self.store.set_disconnected(reason)

    def refresh_initial_state(self) -> None:
        """握手成功后并行加载项目、会话、模型列表和当前模型设置。"""
        caps = self.store.capabilities
        if caps.projects:
            self.client.request(
                "project.list",
                on_success=self._on_projects_loaded,
                on_error=self._report_error,
            )
        if caps.model_settings:
            self.client.request(
                "model.list",
                on_success=self._on_models_loaded,
                on_error=self._report_error,
            )
            self.client.request(
                "model.settings.get",
                on_success=lambda raw: self.store.set_active_model(
                    raw.get("modelId") if isinstance(raw, dict) else None
                ),
                on_error=self._report_error,
            )
        if caps.chats:
            self._load_all_chats(select_default=True)

    def _on_projects_loaded(self, raw: Any) -> None:
        if isinstance(raw, list):
            self.store.set_projects([ProjectRecord.from_dict(item) for item in raw])

    def _on_models_loaded(self, raw: Any) -> None:
        if isinstance(raw, list):
            self.store.set_models([ModelInfo.from_dict(item) for item in raw])

    def request_settings(self, method: str, payload: dict) -> None:
        def received(raw: Any) -> None:
            self.settings_received.emit(method, raw)
            if method in ("provider.save", "provider.remove", "search.settings.set"):
                self.client.request(
                    "hello", {"protocolVersion": PROTOCOL_VERSION},
                    on_success=self._refresh_configured_models, on_error=self._report_error,
                )

        self.client.request(method, payload, on_success=received, on_error=lambda err: self.settings_failed.emit(err.message))

    def _refresh_configured_models(self, raw: Any) -> None:
        if not isinstance(raw, dict):
            return
        self.store.set_connected(HelloResult.from_dict(raw))
        self.client.request("model.list", on_success=self._on_models_loaded, on_error=self._report_error)
        self.client.request(
            "model.settings.get",
            on_success=lambda value: self.store.set_active_model(value.get("modelId")),
            on_error=self._report_error,
        )

    def _load_all_chats(self, select_default: bool = False) -> None:
        collected: list[ChatRecord] = []

        def fetch_page(cursor: str | None) -> None:
            params: dict[str, Any] = {"limit": self.store.limits.max_page_size}
            if cursor is not None:
                params["cursor"] = cursor

            def on_page(raw: Any) -> None:
                if not isinstance(raw, dict):
                    return
                items = [ChatRecord.from_dict(entry) for entry in (raw.get("items") or [])]
                collected.extend(items)
                next_cursor = raw.get("nextCursor")
                if next_cursor:
                    fetch_page(str(next_cursor))
                    return
                self.store.set_chats(collected)
                if select_default and collected:
                    ordered = self.store.ordered_chats()
                    if (
                        self.store.capabilities.persistence
                        and self._preferred_chat_id
                        and self._preferred_chat_id in self.store.chats
                    ):
                        target = self._preferred_chat_id
                    else:
                        target = ordered[0].id
                    self.select_chat(target)
                elif select_default and not collected:
                    self.store.set_active_chat(None)

            self.client.request("chat.list", params, on_success=on_page, on_error=self._report_error)

        fetch_page(None)

    def select_chat(self, chat_id: str) -> None:
        """选中会话并加载消息历史、产物与活跃任务快照。"""
        if chat_id not in self.store.chats:
            return
        self._preferred_chat_id = chat_id
        self.store.set_active_chat(chat_id)
        self._chat_load_generation += 1
        generation = self._chat_load_generation

        collected: list[MessageRecord] = []

        def fetch_messages(cursor: str | None) -> None:
            params: dict[str, Any] = {"chatId": chat_id, "limit": self.store.limits.max_page_size}
            if cursor is not None:
                params["cursor"] = cursor

            def on_page(raw: Any) -> None:
                if generation != self._chat_load_generation:
                    return
                if not isinstance(raw, dict):
                    return
                items = [MessageRecord.from_dict(entry) for entry in (raw.get("items") or [])]
                collected.extend(items)
                next_cursor = raw.get("nextCursor")
                if next_cursor:
                    fetch_messages(str(next_cursor))
                    return
                self.store.set_messages(chat_id, collected)
                self._sync_chat_tasks(chat_id, collected)

            self.client.request("chat.messages", params, on_success=on_page, on_error=self._report_error)

        fetch_messages(None)

    def _sync_chat_tasks(self, chat_id: str, messages: list[MessageRecord]) -> None:
        """同步正在运行任务的快照与订阅，并恢复末次任务状态（含 interrupted）与产物。"""
        chat = self.store.chats.get(chat_id)
        active_id = chat.active_task_id if chat else None
        if active_id:
            self._recover_task_snapshot(chat_id, active_id, subscribe_if_active=True)

        # 为历史里最后一条带 task_id 的助手消息拉取状态快照与产物（文件/来源/用量/命令/中断态）。
        for msg in reversed(messages):
            if msg.role == "assistant" and msg.task_id:
                if msg.task_id != active_id:
                    self._recover_task_snapshot(chat_id, msg.task_id, subscribe_if_active=False)
                break

    def create_new_chat(self) -> None:
        """创建新聊天：默认沿用当前会话的项目（无项目则传 null）。"""
        current = self.store.active_chat
        project_id = current.project_id if current else None

        def on_created(raw: Any) -> None:
            if not isinstance(raw, dict):
                return
            chat = ChatRecord.from_dict(raw)
            self._preferred_chat_id = chat.id
            self.store.upsert_chat(chat)
            self.store.set_messages(chat.id, [])
            self.store.set_active_chat(chat.id)

        self.client.request(
            "chat.create",
            {"projectId": project_id},
            on_success=on_created,
            on_error=self._report_error,
        )

    def add_project(self, path: str, name: str | None = None, bind_to_active: bool = True) -> None:
        """登记本地文件夹为项目，并按需绑定到当前对话。"""
        params: dict[str, Any] = {"path": path}
        if name:
            params["name"] = name

        def on_added(raw: Any) -> None:
            if not isinstance(raw, dict):
                return
            project = ProjectRecord.from_dict(raw)
            self.store.upsert_project(project)
            if bind_to_active and self.store.active_chat_id:
                self.set_active_chat_project(project.id)

        self.client.request("project.add", params, on_success=on_added, on_error=self._report_error)

    def set_active_chat_project(self, project_id: str | None) -> None:
        """为当前对话加入、切换或清除项目；运行中遇到 busy 保持原项目并提示。"""
        chat_id = self.store.active_chat_id
        if not chat_id:
            return

        def on_updated(raw: Any) -> None:
            if not isinstance(raw, dict):
                return
            chat = ChatRecord.from_dict(raw)
            self.store.upsert_chat(chat)

        self.client.request(
            "chat.setProject",
            {"chatId": chat_id, "projectId": project_id},
            on_success=on_updated,
            on_error=self._report_error,
        )

    def select_model(self, model_id: str) -> None:
        def on_set(raw: Any) -> None:
            if isinstance(raw, dict):
                self.store.set_active_model(raw.get("modelId"))

        self.client.request(
            "model.settings.set",
            {"modelId": model_id},
            on_success=on_set,
            on_error=self._report_error,
        )

    def set_reasoning_effort(self, effort: str) -> None:
        """设置输入框底部的推理等级覆盖（空字符串表示沿用模型默认）。"""
        self.store.reasoning_effort_override = effort.strip()

    def rename_chat(self, chat_id: str, title: str) -> None:
        cleaned = title.strip()
        if not cleaned:
            return

        def on_renamed(raw: Any) -> None:
            if isinstance(raw, dict):
                self.store.upsert_chat(ChatRecord.from_dict(raw))

        self.client.request(
            "chat.rename",
            {"chatId": chat_id, "title": cleaned},
            on_success=on_renamed,
            on_error=self._report_error,
        )

    def set_chat_pinned(self, chat_id: str, pinned: bool) -> None:
        def on_pinned(raw: Any) -> None:
            if isinstance(raw, dict):
                self.store.upsert_chat(ChatRecord.from_dict(raw))

        self.client.request(
            "chat.setPinned",
            {"chatId": chat_id, "pinned": pinned},
            on_success=on_pinned,
            on_error=self._report_error,
        )

    def delete_chat(self, chat_id: str) -> None:
        was_active = self.store.active_chat_id == chat_id

        def on_deleted(_raw: Any) -> None:
            self.store.remove_chat(chat_id)
            if was_active and self.store.active_chat_id:
                self.select_chat(self.store.active_chat_id)

        self.client.request(
            "chat.delete",
            {"chatId": chat_id},
            on_success=on_deleted,
            on_error=self._report_error,
        )

    def add_draft_image(self, attachment: ImageAttachment) -> bool:
        """将校验通过的图片加入当前会话（或新建空白态）的待发附件列表。"""
        chat_id = self.store.active_chat_id
        current = self.store.draft_images(chat_id)
        max_count = self.store.limits.max_images_per_message
        if len(current) >= max_count:
            self.store.raise_notice("warn", f"单条消息最多附加 {max_count} 张图片。")
            return False
        if attachment.size_bytes > self.store.limits.max_image_bytes:
            limit_mb = self.store.limits.max_image_bytes / (1024 * 1024)
            self.store.raise_notice("warn", f"单张图片不能超过 {limit_mb:.0f} MiB。")
            return False
        current.append(attachment)
        self.store.set_draft_images(chat_id, current)
        return True

    def remove_draft_image(self, local_id: str) -> None:
        chat_id = self.store.active_chat_id
        remaining = [img for img in self.store.draft_images(chat_id) if img.local_id != local_id]
        self.store.set_draft_images(chat_id, remaining)

    def send_message(self, text: str, scenario: str | None = None, reasoning_effort: str | None = None) -> None:
        """发送文字或图文消息；空白档案首次发送时自动创建聊天后再发。"""
        if not self.store.capabilities.chat_send:
            self.store.raise_notice("warn", "尚未配置可用模型，请点击左下角「设置」配置提供商与模型。")
            return

        cleaned = text.strip()
        chat_id = self.store.active_chat_id
        images = self.store.draft_images(chat_id)
        if not cleaned and not images:
            return
        if len(cleaned.encode("utf-8")) > self.store.limits.max_text_bytes:
            self.store.raise_notice("warn", "消息文字超过 64 KiB 上限，请精简后再发送。")
            return

        effort = self.store.reasoning_effort_override if reasoning_effort is None else reasoning_effort.strip()

        if not chat_id:
            def on_created(raw: Any) -> None:
                if not isinstance(raw, dict):
                    return
                chat = ChatRecord.from_dict(raw)
                self._preferred_chat_id = chat.id
                self.store.upsert_chat(chat)
                self.store.set_messages(chat.id, [])
                if images:
                    self.store.set_draft_images(chat.id, images)
                self.store.clear_draft(None)
                self.store.set_active_chat(chat.id)
                self._dispatch_send(chat.id, cleaned, images, scenario, effort)

            self.client.request("chat.create", {"projectId": None}, on_success=on_created, on_error=self._report_error)
            return

        self._dispatch_send(chat_id, cleaned, images, scenario, effort)

    def _dispatch_send(
        self,
        chat_id: str,
        cleaned: str,
        images: list[ImageAttachment],
        scenario: str | None,
        reasoning_effort: str = "",
    ) -> None:
        params: dict[str, Any] = {
            "chatId": chat_id,
            "clientMessageId": f"msg-{uuid.uuid4().hex}",
        }
        if cleaned:
            params["text"] = cleaned
        if images:
            params["images"] = [
                {
                    "mediaType": img.media_type,
                    "dataBase64": base64.b64encode(img.raw_bytes).decode("ascii"),
                }
                for img in images
            ]
        if self.store.active_model_id:
            params["modelId"] = self.store.active_model_id
        if reasoning_effort:
            params["reasoningEffort"] = reasoning_effort
        if scenario and self.store.hello and self.store.hello.mode == "mock":
            params["scenario"] = scenario

        def on_sent(raw: Any) -> None:
            if not isinstance(raw, dict):
                return
            task = TaskInfo.from_dict(raw["task"])
            user_msg = MessageRecord.from_dict(raw["userMessage"])
            assistant_msg = MessageRecord.from_dict(raw["assistantMessage"])
            last_seq = int(raw.get("lastSeq") or 0)

            self.store.clear_draft(chat_id)
            self.store.upsert_message(chat_id, user_msg)
            self.store.upsert_message(chat_id, assistant_msg)
            self.store.set_task(task)
            self.store.last_seq_by_task[task.id] = max(self.store.last_seq_by_task.get(task.id, 0), last_seq)

            # 同步更新聊天标题与最近活跃时间，便于侧栏实时反馈。
            self.refresh_chat(chat_id)

            if task.is_active:
                self._subscribe_task(task.id, after_seq=last_seq)
            else:
                self.fetch_task_result(chat_id, task.id)

        self.client.request("chat.send", params, on_success=on_sent, on_error=self._report_error)

    def cancel_active_task(self) -> None:
        chat_id = self.store.active_chat_id
        if not chat_id:
            return
        task = self.store.active_task_for_chat(chat_id)
        if not task:
            return

        def on_cancelled(raw: Any) -> None:
            if isinstance(raw, dict):
                self.store.set_task(TaskInfo.from_dict(raw))

        self.client.request("task.cancel", {"taskId": task.id}, on_success=on_cancelled, on_error=self._report_error)

    def fetch_task_result(self, chat_id: str, task_id: str) -> None:
        caps = self.store.capabilities
        if not (caps.file_results or caps.search or caps.token_usage or caps.command_execution):
            return

        def on_result(raw: Any) -> None:
            if isinstance(raw, dict):
                self.store.set_task_result(chat_id, TaskResult.from_dict(raw))

        self.client.request("task.result", {"taskId": task_id}, on_success=on_result, on_error=lambda _err: None)

    def undo_task(self, chat_id: str, task_id: str) -> None:
        def on_undone(raw: Any) -> None:
            if isinstance(raw, dict):
                result = TaskResult.from_dict(raw)
                self.store.set_task_result(chat_id, result)
                self.store.raise_notice("info", "已撤销该任务的改动。")

        self.client.request("task.undo", {"taskId": task_id}, on_success=on_undone, on_error=self._report_error)

    def refresh_chat(self, chat_id: str) -> None:
        def on_chat(raw: Any) -> None:
            if isinstance(raw, dict):
                self.store.upsert_chat(ChatRecord.from_dict(raw))

        self.client.request("chat.get", {"chatId": chat_id}, on_success=on_chat, on_error=lambda _err: None)

    def load_remote_image(
        self,
        chat_id: str,
        image_id: str,
        max_size: QSize,
        callback: Callable[[QPixmap | None], None],
    ) -> None:
        """按需调用 image.get 读取历史图片字节，并在后台线程缩放解码。"""
        cache_key = f"{chat_id}:{image_id}:{max_size.width()}x{max_size.height()}"
        cached = self.image_cache.get(cache_key)
        if cached is not None:
            callback(cached)
            return

        def on_image(raw: Any) -> None:
            if not isinstance(raw, dict) or not isinstance(raw.get("dataBase64"), str):
                callback(None)
                return
            self.image_cache.decode_base64(cache_key, raw["dataBase64"], max_size, callback)

        self.client.request(
            "image.get",
            {"chatId": chat_id, "imageId": image_id},
            on_success=on_image,
            on_error=lambda _err: callback(None),
        )

    def _subscribe_task(self, task_id: str, after_seq: int) -> None:
        self._subscribed_tasks.add(task_id)

        def on_error(error: EngineError) -> None:
            self._subscribed_tasks.discard(task_id)
            if error.code == "event_gap":
                task = self.store.tasks_by_id.get(task_id)
                if task:
                    self._recover_task_snapshot(task.chat_id, task_id, subscribe_if_active=True)
            else:
                self._report_error(error)

        self.client.request(
            "task.subscribe",
            {"taskId": task_id, "afterSeq": after_seq},
            on_error=on_error,
        )

    def _recover_task_snapshot(self, chat_id: str, task_id: str, subscribe_if_active: bool) -> None:
        """按协议恢复流程：先用 task.get 快照覆盖助手正文，再以 lastSeq 续订。"""

        def on_snapshot(raw: Any) -> None:
            if not isinstance(raw, dict):
                return
            snap = TaskSnapshot.from_dict(raw)
            self.store.set_task(snap.task)
            self.store.replace_message_text(chat_id, snap.assistant_message.id, snap.assistant_message.text)
            self.store.last_seq_by_task[task_id] = max(self.store.last_seq_by_task.get(task_id, 0), snap.last_seq)
            self.fetch_task_result(chat_id, task_id)
            if subscribe_if_active and snap.task.is_active:
                self._subscribe_task(task_id, after_seq=snap.last_seq)

        self.client.request("task.get", {"taskId": task_id}, on_success=on_snapshot, on_error=self._report_error)

    def _on_event(self, event: TaskEvent) -> None:
        """处理推送事件，严格按 (taskId, seq) 去重避免重复追加正文。"""
        last_seq = self.store.last_seq_by_task.get(event.task_id, 0)
        if event.seq <= last_seq:
            return
        self.store.last_seq_by_task[event.task_id] = event.seq

        task = self.store.tasks_by_id.get(event.task_id)
        chat_id = task.chat_id if task else self.store.active_chat_id
        if not chat_id:
            return

        if event.type == "task.status":
            status = str(event.data.get("status") or "")
            if task and status:
                self.store.set_task(replace(task, status=status))
            return

        if event.type == "message.delta":
            message_id = str(event.data.get("messageId") or (task.assistant_message_id if task else ""))
            delta = str(event.data.get("text") or "")
            if message_id and delta:
                self.store.append_message_delta(chat_id, message_id, delta)
            return

        if event.type == "tool.status":
            name = str(event.data.get("name") or "")
            status = str(event.data.get("status") or "")
            self.store.set_tool_status(chat_id, name, status)
            return

        if event.type == "search.source":
            source = WebSource.from_dict(event.data)
            if source.url:
                self.store.merge_search_source(chat_id, event.task_id, source)
            return

        if event.type == "file.preview":
            file_diff = FileDiff.from_dict(event.data)
            if file_diff.path:
                self.store.merge_preview_file(chat_id, event.task_id, file_diff)
            return

        if event.type in ("task.usage", "command.result"):
            result = self.store.results_by_task.get(event.task_id) or TaskResult(event.task_id)
            if event.type == "task.usage":
                result = replace(result, usage=ContextUsage.from_dict(event.data))
            else:
                result = replace(result, commands=(*result.commands[-15:], CommandOutput.from_dict(event.data)))
            self.store.set_task_result(chat_id, result)
            return

        if event.type == "task.finished":
            self.store.flush_deltas()
            self._subscribed_tasks.discard(event.task_id)
            self.store.set_tool_status(chat_id, "", "")
            status = str(event.data.get("status") or "completed")
            raw_err = event.data.get("error")
            error = EngineError.from_dict(raw_err) if isinstance(raw_err, dict) else None
            if task:
                self.store.set_task(replace(task, status=status, error=error))
            if error is not None:
                self.store.raise_notice("error", error.message)
            self.fetch_task_result(chat_id, event.task_id)
            self.refresh_chat(chat_id)
            return

        if event.type == "task.undo":
            existing = self.store.results_by_task.get(event.task_id)
            if existing is not None:
                self.store.set_task_result(chat_id, replace(existing, undo="undone"))
            else:
                self.fetch_task_result(chat_id, event.task_id)

    def _on_subscription_error(self, task_id: str, error: EngineError) -> None:
        self._subscribed_tasks.discard(task_id)
        task = self.store.tasks_by_id.get(task_id)
        if error.code == "event_gap" and task:
            self._recover_task_snapshot(task.chat_id, task_id, subscribe_if_active=True)
            return
        self._report_error(error)

    def _report_error(self, error: EngineError) -> None:
        warn_codes = ("busy", "model_image_unsupported", "project_required", "undo_conflict", "model_not_configured")
        level = "warn" if error.code in warn_codes else "error"
        self.store.raise_notice(level, error.message)
