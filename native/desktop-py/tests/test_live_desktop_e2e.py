"""真实 Go 引擎（--mode core）端到端无头回归。

使用本机回环 HTTP 模拟 OpenAI 流式接口与搜索服务，结合临时 SQLite 档案与临时项目目录，
验证空白档案首聊、实时上下文用量、工作区写入与撤销冲突、重启保留当前会话、强杀中断恢复及设置弹窗。
"""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import threading

from xingzhou_desktop.app import build_application

from conftest import wait_until


class _LiveFixtureHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args) -> None:
        pass

    def do_GET(self) -> None:
        if self.path.startswith("/v1/models"):
            body = json.dumps({"data": [{"id": "live-fixture-model"}, {"id": "live-backup"}]}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(200)
        self.end_headers()
        self.wfile.write(
            b"<rss><channel><item><title>LiveRSS</title><link>https://example.com/live</link>"
            b"<description>ok</description></item></channel></rss>"
        )

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        payload = json.loads(self.rfile.read(length).decode("utf-8"))
        self.server.received.append(payload)  # type: ignore[attr-defined]
        messages = payload.get("messages") or []
        user_content = next(m["content"] for m in reversed(messages) if m["role"] == "user")
        user_text = user_content if isinstance(user_content, str) else ""

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        try:
            if user_text == "挂起":
                self._emit({"content": "部分恢复正文"})
                self.server.unblock.wait(timeout=10)  # type: ignore[attr-defined]
                return

            if messages[-1]["role"] != "tool" and user_text == "写文件":
                args = json.dumps({"path": "demo.txt", "text": "新版正文\n"}, ensure_ascii=False)
                self._emit(
                    {
                        "tool_calls": [
                            {
                                "index": 0,
                                "id": "call_write_1",
                                "type": "function",
                                "function": {"name": "write_file", "arguments": args},
                            }
                        ]
                    },
                    finish="tool_calls",
                )
                return

            if messages[-1]["role"] == "tool":
                self._emit({"content": "文件已写入完成。"})
            else:
                self._emit({"content": "真实模型"})
                self._emit({"content": "回复成功。"})

            self._emit(
                {},
                finish="stop",
                usage={"prompt_tokens": 120, "completion_tokens": 30, "total_tokens": 150},
            )
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _emit(self, delta: dict, finish: str | None = None, usage: dict | None = None) -> None:
        body: dict = {"choices": [{"delta": delta, "finish_reason": finish}]}
        if usage is not None:
            body["usage"] = usage
        self.wfile.write(("data: " + json.dumps(body, ensure_ascii=False) + "\n\n").encode("utf-8"))
        self.wfile.flush()


def _start_live_fixture() -> ThreadingHTTPServer:
    server = ThreadingHTTPServer(("127.0.0.1", 0), _LiveFixtureHandler)
    server.unblock = threading.Event()  # type: ignore[attr-defined]
    server.received = []  # type: ignore[attr-defined]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def test_live_core_stream_usage_workspace_undo_and_restart(qapp, mock_engine_bin: str, tmp_path: Path) -> None:
    """验证 core 模式：空白首聊、用量浮层、真实写文件、重启恢复同会话、冲突保护与撤销。"""
    fixture = _start_live_fixture()
    profile = tmp_path / "profile"
    project_dir = tmp_path / "workspace"
    project_dir.mkdir()
    demo_file = project_dir / "demo.txt"
    demo_file.write_text("原始内容\n", encoding="utf-8")

    base = f"http://127.0.0.1:{fixture.server_port}"
    env = {
        "XINGZHOU_MODEL_NAME": "live-fixture-model",
        "XINGZHOU_MODEL_BASE_URL": f"{base}/v1",
        "XINGZHOU_MODEL_API_KEY": "test-token",
        "XINGZHOU_MODEL_SUPPORTS_IMAGE": "1",
        "XINGZHOU_SEARCH_PROVIDER": "bing",
        "XINGZHOU_SEARCH_URL": f"{base}/rss",
        "XINGZHOU_SEARCH_API_KEY": None,
    }
    _client, store, controller, window = build_application(
        engine_bin=mock_engine_bin,
        mode="core",
        data_dir=str(profile),
        extra_env=env,
    )
    notices: list[tuple[str, str]] = []
    store.notice_raised.connect(lambda level, msg: notices.append((level, msg)))
    try:
        window.show()
        controller.start()
        wait_until(lambda: store.connected and store.hello is not None and store.hello.mode == "core")
        assert store.capabilities.persistence
        assert store.capabilities.chat_send
        assert store.active_chat_id is None

        # 1. 空白档案直接发送（先在底部切换推理等级为「极致」xhigh）：自动建聊 → 实发 reasoning_effort → 用量展示
        window.composer._pick_reasoning("xhigh")
        assert window.composer.reasoning_btn.text() == "推理：极致"
        controller.send_message("你好")
        wait_until(
            lambda: store.active_chat_id is not None
            and len(store.messages_for(store.active_chat_id)) == 2
            and store.active_task_for_chat(store.active_chat_id) is None
            and "真实模型回复成功" in store.messages_for(store.active_chat_id)[1].text
        )
        assert fixture.received[-1].get("reasoning_effort") == "xhigh"  # type: ignore[attr-defined]
        chat_id = store.active_chat_id
        assert chat_id is not None
        wait_until(lambda: window.usage_button.isVisible())
        assert "150" in window.usage_button._description.text()

        # 2. 绑定真实项目并执行真实写文件工具，验证 diff 与 SQLite 持久化
        controller.add_project(str(project_dir), name="真实项目", bind_to_active=True)
        wait_until(lambda: store.active_chat is not None and store.active_chat.project_id is not None)

        controller.send_message("写文件")
        wait_until(
            lambda: len(store.messages_for(chat_id)) == 4
            and store.active_task_for_chat(chat_id) is None
            and store.latest_result_for_chat(chat_id) is not None
            and store.latest_result_for_chat(chat_id).undo == "available"
        )
        assert demo_file.read_text(encoding="utf-8") == "新版正文\n"
        write_result = store.latest_result_for_chat(chat_id)
        assert write_result is not None
        write_task_id = write_result.task_id
        assert (profile / "engine.sqlite").is_file()

        # 校验产物路径安全解析：合法文件可定位，越界路径被拦截
        assert window.resolve_project_file(write_task_id, "demo.txt") == demo_file.resolve()
        assert window.resolve_project_file(write_task_id, "../outside.txt") is None

        # 重命名与置顶并新建第二个聊天，验证置顶排首位且重启后持久化保留
        controller.rename_chat(chat_id, "核心联调会话")
        controller.set_chat_pinned(chat_id, True)
        wait_until(lambda: store.chats[chat_id].title == "核心联调会话" and store.chats[chat_id].pinned)

        controller.create_new_chat()
        wait_until(lambda: len(store.chats) == 2 and store.active_chat_id != chat_id)
        second_chat_id = store.active_chat_id
        assert second_chat_id is not None
        assert store.ordered_chats()[0].id == chat_id

        controller.select_chat(chat_id)
        wait_until(lambda: store.active_chat_id == chat_id)

        # 3. 重启 Go 引擎后保留同一 chat_id、重命名、置顶顺序与全部 4 条历史消息
        controller.restart_engine()
        wait_until(lambda: store.connected and store.active_chat_id == chat_id)
        wait_until(lambda: len(store.messages_for(chat_id)) == 4)
        assert store.chats[chat_id].title == "核心联调会话"
        assert store.chats[chat_id].pinned
        assert store.ordered_chats()[0].id == chat_id

        # 删除第二个聊天，确认列表收敛为 1 条
        controller.delete_chat(second_chat_id)
        wait_until(lambda: second_chat_id not in store.chats and len(store.chats) == 1)

        # 4. 外部修改后撤销触发 undo_conflict；恢复原写入后再撤销成功还原本文件
        demo_file.write_text("外部修改\n", encoding="utf-8")
        notices.clear()
        controller.undo_task(chat_id, write_task_id)
        wait_until(lambda: any(level == "warn" for level, _ in notices))
        assert demo_file.read_text(encoding="utf-8") == "外部修改\n"

        demo_file.write_text("新版正文\n", encoding="utf-8")
        controller.undo_task(chat_id, write_task_id)
        wait_until(lambda: store.results_by_task[write_task_id].undo == "undone")
        assert demo_file.read_text(encoding="utf-8") == "原始内容\n"
    finally:
        fixture.unblock.set()  # type: ignore[attr-defined]
        window.close()
        fixture.shutdown()
        fixture.server_close()


def test_live_core_interrupted_recovery_and_appearance_settings(qapp, mock_engine_bin: str, tmp_path: Path) -> None:
    """验证流式生成中途引擎强杀后的 interrupted 恢复，以及左下角设置弹窗交互。"""
    fixture = _start_live_fixture()
    profile = tmp_path / "profile-crash"
    base = f"http://127.0.0.1:{fixture.server_port}"
    env = {
        "XINGZHOU_MODEL_NAME": "live-fixture-model",
        "XINGZHOU_MODEL_BASE_URL": f"{base}/v1",
        "XINGZHOU_MODEL_API_KEY": "test-token",
    }
    client, store, controller, window = build_application(
        engine_bin=mock_engine_bin,
        mode="core",
        data_dir=str(profile),
        extra_env=env,
    )
    try:
        window.show()
        controller.start()
        wait_until(lambda: store.connected and store.capabilities.chat_send)

        controller.send_message("挂起")
        wait_until(
            lambda: store.active_chat_id is not None
            and len(store.messages_for(store.active_chat_id)) == 2
            and "部分恢复正文" in store.messages_for(store.active_chat_id)[1].text
        )
        chat_id = store.active_chat_id
        assert chat_id is not None
        assistant_task_id = store.messages_for(chat_id)[1].task_id
        assert assistant_task_id is not None

        # 模拟引擎异常崩溃，随后点击重连恢复同一会话并展示 interrupted 与已保存部分正文
        assert client._process is not None
        client._process.kill()
        wait_until(lambda: not store.connected)

        controller.restart_engine()
        wait_until(lambda: store.connected and store.active_chat_id == chat_id)
        wait_until(
            lambda: assistant_task_id in store.tasks_by_id
            and store.tasks_by_id[assistant_task_id].status == "interrupted"
        )
        assert "部分恢复正文" in store.messages_for(chat_id)[1].text
        assert window._status_pill.text() == "运行已中断"

        # 左下角设置入口：验证 API Key 显隐切换与常规列宽实时生效
        window.sidebar.settings_btn.click()
        dialog = window._settings_dialog
        assert dialog is not None
        wait_until(lambda: dialog.tabs.isEnabled())
        dialog.toggle_key_btn.click()
        assert dialog.key.echoMode() == dialog.key.EchoMode.Normal
        dialog.toggle_key_btn.click()
        assert dialog.key.echoMode() == dialog.key.EchoMode.Password

        dialog.font_size_combo.setCurrentIndex(2)  # 14 px
        dialog.width_combo.setCurrentIndex(1)  # 880 px
        assert window.thread_view._column.maximumWidth() == 880
        dialog.reject()
    finally:
        fixture.unblock.set()  # type: ignore[attr-defined]
        window.close()
        fixture.shutdown()
        fixture.server_close()

    # 重建主窗口实例，验证字号与阅读列宽已从本地偏好恢复
    _c2, _s2, _ctrl2, window2 = build_application(
        engine_bin=mock_engine_bin,
        mode="core",
        data_dir=str(profile),
        extra_env=env,
    )
    try:
        assert window2._ui_font_size == 14
        assert window2._content_width == 880
        assert window2.thread_view._column.maximumWidth() == 880
    finally:
        window2.close()
