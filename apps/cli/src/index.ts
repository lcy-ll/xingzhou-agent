#!/usr/bin/env node
import { ArgParser, UsageError, csvOption, numberOption, requireValue } from "./args.js";
import { runDemoCommand } from "./commands/demo.js";
import { runReplayCommand } from "./commands/replay.js";
import { readChecks, readPrompt, runTaskCommand } from "./commands/run.js";
import { runToolsCommand } from "./commands/tools.js";
import { createPainter } from "./format.js";
import { createModel } from "./model-factory.js";

const VERSION = "0.1.0";

const BOOLEAN_FLAGS = new Set([
  "json",
  "no-color",
  "keep",
  "allow-outside-paths",
  "help",
  "version",
]);

const ALIASES: Record<string, string> = { p: "project", h: "help", v: "version" };

const RUN_OPTIONS = [
  "project",
  "prompt",
  "prompt-file",
  "model",
  "script",
  "model-name",
  "base-url",
  "api-key-env",
  "temperature",
  "checks",
  "allow-command",
  "allow-outside-paths",
  "timeout",
  "max-steps",
  "artifacts-dir",
  "json",
  "no-color",
  "help",
];

const DEMO_OPTIONS = ["keep", "dir", "json", "no-color", "help"];

const REPLAY_OPTIONS = ["file", "after-seq", "help"];

const TOOLS_OPTIONS = ["json", "no-color", "help"];

function helpText(): string {
  return `行舟 Agent 本地 CLI v${VERSION}

用法：
  xingzhou demo [选项]                    运行确定性演示（临时项目 + 脚本模型，无需密钥）
  xingzhou run --prompt <text> [选项]     在项目上执行一次 Agent 任务
  xingzhou replay --file <path> [--after-seq <n>]  回放 run --json 日志中的协议事件
  xingzhou tools [--json]                 列出全部内置工具与参数 schema
  xingzhou help                           显示本帮助
  xingzhou version                        显示版本

run 选项：
  -p, --project <dir>        项目目录，默认当前目录
      --prompt <text>        任务提示
      --prompt-file <file>   从文件读取任务提示
      --model <kind>         scripted | openai，默认 scripted
      --script <file>        scripted 模型的轮次脚本（JSON）
      --model-name <name>    openai 模型名（或环境变量 XINGZHOU_MODEL_NAME）
      --base-url <url>       OpenAI 兼容接口地址（或 XINGZHOU_MODEL_BASE_URL）
      --api-key-env <env>    API Key 环境变量名，默认 XINGZHOU_MODEL_API_KEY
      --temperature <n>      采样温度
      --checks <file>        检查项 JSON 数组（任务结束后执行）
      --allow-command <csv>  授权可运行的命令，可重复，如 node,npm
      --allow-outside-paths  允许命令参数使用项目外绝对路径
      --timeout <ms>         单条命令超时，默认 20000
      --max-steps <n>        最多模型步数，默认 16
      --artifacts-dir <dir>  备份与产物目录，默认系统临时目录
      --json                 协议事件以 JSONL 输出，末尾输出结果 JSON
      --no-color             禁用颜色

replay 选项：
      --file <path>          单次 run --json 的 stdout 文件，允许缺少结果尾行
      --after-seq <n>        非负十进制安全整数，默认 0，只输出 seq > n 的事件
      回放保留事件顺序及字段，跳过结果尾行。文件读取或格式错误退出 1，参数错误退出 2，诊断写入 stderr。

demo 选项：
      --keep                 保留临时项目与产物目录
      --dir <path>           指定演示项目目录（默认新建临时目录）
      --json                 输出事件 JSONL 与完整演示结果 JSON

示例：
  xingzhou demo
  xingzhou demo --keep
  xingzhou run -p ./my-project --prompt "修复失败的单测并验证" --script ./script.json --checks ./checks.json --allow-command node,npm --max-steps 12

  dir=$(mktemp -d)
  printf '%s\\n' '[{"text":"完成"}]' > "$dir/script.json"
  xingzhou run -p "$dir" --prompt "输出一条消息" --script "$dir/script.json" --json > "$dir/run.jsonl"
  xingzhou replay --file "$dir/run.jsonl" --after-seq 1

退出码：0 完成；1 任务、演示或回放失败；2 参数错误；130 已取消。
`;
}

