import * as fs from "node:fs/promises";
import { startTask, type CheckSpec, type CommandAuthorization, type Limits, type ModelAdapter } from "@xingzhou/engine";
import { EventRenderer, formatChecks, formatDiff, formatJournal, formatSummary, type Painter } from "../format.js";
import { UsageError } from "../args.js";

export interface RunOptions {
  projectDir: string;
  prompt: string;
  model: ModelAdapter;
  checks: CheckSpec[];
  authorization?: CommandAuthorization;
  limits?: Partial<Limits>;
  artifactsDir?: string;
  json: boolean;
  painter: Painter;
}

export async function readPrompt(prompt?: string, promptFile?: string): Promise<string> {
  if (prompt && prompt.trim().length > 0) return prompt;
  if (promptFile) {
    const text = await fs.readFile(promptFile, "utf8").catch((error: Error) => {
      throw new UsageError(`无法读取 --prompt-file：${error.message}`);
    });
    if (text.trim().length === 0) throw new UsageError(`--prompt-file 内容为空：${promptFile}`);
    return text;
  }
  throw new UsageError("缺少任务提示：请传 --prompt 或 --prompt-file");
}

export async function readChecks(checkFile?: string): Promise<CheckSpec[]> {
  if (!checkFile) return [];
  const raw = await fs.readFile(checkFile, "utf8").catch((error: Error) => {
    throw new UsageError(`无法读取 --checks 文件：${error.message}`);
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new UsageError(`--checks 文件不是合法 JSON：${(error as Error).message}`);
  }
  if (!Array.isArray(parsed)) throw new UsageError("--checks 文件需要是检查项数组");
  return parsed.map((item, index) => {
    if (typeof item !== "object" || item === null) {
      throw new UsageError(`检查项第 ${index + 1} 项不是对象`);
    }
    const record = item as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name.length === 0) {
      throw new UsageError(`检查项第 ${index + 1} 项缺少 name`);
    }
    if (typeof record.command !== "string" || record.command.length === 0) {
      throw new UsageError(`检查项 ${record.name} 缺少 command`);
    }
    const args = Array.isArray(record.args)
      ? record.args.map((arg) => {
          if (typeof arg !== "string") throw new UsageError(`检查项 ${record.name} 的 args 必须是字符串数组`);
          return arg;
        })
      : undefined;
    return {
      name: record.name,
      command: record.command,
      args,
      timeoutMs: typeof record.timeoutMs === "number" ? record.timeoutMs : undefined,
      required: typeof record.required === "boolean" ? record.required : undefined,
    };
  });
}

export async function runTaskCommand(options: RunOptions): Promise<number> {
  const renderer = new EventRenderer(options.json, options.painter);
  const session = startTask({
    projectDir: options.projectDir,
    prompt: options.prompt,
    model: options.model,
    checks: options.checks,
    authorization: options.authorization,
    limits: options.limits,
    artifactsDir: options.artifactsDir,
    onEvent: (event) => renderer.handle(event),
  });

  let interrupted = 0;
  const onSignal = () => {
    interrupted += 1;
    if (interrupted === 1) {
      process.stderr.write("\n收到中断信号，正在取消任务…\n");
      session.cancel("用户中断");
    } else {
      process.exit(130);
    }
  };
  process.on("SIGINT", onSignal);

  let result;
  try {
    result = await session.done;
  } finally {
    process.off("SIGINT", onSignal);
    renderer.finish();
  }

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({
        task: result.task,
        checks: result.checks,
        diff: result.diff,
        journal: result.journal,
        usage: result.usage,
        artifactsDir: result.artifactsDir,
        backupDir: result.backupDir,
      })}\n`,
    );
  } else {
    const out: string[] = ["", options.painter.bold("== 检查结果 =="), ...formatChecks(result.checks, options.painter)];
    out.push("", options.painter.bold("== Diff =="), ...formatDiff(result.diff, options.painter));
    out.push("", options.painter.bold("== 改动记录 =="), ...formatJournal(result.journal, options.painter));
    out.push("", options.painter.bold("== 汇总 =="), ...formatSummary(result, options.painter));
    process.stdout.write(`${out.join("\n")}\n`);
  }

  if (result.task.status === "completed") return 0;
  if (result.task.status === "cancelled") return 130;
  return 1;
}
