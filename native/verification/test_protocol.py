"""通过实际子进程验证桌面端会使用的 JSON Lines 接口。"""

import base64
import json
import os
from pathlib import Path
import queue
import struct
import subprocess
import tempfile
import threading
import unittest
import zlib


EXAMPLES = Path(__file__).resolve().parents[1] / "contracts" / "examples"
MAX_IMAGE_BYTES = 3 * 1024 * 1024


def sample(name):
    return [json.loads(line) for line in (EXAMPLES / name).read_text(encoding="utf-8").splitlines()]


def png(target_size=None):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    head = b"\x89PNG\r\n\x1a\n" + chunk(
        b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    )
    data = chunk(b"IDAT", zlib.compress(b"\x00\xff\x00\x00"))
    end = chunk(b"IEND", b"")
    if target_size is not None:
        padding = target_size - len(head + data + end) - 12 - len(b"test\x00")
        head += chunk(b"tEXt", b"test\x00" + b"a" * padding)
    return {"mediaType": "image/png", "dataBase64": base64.b64encode(head + data + end).decode()}


class EngineProcess:
    def __init__(self, mode, data_dir=None, env=None):
        command = [os.environ["XINGZHOU_ENGINE_BIN"], "--mode", mode]
        if data_dir is not None:
            command.extend(["--data-dir", data_dir])
        environment = {key: value for key, value in os.environ.items()
                       if not key.startswith(("XINGZHOU_MODEL_", "XINGZHOU_SEARCH_")) and key != "XINGZHOU_DATA_DIR"}
        environment.update(env or {})
        self.process = subprocess.Popen(
            command, env=environment,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self.frames = queue.Queue()
        self.events = []
        self.last_id = 0
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()

    def _read(self):
        try:
            for line in self.process.stdout:
                self.frames.put(json.loads(line))
        except (ValueError, OSError) as error:
            self.frames.put(error)
        finally:
            self.frames.put(EOFError("引擎已关闭 stdout。"))

    def close(self):
        if self.process.stdin.closed:
            return
        self.process.stdin.close()
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=5)
        self.reader.join(timeout=5)
        self.process.stdout.close()
        self.process.stderr.close()

    def receive(self):
        frame = self.frames.get(timeout=10)
        if isinstance(frame, Exception):
            raise frame
        return frame

    def write(self, payload):
        self.process.stdin.write(payload)
        self.process.stdin.flush()

    def request(self, method, params=None, request_id=None):
        self.last_id += 1
        message = {"id": request_id or f"test-{self.last_id}", "method": method}
        if params is not None:
            message["params"] = params
        self.write(json.dumps(message, ensure_ascii=False).encode() + b"\n")
        while True:
            frame = self.receive()
            if frame["type"] in ("event", "subscription_error"):
                self.events.append(frame)
            elif frame["type"] == "response" and frame["id"] == message["id"]:
                return frame
            else:
                raise AssertionError(f"意外响应 {frame}")

    def call(self, method, params=None):
        reply = self.request(method, params)
        if "error" in reply:
            raise AssertionError(reply["error"])
        return reply["result"]

    def until_finished(self, task_id):
        while True:
            for frame in self.events:
                event = frame.get("event", {})
                if event.get("taskId") == task_id and event["type"] == "task.finished":
                    self.events.remove(frame)
                    return event
            frame = self.receive()
            if frame["type"] != "event":
                raise AssertionError(frame)
            self.events.append(frame)