function painterFor(parser: ArgParser) {
  const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && !parser.has("no-color");
  return createPainter(color);
}

async function main(argv: string[]): Promise<number> {
  const [command = "help", ...rest] = argv;

  if (command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(helpText());
    return 0;
  }
  if (command === "version" || command === "--version" || command === "-v") {
    process.stdout.write(`xingzhou ${VERSION}\n`);
    return 0;
  }

  if (command === "tools") {
    const parser = new ArgParser(rest, BOOLEAN_FLAGS, ALIASES);
    parser.assertKnown(TOOLS_OPTIONS);
    if (parser.has("help")) {
      process.stdout.write(helpText());
      return 0;
    }
    return runToolsCommand(parser.has("json"), painterFor(parser));
  }

  if (command === "demo") {
    const parser = new ArgParser(rest, BOOLEAN_FLAGS, ALIASES);
    parser.assertKnown(DEMO_OPTIONS);
    if (parser.has("help")) {
      process.stdout.write(helpText());
      return 0;
    }
    return runDemoCommand({
      keep: parser.has("keep"),
      dir: parser.value("dir"),
      json: parser.has("json"),
      painter: painterFor(parser),
    });
  }

  if (command === "replay") {
    const parser = new ArgParser(rest, BOOLEAN_FLAGS, ALIASES);
    if (parser.has("help")) {
      parser.assertKnown(REPLAY_OPTIONS);
      process.stdout.write(helpText());
      return 0;
    }

    const rawCursor = parser.value("after-seq") ?? "0";
    const afterSeq = Number(rawCursor);
    if (!/^\d+$/.test(rawCursor) || !Number.isSafeInteger(afterSeq)) {
      throw new UsageError("--after-seq 需要非负十进制安全整数");
    }
    parser.assertKnown(REPLAY_OPTIONS);
    if (parser.rest().length > 0) throw new UsageError("replay 只接受命名选项");
    return runReplayCommand(requireValue(parser, "file", "run --json 日志路径"), afterSeq);
  }

  if (command === "run") {
    const parser = new ArgParser(rest, BOOLEAN_FLAGS, ALIASES);
    parser.assertKnown(RUN_OPTIONS);
    if (parser.has("help")) {
      process.stdout.write(helpText());
      return 0;
    }

    const painter = painterFor(parser);
    const projectDir = parser.value("project") ?? process.cwd();
    const prompt = await readPrompt(parser.value("prompt"), parser.value("prompt-file"));
    const checks = await readChecks(parser.value("checks"));
    const temperatureRaw = parser.value("temperature");
    const temperature = temperatureRaw === undefined || temperatureRaw === "" ? undefined : Number(temperatureRaw);
    if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0)) {
      throw new UsageError(`--temperature 需要非负数字，收到：${temperatureRaw}`);
    }

    const model = await createModel({
      kind: parser.value("model") ?? "scripted",
      scriptPath: parser.value("script"),
      baseUrl: parser.value("base-url"),
      modelName: parser.value("model-name"),
      apiKeyEnv: parser.value("api-key-env"),
      temperature,
    });

    const allowedCommands = csvOption(parser, "allow-command");
    const timeoutMs = numberOption(parser, "timeout");
    const maxSteps = numberOption(parser, "max-steps");

    return runTaskCommand({
      projectDir,
      prompt,
      model,
      checks,
      authorization:
        allowedCommands.length > 0
          ? {
              allowedCommands,
              allowOutsideProjectPaths: parser.has("allow-outside-paths"),
              maxTimeoutMs: timeoutMs,
            }
          : undefined,
      limits: {
        ...(timeoutMs !== undefined ? { commandTimeoutMs: timeoutMs } : {}),
        ...(maxSteps !== undefined ? { maxSteps } : {}),
      },
      artifactsDir: parser.value("artifacts-dir"),
      json: parser.has("json"),
      painter,
    });
  }

  throw new UsageError(`未知命令：${command}\n\n${helpText()}`);
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    if (error instanceof UsageError) {
      process.stderr.write(`参数错误：${error.message}\n`);
      process.exitCode = 2;
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`运行失败：${message}\n`);
    if (error instanceof Error && error.stack && process.env.XINGZHOU_DEBUG) {
      process.stderr.write(`${error.stack}\n`);
    }
    process.exitCode = 1;
  });
