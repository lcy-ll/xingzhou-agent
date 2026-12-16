"""图片格式校验与异步缩略图解码缓存。

遵守 Qt 线程约束：后台线程只解码 QImage，回到主线程后再转为 QPixmap 并写入有界 LRU 缓存。
"""

from __future__ import annotations

import base64
from collections import OrderedDict
from pathlib import Path
from typing import Callable

from PySide6.QtCore import QBuffer, QByteArray, QIODevice, QObject, QRunnable, QSize, Qt, QThreadPool, Signal
from PySide6.QtGui import QImage, QImageReader, QPixmap

ALLOWED_IMAGE_TYPES = ("image/png", "image/jpeg", "image/webp", "image/gif")
DEFAULT_MAX_IMAGE_BYTES = 3 * 1024 * 1024


def detect_image_media_type(data: bytes) -> str | None:
    """按文件魔数识别图片类型，防止仅靠扩展名误判。"""
    if len(data) < 12:
        return None
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def validate_image_bytes(
    data: bytes,
    max_bytes: int = DEFAULT_MAX_IMAGE_BYTES,
) -> tuple[str | None, str | None]:
    """校验图片字节大小与格式，返回 (media_type, error_message)。"""
    if not data:
        return None, "图片内容为空。"
    if len(data) > max_bytes:
        limit_mb = max_bytes / (1024 * 1024)
        return None, f"单张图片不能超过 {limit_mb:.0f} MiB。"
    media_type = detect_image_media_type(data)
    if media_type not in ALLOWED_IMAGE_TYPES:
        return None, "仅支持 PNG、JPEG、WebP 或 GIF 图片。"
    return media_type, None


def encode_qimage_png(image: QImage) -> bytes:
    """将剪贴板内存 QImage 编码为 PNG 字节。"""
    array = QByteArray()
    buf = QBuffer(array)
    buf.open(QIODevice.OpenModeFlag.WriteOnly)
    image.save(buf, "PNG")
    buf.close()
    return bytes(array)


def read_image_file(path: Path, max_bytes: int = DEFAULT_MAX_IMAGE_BYTES) -> tuple[bytes | None, str | None, str | None]:
    """读取本地图片文件并校验，尽量保留原字节（如 GIF/WebP/JPEG）。"""
    try:
        stat = path.stat()
    except OSError:
        return None, None, f"无法读取图片文件：{path.name}"
    if stat.st_size > max_bytes:
        limit_mb = max_bytes / (1024 * 1024)
        return None, None, f"{path.name} 超过单张 {limit_mb:.0f} MiB 上限。"
    try:
        raw = path.read_bytes()
    except OSError:
        return None, None, f"读取图片失败：{path.name}"
    media_type, error = validate_image_bytes(raw, max_bytes=max_bytes)
    if error:
        return None, None, error
    return raw, media_type, None


class _DecodeSignals(QObject):
    finished = Signal(str, object)  # cache_key, QImage | None


class _DecodeTask(QRunnable):
    def __init__(self, cache_key: str, raw_bytes: bytes, max_size: QSize) -> None:
        super().__init__()
        self._cache_key = cache_key
        self._raw_bytes = raw_bytes
        self._max_size = max_size
        self.signals = _DecodeSignals()

    def run(self) -> None:
        try:
            byte_array = QByteArray(self._raw_bytes)
            buf = QBuffer(byte_array)
            buf.open(QIODevice.OpenModeFlag.ReadOnly)
            reader = QImageReader(buf)
            reader.setAutoTransform(True)
            orig = reader.size()
            if orig.isValid() and (orig.width() > self._max_size.width() or orig.height() > self._max_size.height()):
                scaled = orig.scaled(self._max_size, Qt.AspectRatioMode.KeepAspectRatio)
                reader.setScaledSize(scaled)
            image = reader.read()
            buf.close()
            self.signals.finished.emit(self._cache_key, image if not image.isNull() else None)
        except Exception:
            self.signals.finished.emit(self._cache_key, None)


class AsyncImageCache(QObject):
    """主线程安全的有界 LRU QPixmap 缓存，避免重复解码和内存膨胀。"""

    def __init__(self, max_entries: int = 96, parent: QObject | None = None) -> None:
        super().__init__(parent)
        self._max_entries = max_entries
        self._cache: OrderedDict[str, QPixmap] = OrderedDict()
        self._inflight: dict[str, list[Callable[[QPixmap | None], None]]] = {}
        self._pool = QThreadPool.globalInstance()

    def get(self, key: str) -> QPixmap | None:
        pixmap = self._cache.get(key)
        if pixmap is not None:
            self._cache.move_to_end(key)
        return pixmap

    def decode_bytes(
        self,
        key: str,
        raw_bytes: bytes,
        max_size: QSize,
        callback: Callable[[QPixmap | None], None],
    ) -> None:
        cached = self.get(key)
        if cached is not None:
            callback(cached)
            return

        if key in self._inflight:
            self._inflight[key].append(callback)
            return

        self._inflight[key] = [callback]
        task = _DecodeTask(key, raw_bytes, max_size)
        task.signals.finished.connect(self._on_decoded)
        self._pool.start(task)

    def decode_base64(
        self,
        key: str,
        data_base64: str,
        max_size: QSize,
        callback: Callable[[QPixmap | None], None],
    ) -> None:
        cached = self.get(key)
        if cached is not None:
            callback(cached)
            return
        try:
            raw_bytes = base64.b64decode(data_base64, validate=True)
        except ValueError:
            callback(None)
            return
        self.decode_bytes(key, raw_bytes, max_size, callback)

    def clear(self) -> None:
        self._cache.clear()

    def _on_decoded(self, key: str, image: QImage | None) -> None:
        callbacks = self._inflight.pop(key, [])
        pixmap: QPixmap | None = None
        if image is not None and not image.isNull():
            pixmap = QPixmap.fromImage(image)
            self._cache[key] = pixmap
            self._cache.move_to_end(key)
            while len(self._cache) > self._max_entries:
                self._cache.popitem(last=False)
        for cb in callbacks:
            cb(pixmap)
