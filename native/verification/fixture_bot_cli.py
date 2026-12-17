"""用无账号的 stdio 进程模拟三种 CLI，检验选中的模型和运行目录。"""

import json
from pathlib import Path
import sys
import time

kind = sys.argv[1]
model = ""
sandbox = ""
permission = "test-permission"
local_file = Path(f"{kind}-result.txt")


def write(**data):
    print(json.dumps(data, ensure_ascii=False), flush=True)


def rpc(request, **result):
    write(id=request["id"], result=result)


def note(method, **params):
    write(method=method, params=params)


def completed():
    note("item/agentMessage/delta", delta=f"Codex 已使用 {model}")
    note("turn/completed", turn={"status": "completed"})


for line in sys.stdin:
    request = json.loads(line)
    method = request.get("method", request.get("type"))
    params = request.get("params") or {}
    if kind == "codex" and method == "initialize":
        assert sys.argv[-1] == "app-server"
        rpc(request, userAgent="fixture")
    elif kind == "codex" and method == "model/list":
        rpc(request, data=[
            {"model": "fixture-codex-a", "displayName": "Codex A"},
            {"model": "fixture-codex-b", "displayName": "Codex B",
             "supportedReasoningEfforts": [{"reasoningEffort": "high"}]},
            {"model": "hidden", "hidden": True},
        ])
    elif kind == "codex" and method == "thread/start":
        assert Path(params["cwd"]) == Path.cwd()
        model = params["model"]
        sandbox = params["sandbox"]
        rpc(request, thread={"id": "codex-thread"})
    elif kind == "codex" and method == "turn/start":
        rpc(request, turn={"id": "codex-turn"})
        prompt = params["input"][0]["text"]
        if "等待取消" in prompt:
            time.sleep(30)
        if "只读验证" in prompt:
            assert (sandbox, params["threadId"]) == ("read-only", "codex-thread")
            completed()
        else:
            assert sandbox == "read-only" and params["effort"] == "high"
            write(method="item/fileChange/requestApproval", id=permission,
                  params={"itemId": "file", "reason": "在项目内写入测试文件"})
    elif kind == "codex" and method is None and request.get("id") == permission:
        if request["result"]["decision"] == "accept":
            local_file.write_text(model)
            note("item/completed", item={"type": "fileChange", "status": "completed",
                                         "changes": [{"path": str(local_file)}]})
        completed()
    elif kind == "pi" and method == "get_available_models":
        assert sys.argv[-3:] == ["--mode", "rpc", "--no-session"]
        write(id=request["id"], type="response", success=True,
              data={"models": [{"id": "a", "provider": "local", "name": "Pi A"},
                               {"id": "b", "provider": "local", "name": "Pi B"}]})
    elif kind == "pi" and method == "set_model":
        model = f"{request['provider']}/{request['modelId']}"
        write(id=request["id"], type="response", success=True)
    elif kind == "pi" and method == "prompt":
        write(id=request["id"], type="response", success=True, data={"disposition": "started"})
        local_file.write_text(model)
        write(type="message_update", assistantMessageEvent={"type": "text_delta", "delta": f"Pi 已使用 {model}"})
        write(type="agent_end")
        write(type="agent_settled")
    elif kind == "acp" and method == "initialize":
        assert request["jsonrpc"] == "2.0"
        rpc(request, protocolVersion=1)
    elif kind == "acp" and method == "session/new":
        assert Path(params["cwd"]) == Path.cwd()
        rpc(request, sessionId="acp-session", configOptions=[{
            "id": "model-pick", "category": "model", "type": "select", "options": [
                {"group": "local", "name": "Local", "options": [
                    {"value": "local/acp-a", "name": "ACP A"}, {"value": "local/acp-b", "name": "ACP B"},
                ]},
            ],
        }])
    elif kind == "acp" and method == "session/set_config_option":
        assert params["configId"] == "model-pick"
        model = params["value"]
        rpc(request, configOptions=[])
    elif kind == "acp" and method == "session/prompt":
        local_file.write_text(model)
        note("session/update", sessionId="acp-session",
             update={"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": f"ACP 已使用 {model}"}})
        rpc(request, stopReason="end_turn")