class WireTests(unittest.TestCase):
    def engine(self, mode="mock", hello=True, data_dir=None, env=None):
        if mode == "core" and data_dir is None:
            location = tempfile.TemporaryDirectory()
            self.addCleanup(location.cleanup)
            data_dir = location.name
        engine = EngineProcess(mode, data_dir, env)
        self.addCleanup(engine.close)
        if hello:
            engine.call("hello", {"protocolVersion": 1})
        return engine

    def assert_error(self, engine, method, code, params=None):
        self.assertEqual(engine.request(method, params)["error"]["code"], code)

    def test_core_handshake_and_fresh_state(self):
        # 用无效的 GeminiDock 路径隔离本机已安装的 gemini-app-run，确保空档案能力与机器环境无关。
        engine = self.engine("core", hello=False, env={"GEMINI_APP_RUN_BIN": "/nonexistent/geminidock"})
        self.assert_error(engine, "chat.list", "handshake_required")
        self.assert_error(engine, "hello", "version_mismatch", {"protocolVersion": 2})
        engine.write(b"\xff\n")
        self.assertEqual(
            engine.receive(),
            {"type": "response", "id": None, "error": {
                "code": "invalid_request", "message": "请求必须是 UTF-8 JSON 对象。"
            }},
        )
        hello = engine.call("hello", {"protocolVersion": 1})
        self.assertEqual(hello["protocolVersion"], 1)
        self.assertEqual(hello["mode"], "core")
        self.assertTrue(hello["capabilities"]["chats"])
        self.assertFalse(hello["capabilities"]["chatSend"])
        self.assertEqual(engine.call("chat.list"), {"items": [], "nextCursor": None})
        self.assertEqual(engine.call("project.list"), [])
        self.assert_error(engine, "unknown", "unknown_method")
        self.assert_error(engine, "chat.create", "invalid_params", {"unexpected": 1})
        chat = engine.call("chat.create")
        self.assert_error(engine, "chat.send", "model_not_configured", {
            "chatId": chat["id"], "clientMessageId": "one", "text": "你好",
        })
        fresh = self.engine("core")
        self.assertEqual(fresh.call("chat.list")["items"], [])

    def test_documented_seed_fixtures(self):
        engine = self.engine(hello=False)
        for request in sample("start.jsonl"):
            reply = engine.request(request["method"], request.get("params"), request["id"])
            self.assertIn("result", reply)
            if request["id"] == "history":
                messages = reply["result"]["items"]
                self.assertEqual([message["role"] for message in messages], ["user", "assistant"])
        reply = sample("seeded-events-reply.jsonl")
        for request in sample("seeded-events.jsonl"):
            received = engine.request(request["method"], request.get("params"), request["id"])
            value = received["result"]
            if request["id"] == "subscribe":
                self.assertEqual(received, reply[0])
                self.assertEqual([engine.receive() for _ in range(3)], reply[1:])
            if request["id"] == "events":
                self.assertTrue(value["hasMore"])
                self.assertEqual(value["nextSeq"], 2)
            if request["id"] == "snapshot":
                self.assertEqual(value["lastSeq"], 3)
            if request["id"] == "unsubscribe":
                self.assertTrue(value["unsubscribed"])

    def test_project_chat_replay_and_idempotent_send(self):
        engine = self.engine()
        chat = engine.call("chat.create")
        chat_id = chat["id"]
        self.assertIsNone(chat["projectId"])
        second = engine.call("project.add", {"path": "/demo/custom/../project", "name": "自选目录"})
        self.assertEqual(
            engine.call("project.add", {"path": "/demo/project"})["id"], second["id"]
        )
        engine.call("chat.setProject", {"chatId": chat_id, "projectId": "proj_demo"})
        engine.call("chat.setProject", {"chatId": chat_id, "projectId": None})
        params = {"chatId": chat_id, "clientMessageId": "stable", "text": "搜一下", "scenario": "search"}
        first = engine.call("chat.send", params)
        task_id = first["task"]["id"]
        self.assertEqual(engine.call("chat.send", params)["task"]["id"], task_id)
        self.assert_error(engine, "chat.send", "conflict", {**params, "text": "不同内容"})
        engine.call("task.subscribe", {"taskId": task_id, "afterSeq": 0})
        terminal = engine.until_finished(task_id)
        self.assertEqual(terminal["data"]["status"], "completed")
        seen = [frame["event"] for frame in engine.events]
        self.assertEqual([event["seq"] for event in seen] + [terminal["seq"]], list(range(1, terminal["seq"] + 1)))
        self.assertEqual(
            "".join(event["data"]["text"] for event in seen if event["type"] == "message.delta"),
            engine.call("task.get", {"taskId": task_id})["assistantMessage"]["text"],
        )
        retry = engine.call("chat.send", params)
        self.assertEqual(retry["assistantMessage"]["text"], "已找到一条模拟来源。")
        self.assertEqual(retry["lastSeq"], terminal["seq"])
        self.assertEqual(
            engine.call("task.events", {"taskId": task_id, "afterSeq": retry["lastSeq"]})["events"], []
        )
        self.assertEqual(len(engine.call("task.result", {"taskId": task_id})["sources"]), 1)
        page = engine.call("chat.messages", {"chatId": chat_id, "limit": 1})
        self.assertEqual(page["items"][0]["text"], "搜一下")
        next_page = engine.call("chat.messages", {"chatId": chat_id, "cursor": page["nextCursor"]})
        self.assertEqual(next_page["items"][0]["role"], "assistant")
        self.assertIsNone(next_page["nextCursor"])

        engine.call("chat.setProject", {"chatId": chat_id, "projectId": second["id"]})
        bound = engine.call("chat.send", {**params, "clientMessageId": "other"})
        self.assertEqual(bound["task"]["projectId"], second["id"])
        engine.call("task.subscribe", {"taskId": bound["task"]["id"], "afterSeq": 0})
        engine.until_finished(bound["task"]["id"])

    def test_images_and_wire_size_limit(self):
        engine = self.engine()
        chat_id = engine.call("chat.create")["id"]
        picture = png(MAX_IMAGE_BYTES)
        params = {"chatId": chat_id, "clientMessageId": "images", "images": [picture] * 4}
        self.assert_error(engine, "chat.send", "model_image_unsupported", {**params, "modelId": "mock-text"})
        self.assert_error(engine, "chat.send", "invalid_params", {**params, "images": [png()] * 5})
        self.assert_error(engine, "chat.send", "invalid_image", {
            **params, "images": [{**png(), "mediaType": "image/jpeg"}],
        })
        self.assert_error(engine, "chat.send", "image_too_large", {**params, "images": [png(MAX_IMAGE_BYTES + 1)]})
        result = engine.call("chat.send", params)
        message = result["userMessage"]
        self.assertEqual(message["text"], "")
        self.assertEqual(len(message["images"]), 4)
        image = message["images"][0]
        self.assertEqual(image["sizeBytes"], MAX_IMAGE_BYTES)
        self.assertNotIn("dataBase64", image)
        saved = engine.call("image.get", {"chatId": chat_id, "imageId": image["id"]})
        self.assertEqual(saved["dataBase64"], picture["dataBase64"])
        self.assert_error(engine, "image.get", "not_found", {"chatId": "chat_demo", "imageId": image["id"]})

    def test_cancel_failure_and_simulated_undo(self):
        engine = self.engine()
        chat_id = engine.call("chat.create", {"projectId": "proj_demo"})["id"]
        params = {"chatId": chat_id, "clientMessageId": "slow", "text": "等一等", "scenario": "slow"}
        slow = engine.call("chat.send", params)["task"]
        self.assert_error(engine, "chat.setProject", "busy", {"chatId": chat_id, "projectId": None})
        engine.call("task.subscribe", {"taskId": slow["id"], "afterSeq": 0})
        self.assertEqual(engine.call("task.cancel", {"taskId": slow["id"]})["status"], "cancelled")
        terminal = engine.until_finished(slow["id"])
        self.assertEqual(terminal["data"]["status"], "cancelled")
        self.assertEqual(engine.call("task.cancel", {"taskId": slow["id"]})["status"], "cancelled")
        self.assertEqual(engine.call("task.get", {"taskId": slow["id"]})["lastSeq"], terminal["seq"])

        for scenario, status in [("failure", "failed"), ("artifact", "completed")]:
            task = engine.call("chat.send", {**params, "clientMessageId": scenario, "scenario": scenario})["task"]
            engine.call("task.subscribe", {"taskId": task["id"], "afterSeq": 0})
            final = engine.until_finished(task["id"])
            self.assertEqual(final["data"]["status"], status)
            if scenario == "failure":
                self.assertEqual(final["data"]["error"]["code"], "model_error")
            else:
                result = engine.call("task.result", {"taskId": task["id"]})
                self.assertIn("+行舟模拟产物", result["files"][0]["diff"])
                self.assertEqual(result["undo"], "available")
                engine.call("chat.setProject", {"chatId": chat_id, "projectId": None})
                for _ in range(2):
                    self.assertEqual(engine.call("task.undo", {"taskId": task["id"]})["undo"], "undone")
                paged = engine.call("task.events", {"taskId": task["id"], "afterSeq": final["seq"]})
                self.assertEqual([event["type"] for event in paged["events"]], ["task.undo"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
