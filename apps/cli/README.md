# @xingzhou/cli

行舟 Agent 的本地命令行入口（M1）。通过 `@xingzhou/engine` 驱动单次任务，输出协议事件、检查结果与 diff。

## 构建

首次构建前需在仓库根执行 `npm install`，让 npm workspaces 建立 `@xingzhou/engine` 链接（本工单安装时使用了 `--no-package-lock`，因此锁文件未变）。

```sh
npx tsc -p packages/engine/tsconfig.json   # CLI 依赖引擎构建产物
npx tsc -p apps/cli/tsconfig.json
```

构建后可执行：

```sh
node apps/cli/dist/index.js --help
node apps/cli/dist/index.js demo
```

`npm link` 或安装工作区后可使用 `xingzhou` 命令（`bin` 已指向 `dist/index.js`）。

## 命令

### `xingzhou demo`

用临时示例项目 + 内置脚本模型跑完 定位 → 修改 → 验证 → diff → 撤销 闭环，不需要任何密钥：

```sh
node apps/cli/dist/index.js demo
node apps/cli/dist/index.js demo --keep          # 保留临时项目与产物
node apps/cli/dist/index.js demo --dir ./demo    # 指定项目目录
node apps/cli/dist/index.js demo --json          # 事件 JSONL + 结果 JSON
```

演示会自检并输出断言表；任一断言失败返回退出码 1。

### `xingzhou run`

```sh
node apps/cli/dist/index.js run \
  --project ./my-project \
  --prompt "修复失败的单测并验证" \
  --model scripted \
  --script ./script.json \
  --checks ./checks.json \
  --allow-command node,npm \
  --max-steps 12 \
  --no-color
```

主要选项：

| 选项 | 说明 |
| --- | --- |
| `-p, --project <dir>` | 项目目录，默认当前目录 |
| `--prompt <text>` / `--prompt-file <file>` | 任务提示（二选一） |
| `--model <scripted\|openai>` | 模型类型，默认 `scripted` |
| `--script <file>` | scripted 模型的轮次脚本 |
| `--model-name` / `--base-url` / `--api-key-env` / `--temperature` | openai 兼容接口配置 |
| `--checks <file>` | 检查项 JSON 数组 |
| `--allow-command <csv>` | 授权可运行命令，可重复 |
| `--allow-outside-paths` | 允许命令参数使用项目外绝对路径 |
| `--timeout <ms>` | 单条命令超时，默认 20000 |
| `--max-steps <n>` | 最多模型步数，默认 16 |
| `--artifacts-dir <dir>` | 备份与产物目录 |
| `--json` | 事件 JSONL + 末尾结果 JSON |
| `--no-color` | 禁用颜色 |

未传 `--allow-command` 时，模型调用 `run_command` 会被拒绝（检查项不受影响）。

### `xingzhou replay`

从单次 `xingzhou run --json` 保存的 stdout 回放协议事件。以下命令用脚本模型生成日志，无需模型密钥：

```sh
dir=$(mktemp -d)
printf '%s\n' '[{"text":"完成"}]' > "$dir/script.json"
node apps/cli/dist/index.js run -p "$dir" --prompt "输出一条消息" --script "$dir/script.json" --json > "$dir/run.jsonl"
node apps/cli/dist/index.js replay --file "$dir/run.jsonl"
node apps/cli/dist/index.js replay --file "$dir/run.jsonl" --after-seq 1
```

`--after-seq` 接受非负十进制安全整数，默认 `0`。stdout 只包含 `seq` 严格大于游标的事件 JSONL，保留原顺序和字段。结果尾行会被跳过，只有完整事件行的日志也可以回放。游标达到或超过末条事件序号时，stdout 为空，退出码为 `0`。

输入限定为单次 `run --json` 的日志。缺少参数或游标非法时退出 `2`。文件无法读取、没有事件、JSON 损坏或事件序号并非严格递增的正安全整数时退出 `1`。错误写入 stderr，格式错误标出文件与行号，stdout 不输出部分事件。

### `xingzhou tools`

列出六项工具及其参数 schema：

```sh
node apps/cli/dist/index.js tools
node apps/cli/dist/index.js tools --json
```

## 脚本模型格式

`--script` 接受数组，或 `{ "turns": [...], "chunkSize": 24, "usage": { "inputTokens": 640, "outputTokens": 128 } }`：

```json
[
  { "text": "先看结构", "toolCalls": [{ "name": "list_dir", "arguments": { "path": ".", "depth": 2 } }] },
  { "text": "读文件", "toolCalls": [{ "name": "read_lines", "arguments": { "path": "src/a.js", "startLine": 1 } }] },
  { "text": "改一处", "toolCalls": [{ "name": "edit_file", "arguments": { "path": "src/a.js", "oldString": "a - b", "newString": "a + b" } }] },
  { "text": "验证", "toolCalls": [{ "name": "run_command", "arguments": { "command": "node", "args": ["test/check.mjs"] } }] },
  { "text": "完成", "finishReason": "stop" }
]
```

`arguments` 可以是对象（引擎会序列化），也可以是字符串（用于构造非法参数用例）。`toolCalls` 缺省且未给 `finishReason` 时以 `stop` 结束。

## 检查项格式

```json
[
  { "name": "unit-tests", "command": "node", "args": ["test/check.mjs"], "required": true },
  { "name": "typecheck", "command": "npx", "args": ["tsc", "--noEmit"] }
]
```

`required` 默认 `true`；检查项命令需在授权范围内（未授权命令时，检查项自身的命令自动视为已授权）。

## 真实模型接入

OpenAI 兼容接口（如 DeepSeek）：

```sh
export XINGZHOU_MODEL_API_KEY=sk-...
export XINGZHOU_MODEL_NAME=deepseek-chat
export XINGZHOU_MODEL_BASE_URL=https://api.deepseek.com/v1
node apps/cli/dist/index.js run -p ./my-project --prompt "..." --model openai --allow-command node
```

适配器只使用内置 `fetch`，没有额外 SDK 依赖；密钥只从环境变量读取，不写入配置或日志。本工单验收不依赖真实密钥。

## 输出

人类模式：逐条打印协议事件（流式文本直接输出），结束时打印检查结果、diff、改动记录与汇总。
`--json` 模式：stdout 为事件 JSONL，最后一行是结果 JSON（任务、检查、diff、改动记录、用量、产物目录）。

退出码：`0` 完成；`1` 任务、演示或回放失败；`2` 参数错误；`130` 已取消。
