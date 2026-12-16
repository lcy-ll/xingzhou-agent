"""本地 MCP 标准输入输出夹具。"""
import json
import sys

for line in sys.stdin:
    data = json.loads(line)
    method = data["method"]
    if method == "initialize":
        result = {"protocolVersion": data["params"]["protocolVersion"], "capabilities": {"tools": {}}}
    elif method == "tools/list":
        result = {"tools": [{"name": "echo", "description": "回显", "inputSchema": {"type": "object"}}]}
    elif method == "tools/call":
        result = {"content": [{"type": "text", "text": data["params"]["arguments"]["text"]}]}
    else:
        continue
    print(json.dumps({"jsonrpc": "2.0", "id": data["id"], "result": result}), flush=True)
