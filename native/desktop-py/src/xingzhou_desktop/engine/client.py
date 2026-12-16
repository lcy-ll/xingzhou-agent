"""基于 QProcess 的异步 Go 引擎客户端。

负责子进程启停、按 LF 切分 UTF-8 JSON Lines、请求 ID 路由、超时清理和事件分发，
不直接持有任何 UI 控件引用，保持主线程非阻塞。
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
import json
from typing import Any, Callable

from PySide6.QtCore import QObject, QProcess, QProcessEnvironment, QTimer, Signal

from .protocol import (
    PROTOCOL_VERSION,
    EngineError,
    HelloResult,
    TaskEvent,
)

SuccessCallback = Callable[[Any], None]
ErrorCallback = Callable[[EngineError], None]


@dataclass
class _PendingRequest:
    method: str
    on_success: SuccessCallback | None
    on_error: ErrorCallback | None
    timer: QTimer


class EngineClient(QObject):
    """管理单个 Go 引擎子进程及其 JSON Lines 双向管道。"""

    connected = Signal(object)  # HelloResult
    disconnected = Signal(str)  # 断开原因（供界面展示重启提示）
    event_received = Signal(object)  # TaskEvent
    subscription_error = Signal(str, object)  # task_id, EngineError
    stderr_logged = Signal(str)

    def __init__(
        self,
        binary_path: str,
        mode: str = "core",
        data_dir: str | None = None,
        extra_env: dict[str, str | None] | None = None,
        request_timeout_ms: int = 15_000,
        parent: QObject | None = None,
    ) -> None:
        super().__init__(parent)
        self._binary_path = binary_path
        self._mode = "core" if mode == "live" else mode
        self._data_dir = data_dir
        self._extra_env: dict[str, str | None] = dict(extra_env or {})
        self._request_timeout_ms = request_timeout_ms

        self._process: QProcess | None = None
        self._stdout_buffer = bytearray()
        self._stderr_buffer = bytearray()
        self._stderr_history: deque[str] = deque(maxlen=200)
        self._pending: dict[str, _PendingRequest] = {}
        self._request_seq = 0
        self._stopping = False
        self._hello: HelloResult | None = None

    @property
    def binary_path(self) -> str:
        return self._binary_path

    @property
    def mode(self) -> str:
        return self._mode

    @property
    def data_dir(self) -> str | None:
        return self._data_dir

    def set_extra_env(self, extra_env: dict[str, str | None]) -> None:
        """更新子进程附加环境变量（下次 start/restart 生效）。"""
        self._extra_env = dict(extra_env)

    @property
    def hello_result(self) -> HelloResult | None:
        return self._hello

    @property
    def is_connected(self) -> bool:
        return (
            self._hello is not None
            and self._process is not None
            and self._process.state() == QProcess.ProcessState.Running
        )

    @property
    def stderr_lines(self) -> list[str]:
        return list(self._stderr_history)

    def start(self) -> None:
        """启动 Go 引擎子进程并自动发起协议握手。"""
        if self._process is not None and self._process.state() != QProcess.ProcessState.NotRunning:
            return

        self._stopping = False
        self._hello = None
        self._stdout_buffer.clear()
        self._stderr_buffer.clear()

        proc = QProcess(self)
        proc.setProcessChannelMode(QProcess.ProcessChannelMode.SeparateChannels)
        if self._extra_env:
            env = QProcessEnvironment.systemEnvironment()
            for key, value in self._extra_env.items():
                if value is None or value == "":
                    env.remove(key)
                else:
                    env.insert(key, value)
            proc.setProcessEnvironment(env)
        proc.started.connect(self._on_started)
        proc.readyReadStandardOutput.connect(self._on_stdout_ready)
        proc.readyReadStandardError.connect(self._on_stderr_ready)
        proc.finished.connect(self._on_finished)
        proc.errorOccurred.connect(self._on_process_error)

        args = ["--mode", self._mode]
        if self._data_dir:
            args.extend(["--data-dir", self._data_dir])

        self._process = proc
        proc.start(self._binary_path, args)

    def restart(self) -> None:
        """停止旧进程后拉起新进程。"""
        self.stop()
        self.start()

    def stop(self) -> None:
        """关闭写端触发 Go 优雅退出，超时后强制终止。"""
        self._stopping = True
        self._fail_all_pending(EngineError("disconnected", "引擎连接已关闭。"))
        proc = self._process
        self._process = None
        self._hello = None
        if proc is None:
            return

        # 断开信号，避免销毁期重复触发 disconnected。
        try:
            proc.finished.disconnect(self._on_finished)
            proc.errorOccurred.disconnect(self._on_process_error)
        except RuntimeError:
            pass

        if proc.state() != QProcess.ProcessState.NotRunning:
            proc.closeWriteChannel()
            if not proc.waitForFinished(1500):
                proc.terminate()
                if not proc.waitForFinished(1000):
                    proc.kill()
                    proc.waitForFinished(1000)
        proc.deleteLater()

    def request(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        on_success: SuccessCallback | None = None,
        on_error: ErrorCallback | None = None,
        timeout_ms: int | None = None,
    ) -> str | None:
        """发送一条 JSON Lines 请求，异步回调结果。"""
        proc = self._process
        if proc is None or proc.state() != QProcess.ProcessState.Running:
            if on_error:
                on_error(EngineError("disconnected", "引擎未运行，请先重启引擎。"))
            return None
        if method != "hello" and self._hello is None:
            if on_error:
                on_error(EngineError("handshake_required", "引擎尚未完成握手。"))
            return None

        self._request_seq += 1
        req_id = f"r-{self._request_seq}"
        payload: dict[str, Any] = {"id": req_id, "method": method}
        if params is not None:
            payload["params"] = params

        raw = (json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        max_bytes = self._hello.limits.max_frame_bytes if self._hello else 18 * 1024 * 1024
        if len(raw) > max_bytes:
            if on_error:
                on_error(EngineError("capacity_exceeded", "请求体积超过引擎单帧上限。"))
            return None

        timer = QTimer(self)
        timer.setSingleShot(True)
        timer.timeout.connect(lambda rid=req_id: self._on_request_timeout(rid))
        self._pending[req_id] = _PendingRequest(
            method=method,
            on_success=on_success,
            on_error=on_error,
            timer=timer,
        )
        timer.start(timeout_ms if timeout_ms is not None else self._request_timeout_ms)

        written = proc.write(raw)
        if written < 0:
            pending = self._pop_pending(req_id)
            if pending and pending.on_error:
                pending.on_error(EngineError("disconnected", "写入引擎管道失败。"))
            return None
        return req_id

    def _on_started(self) -> None:
        self.request(
            "hello",
            {"protocolVersion": PROTOCOL_VERSION},
            on_success=self._on_hello_success,
            on_error=self._on_hello_error,
        )

    def _on_hello_success(self, raw: Any) -> None:
        if not isinstance(raw, dict):
            self._on_hello_error(EngineError("internal_error", "引擎握手响应格式无效。"))
            return
        result = HelloResult.from_dict(raw)
        if result.protocol_version != PROTOCOL_VERSION:
            self._on_hello_error(
                EngineError(
                    "version_mismatch",
                    f"协议版本不兼容：桌面端需要 v{PROTOCOL_VERSION}，引擎返回 v{result.protocol_version}。",
                )
            )
            return
        self._hello = result
        self.connected.emit(result)

    def _on_hello_error(self, error: EngineError) -> None:
        self._hello = None
        self.disconnected.emit(f"引擎握手失败：{error.message}")

    def _on_stdout_ready(self) -> None:
        proc = self._process
        if proc is None:
            return
        chunk = bytes(proc.readAllStandardOutput())
        if not chunk:
            return
        self._stdout_buffer.extend(chunk)

        # 严格按 LF 切行后再解码 UTF-8，避免多字节字符被截断在两次读取之间。
        while True:
            newline_pos = self._stdout_buffer.find(b"\n")
            if newline_pos < 0:
                break
            line_bytes = bytes(self._stdout_buffer[:newline_pos])
            del self._stdout_buffer[: newline_pos + 1]
            if not line_bytes.strip():
                continue
            self._handle_line(line_bytes)

    def _on_stderr_ready(self) -> None:
        proc = self._process
        if proc is None:
            return
        chunk = bytes(proc.readAllStandardError())
        if not chunk:
            return
        self._stderr_buffer.extend(chunk)
        while True:
            newline_pos = self._stderr_buffer.find(b"\n")
            if newline_pos < 0:
                break
            line = bytes(self._stderr_buffer[:newline_pos]).decode("utf-8", errors="replace").strip()
            del self._stderr_buffer[: newline_pos + 1]
            if line:
                self._stderr_history.append(line)
                self.stderr_logged.emit(line)

    def _handle_line(self, line_bytes: bytes) -> None:
        try:
            frame = json.loads(line_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            self._stderr_history.append(f"协议解码失败: {exc}")
            return
        if not isinstance(frame, dict):
            return

        frame_type = frame.get("type")
        if frame_type == "response":
            req_id = frame.get("id")
            if not isinstance(req_id, str):
                return
            pending = self._pop_pending(req_id)
            if pending is None:
                return
            if "error" in frame and frame["error"] is not None:
                if pending.on_error:
                    pending.on_error(EngineError.from_dict(frame["error"]))
            elif pending.on_success:
                pending.on_success(frame.get("result"))
            return

        if frame_type == "event":
            raw_event = frame.get("event")
            if isinstance(raw_event, dict):
                self.event_received.emit(TaskEvent.from_dict(raw_event))
            return

        if frame_type == "subscription_error":
            task_id = str(frame.get("taskId") or "")
            error = EngineError.from_dict(frame.get("error"))
            self.subscription_error.emit(task_id, error)

    def _on_request_timeout(self, req_id: str) -> None:
        pending = self._pop_pending(req_id)
        if pending and pending.on_error:
            pending.on_error(EngineError("timeout", f"请求 {pending.method} 超时，请稍后重试。"))

    def _on_finished(self, exit_code: int, exit_status: QProcess.ExitStatus) -> None:
        if self._stopping:
            return
        self._hello = None
        if exit_status == QProcess.ExitStatus.CrashExit:
            reason = "Go 引擎进程异常退出，可点击重新连接恢复。"
        else:
            reason = f"Go 引擎进程已退出（退出码 {exit_code}），可点击重新连接。"
        self._fail_all_pending(EngineError("disconnected", reason))
        self.disconnected.emit(reason)

    def _on_process_error(self, error: QProcess.ProcessError) -> None:
        if self._stopping:
            return
        if error == QProcess.ProcessError.FailedToStart:
            self._hello = None
            reason = f"无法启动 Go 引擎：{self._binary_path}"
            self._fail_all_pending(EngineError("disconnected", reason))
            self.disconnected.emit(reason)

    def _pop_pending(self, req_id: str) -> _PendingRequest | None:
        pending = self._pending.pop(req_id, None)
        if pending is not None:
            pending.timer.stop()
            pending.timer.deleteLater()
        return pending

    def _fail_all_pending(self, error: EngineError) -> None:
        items = list(self._pending.values())
        self._pending.clear()
        for pending in items:
            pending.timer.stop()
            pending.timer.deleteLater()
            if pending.on_error:
                pending.on_error(error)
