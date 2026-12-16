"""Go 引擎通信层与协议对象。"""

from .client import EngineClient
from .protocol import (
    PROTOCOL_VERSION,
    EngineCapabilities,
    EngineError,
    EngineLimits,
    FileDiff,
    HelloResult,
    ImageAttachment,
    ImageMeta,
    MessageRecord,
    ModelInfo,
    ProjectRecord,
    TaskEvent,
    TaskInfo,
    TaskResult,
    TaskSnapshot,
    WebSource,
    ChatRecord,
)

__all__ = [
    "PROTOCOL_VERSION",
    "ChatRecord",
    "EngineCapabilities",
    "EngineClient",
    "EngineError",
    "EngineLimits",
    "FileDiff",
    "HelloResult",
    "ImageAttachment",
    "ImageMeta",
    "MessageRecord",
    "ModelInfo",
    "ProjectRecord",
    "TaskEvent",
    "TaskInfo",
    "TaskResult",
    "TaskSnapshot",
    "WebSource",
]
