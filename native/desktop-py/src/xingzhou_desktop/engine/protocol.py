"""行舟本机协议 v1 数据对象与错误定义。

字段与结构严格对齐 native/contracts/README.md，不在此层混入界面状态。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

PROTOCOL_VERSION = 1

# 错误码到界面可读提示的兜底映射；服务端已给出清晰中文时优先用服务端文案。
ERROR_LABELS: dict[str, str] = {
    "invalid_request": "请求格式无效。",
    "invalid_params": "请求参数不完整或格式有误。",
    "handshake_required": "引擎尚未完成握手，请重新连接。",
    "version_mismatch": "桌面端与引擎协议版本不匹配。",
    "unknown_method": "引擎不支持该操作。",
    "unsupported": "当前引擎模式暂不支持该能力。",
    "not_found": "请求的会话、图片或任务不存在。",
    "invalid_cursor": "分页游标已失效，请刷新列表。",
    "event_gap": "任务事件超出缓存窗口，正在拉取最新快照恢复。",
    "conflict": "重复发送的参数与原消息不一致。",
    "busy": "当前对话有任务正在执行，请等待完成或先停止。",
    "capacity_exceeded": "请求或并发数量超出引擎上限。",
    "invalid_image": "图片格式不受支持或内容已损坏（支持 PNG、JPEG、WebP、GIF）。",
    "image_too_large": "单张图片超过 3 MiB 上限。",
    "model_image_unsupported": "当前模型不支持图片输入，请切换到支持视觉的模型。",
    "model_not_configured": "尚未配置模型，请点击左下角「设置」配置模型接口与名称。",
    "project_required": "该操作需要先为对话选择一个项目目录。",
    "workspace_error": "项目文件操作受限或路径超出项目目录。",
    "storage_error": "本地资料库读写失败，请检查磁盘空间与权限。",
    "model_error": "模型调用失败，请检查模型配置或稍后重试。",
    "tool_limit": "单次任务工具调用次数已达上限。",
    "interrupted": "上次任务因进程退出而中断，已保留已生成的部分回复。",
    "undo_unavailable": "当前任务没有可撤销的文件改动。",
    "undo_conflict": "文件已被外部修改或目录变更，为防止覆盖已阻止撤销。",
    "internal_error": "引擎内部错误，请查看日志或重启引擎。",
}


class EngineError(Exception):
    """封装协议层和传输层返回的错误。"""

    def __init__(self, code: str, message: str = "", details: dict[str, Any] | None = None) -> None:
        self.code = code or "internal_error"
        self.details = details or {}
        readable = message.strip() or ERROR_LABELS.get(self.code, f"引擎返回错误（{self.code}）。")
        super().__init__(readable)
        self.message = readable

    @classmethod
    def from_dict(cls, raw: dict[str, Any] | None) -> EngineError:
        if not isinstance(raw, dict):
            return cls("internal_error", "引擎返回了无效的错误对象。")
        return cls(
            code=str(raw.get("code") or "internal_error"),
            message=str(raw.get("message") or ""),
            details=raw.get("details") if isinstance(raw.get("details"), dict) else None,
        )


@dataclass(frozen=True)
class EngineCapabilities:
    """握手阶段协商出的引擎能力开关，false 时界面应隐藏或禁用入口。"""

    projects: bool = False
    chats: bool = False
    task_events: bool = False
    chat_send: bool = False
    images: bool = False
    model_settings: bool = False
    search: bool = False
    file_results: bool = False
    undo: bool = False
    persistence: bool = False
    real_execution: bool = False
    provider_settings: bool = False
    token_usage: bool = False
    command_execution: bool = False

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> EngineCapabilities:
        return cls(
            projects=bool(raw.get("projects")),
            chats=bool(raw.get("chats")),
            task_events=bool(raw.get("taskEvents")),
            chat_send=bool(raw.get("chatSend")),
            images=bool(raw.get("images")),
            model_settings=bool(raw.get("modelSettings")),
            search=bool(raw.get("search")),
            file_results=bool(raw.get("fileResults")),
            undo=bool(raw.get("undo")),
            persistence=bool(raw.get("persistence")),
            real_execution=bool(raw.get("realExecution")),
            provider_settings=bool(raw.get("providerSettings")),
            token_usage=bool(raw.get("tokenUsage")),
            command_execution=bool(raw.get("commandExecution")),
        )


@dataclass(frozen=True)
class EngineLimits:
    """握手返回的单帧与附件约束。"""

    max_frame_bytes: int = 18 * 1024 * 1024
    max_images_per_message: int = 4
    max_image_bytes: int = 3 * 1024 * 1024
    max_text_bytes: int = 64 * 1024
    max_page_size: int = 50

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> EngineLimits:
        return cls(
            max_frame_bytes=int(raw.get("maxFrameBytes") or cls.max_frame_bytes),
            max_images_per_message=int(raw.get("maxImagesPerMessage") or cls.max_images_per_message),
            max_image_bytes=int(raw.get("maxImageBytes") or cls.max_image_bytes),
            max_text_bytes=int(raw.get("maxTextBytes") or cls.max_text_bytes),
            max_page_size=int(raw.get("maxPageSize") or cls.max_page_size),
        )


@dataclass(frozen=True)
class HelloResult:
    protocol_version: int
    engine_version: str
    mode: str
    capabilities: EngineCapabilities
    limits: EngineLimits

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> HelloResult:
        return cls(
            protocol_version=int(raw.get("protocolVersion") or 0),
            engine_version=str(raw.get("engineVersion") or ""),
            mode=str(raw.get("mode") or "core"),
            capabilities=EngineCapabilities.from_dict(raw.get("capabilities") or {}),
            limits=EngineLimits.from_dict(raw.get("limits") or {}),
        )


@dataclass(frozen=True)
class ProjectRecord:
    id: str
    name: str
    path: str

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> ProjectRecord:
        return cls(id=str(raw["id"]), name=str(raw["name"]), path=str(raw["path"]))


@dataclass(frozen=True)
class ChatRecord:
    id: str
    title: str
    project_id: str | None
    created_at: str
    updated_at: str
    active_task_id: str | None
    pinned: bool = False

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> ChatRecord:
        return cls(
            id=str(raw["id"]),
            title=str(raw.get("title") or "新聊天"),
            project_id=raw.get("projectId"),
            created_at=str(raw.get("createdAt") or ""),
            updated_at=str(raw.get("updatedAt") or ""),
            active_task_id=raw.get("activeTaskId"),
            pinned=bool(raw.get("pinned")),
        )


@dataclass(frozen=True)
class ImageMeta:
    id: str
    media_type: str
    size_bytes: int

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> ImageMeta:
        return cls(
            id=str(raw["id"]),
            media_type=str(raw.get("mediaType") or "image/png"),
            size_bytes=int(raw.get("sizeBytes") or 0),
        )


@dataclass(frozen=True)
class ImageAttachment:
    """发送前暂存在输入框中的本地图片附件。"""

    local_id: str
    media_type: str
    raw_bytes: bytes
    filename: str = "粘贴图片.png"

    @property
    def size_bytes(self) -> int:
        return len(self.raw_bytes)


@dataclass
class MessageRecord:
    """对话中的单条消息；助手流式输出时会增量更新 text。"""

    id: str
    role: str
    text: str
    images: list[ImageMeta] = field(default_factory=list)
    task_id: str | None = None
    created_at: str = ""

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> MessageRecord:
        return cls(
            id=str(raw["id"]),
            role=str(raw.get("role") or "assistant"),
            text=str(raw.get("text") or ""),
            images=[ImageMeta.from_dict(item) for item in (raw.get("images") or [])],
            task_id=raw.get("taskId"),
            created_at=str(raw.get("createdAt") or ""),
        )


@dataclass(frozen=True)
class ModelInfo:
    id: str
    name: str
    supports_image: bool
    reasoning_effort: str = ""
    context_window: int = 0

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> ModelInfo:
        return cls(
            id=str(raw["id"]),
            name=str(raw.get("name") or raw["id"]),
            supports_image=bool(raw.get("supportsImage")),
            reasoning_effort=str(raw.get("reasoningEffort") or ""),
            context_window=int(raw.get("contextWindow") or 0),
        )


@dataclass(frozen=True)
class TaskInfo:
    id: str
    chat_id: str
    project_id: str | None
    user_message_id: str
    assistant_message_id: str
    model_id: str
    status: str
    created_at: str
    error: EngineError | None = None

    @property
    def is_active(self) -> bool:
        return self.status in ("queued", "running")

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> TaskInfo:
        err = raw.get("error")
        return cls(
            id=str(raw["id"]),
            chat_id=str(raw.get("chatId") or ""),
            project_id=raw.get("projectId"),
            user_message_id=str(raw.get("userMessageId") or ""),
            assistant_message_id=str(raw.get("assistantMessageId") or ""),
            model_id=str(raw.get("modelId") or ""),
            status=str(raw.get("status") or "queued"),
            created_at=str(raw.get("createdAt") or ""),
            error=EngineError.from_dict(err) if isinstance(err, dict) else None,
        )


@dataclass(frozen=True)
class FileDiff:
    path: str
    change: str
    diff: str

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> FileDiff:
        return cls(
            path=str(raw.get("path") or ""),
            change=str(raw.get("change") or "modified"),
            diff=str(raw.get("diff") or ""),
        )


@dataclass(frozen=True)
class WebSource:
    title: str
    url: str

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> WebSource:
        return cls(title=str(raw.get("title") or raw.get("url") or ""), url=str(raw.get("url") or ""))


@dataclass(frozen=True)
class ContextUsage:
    input_tokens: int
    output_tokens: int
    total_tokens: int
    context_tokens: int
    context_window: int
    rounds: int
    source: str
    context_source: str

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> ContextUsage:
        return cls(
            input_tokens=int(raw.get("inputTokens") or 0),
            output_tokens=int(raw.get("outputTokens") or 0),
            total_tokens=int(raw.get("totalTokens") or 0),
            context_tokens=int(raw.get("contextTokens") or 0),
            context_window=int(raw.get("contextWindow") or 0),
            rounds=int(raw.get("rounds") or 0),
            source=str(raw.get("source") or ""),
            context_source=str(raw.get("contextSource") or ""),
        )


@dataclass(frozen=True)
class CommandOutput:
    command: str
    cwd: str
    purpose: str
    exit_code: int
    stdout: str
    stderr: str
    timed_out: bool
    cancelled: bool
    truncated: bool

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> CommandOutput:
        return cls(
            command=str(raw.get("command") or ""),
            cwd=str(raw.get("cwd") or "."),
            purpose=str(raw.get("purpose") or ""),
            exit_code=int(raw.get("exitCode", -1)),
            stdout=str(raw.get("stdout") or ""),
            stderr=str(raw.get("stderr") or ""),
            timed_out=bool(raw.get("timedOut")),
            cancelled=bool(raw.get("cancelled")),
            truncated=bool(raw.get("truncated")),
        )


@dataclass(frozen=True)
class TaskResult:
    task_id: str
    files: tuple[FileDiff, ...] = ()
    sources: tuple[WebSource, ...] = ()
    undo: str = "unavailable"
    usage: ContextUsage | None = None
    commands: tuple[CommandOutput, ...] = ()

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> TaskResult:
        return cls(
            task_id=str(raw.get("taskId") or ""),
            files=tuple(FileDiff.from_dict(item) for item in (raw.get("files") or [])),
            sources=tuple(WebSource.from_dict(item) for item in (raw.get("sources") or [])),
            undo=str(raw.get("undo") or "unavailable"),
            usage=ContextUsage.from_dict(raw["usage"]) if isinstance(raw.get("usage"), dict) else None,
            commands=tuple(CommandOutput.from_dict(item) for item in (raw.get("commands") or [])),
        )


@dataclass(frozen=True)
class TaskSnapshot:
    task: TaskInfo
    assistant_message: MessageRecord
    first_available_seq: int
    last_seq: int

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> TaskSnapshot:
        return cls(
            task=TaskInfo.from_dict(raw["task"]),
            assistant_message=MessageRecord.from_dict(raw["assistantMessage"]),
            first_available_seq=int(raw.get("firstAvailableSeq") or 1),
            last_seq=int(raw.get("lastSeq") or 0),
        )


@dataclass(frozen=True)
class TaskEvent:
    task_id: str
    seq: int
    at: str
    type: str
    data: dict[str, Any]

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> TaskEvent:
        return cls(
            task_id=str(raw.get("taskId") or ""),
            seq=int(raw.get("seq") or 0),
            at=str(raw.get("at") or ""),
            type=str(raw.get("type") or ""),
            data=raw.get("data") if isinstance(raw.get("data"), dict) else {},
        )
