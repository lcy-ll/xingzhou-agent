import type { CheckResult, JournalEntry, RunTaskResult } from "@xingzhou/engine";
import type { DiffFile, TaskEvent } from "@xingzhou/protocol";

const codes = {
  reset: "\u001b[0m",
  dim: "\u001b[2m",
  bold: "\u001b[1m",
  red: "\u001b[31m",
  green: "\u001b[32m",
  yellow: "\u001b[33m",
  blue: "\u001b[34m",
  cyan: "\u001b[36m",
  gray: "\u001b[90m",
};

export interface OutputOptions {
  color: boolean;
  json: boolean;
}

export function createPainter(color: boolean) {
  const wrap = (code: string, text: string) => (color ? `${code}${text}${codes.reset}` : text);
  return {
    dim: (text: string) => wrap(codes.dim, text),
    bold: (text: string) => wrap(codes.bold, text),
    red: (text: string) => wrap(codes.red, text),
    green: (text: string) => wrap(codes.green, text),
    yellow: (text: string) => wrap(codes.yellow, text),
    blue: (text: string) => wrap(codes.blue, text),
    cyan: (text: string) => wrap(codes.cyan, text),
    gray: (text: string) => wrap(codes.gray, text),
  };
}

export type Painter = ReturnType<typeof createPainter>;

function clip(value: unknown, max = 300): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) return "";
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length <= max ? singleLine : `${singleLine.slice(0, max)}…`;
}

export function formatEvent(event: TaskEvent, painter: Painter): string[] {
  const tag = `${String(event.seq).padStart(3, " ")} ${event.type.padEnd(13, " ")}`;
  switch (event.type) {
    case "status":
      return [`${painter.gray(tag)} ${painter.cyan(event.data.status)}`];
    case "user_message":
      return [`${painter.gray(tag)} ${painter.bold(event.data.text)}`];
    case "text_delta":
      return [`${painter.gray(tag)} ${event.data.text}`];
    case "tool_started": {
      const input = event.data.input === undefined ? "" : ` ${painter.dim(clip(event.data.input, 220))}`;
      return [`${painter.gray(tag)} ${painter.blue(event.data.tool)}${input}`];
    }
    case "tool_result": {
      if (event.data.error) {
        return [`${painter.gray(tag)} ${painter.red(`错误：${event.data.error}`)}`];
      }
      return [`${painter.gray(tag)} ${painter.dim(`结果：${clip(event.data.output, 500)}`)}`];
    }
    case "file_changed":
      return [`${painter.gray(tag)} ${event.data.change.padEnd(8, " ")} ${event.data.path}`];
    case "check_result": {
      const mark = event.data.passed ? painter.green("通过") : painter.red("失败");
      return [`${painter.gray(tag)} ${event.data.name} ${mark} ${painter.dim(clip(event.data.detail ?? "", 200))}`];
    }
    case "usage":
      return [
        `${painter.gray(tag)} ${painter.dim(
          `输入 ${event.data.inputTokens ?? 0} / 输出 ${event.data.outputTokens ?? 0} tokens`,
        )}`,
      ];
    case "terminal": {
      const label =
        event.data.status === "completed"
          ? painter.green("completed")
          : event.data.status === "cancelled"
            ? painter.yellow("cancelled")
            : painter.red(event.data.status);
      return [`${painter.gray(tag)} ${label}${event.data.error ? ` ${painter.red(event.data.error)}` : ""}`];
    }
    default:
      return [`${painter.gray(tag)} ${clip(event, 400)}`];
  }
}

export function formatChecks(checks: CheckResult[], painter: Painter): string[] {
  if (checks.length === 0) return [painter.dim("（未配置检查项）")];
  return checks.map((check) => {
    const mark = check.passed ? painter.green("PASS") : painter.red("FAIL");
    return `${mark} ${check.name} ${painter.dim(`exit=${check.exitCode ?? "-"} ${check.durationMs}ms`)}\n${check.detail
      .split("\n")
      .map((line) => `     ${painter.gray(line)}`)
      .join("\n")}`;
  });
}

export function formatDiff(files: DiffFile[], painter: Painter): string[] {
  if (files.length === 0) return [painter.dim("（无文件改动）")];
  const lines: string[] = [];
  for (const file of files) {
    lines.push(painter.bold(file.path));
    for (const line of file.diff.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) lines.push(painter.green(line));
      else if (line.startsWith("-") && !line.startsWith("---")) lines.push(painter.red(line));
      else if (line.startsWith("@@")) lines.push(painter.cyan(line));
      else lines.push(painter.dim(line));
    }
  }
  return lines;
}

export function formatJournal(entries: JournalEntry[], painter: Painter): string[] {
  if (entries.length === 0) return [painter.dim("（无改动记录）")];
  return entries.map((entry) => {
    const hashes = `${entry.beforeHash?.slice(0, 8) ?? "∅"} → ${entry.afterHash?.slice(0, 8) ?? "∅"}`;
    const sizes = `${entry.beforeBytes ?? "∅"}B → ${entry.afterBytes ?? "∅"}B`;
    return `${entry.change.padEnd(8, " ")} ${entry.path}  ${painter.dim(`${hashes}  ${sizes}`)}${
      entry.backupPath ? `\n         备份：${painter.gray(entry.backupPath)}` : ""
    }`;
  });
}

export function formatSummary(result: RunTaskResult, painter: Painter): string[] {
  return [
    `${painter.bold("任务")} ${result.task.id}`,
    `${painter.bold("状态")} ${result.task.status}`,
    `${painter.bold("事件")} ${result.events.length} 条（seq ${result.events.at(-1)?.seq ?? 0}）`,
    `${painter.bold("改动")} ${result.journal.length} 次文件写入，diff ${result.diff.length} 个文件`,
    `${painter.bold("检查")} ${result.checks.filter((check) => check.passed).length}/${result.checks.length} 通过`,
    `${painter.bold("用量")} 输入 ${result.usage.inputTokens} / 输出 ${result.usage.outputTokens} tokens`,
    `${painter.bold("产物")} ${result.artifactsDir}`,
    ...(result.text ? ["", painter.bold("模型结论"), result.text] : []),
  ];
}

/** 流式文本直接写 stdout；其余协议事件按条打印，JSON 模式下输出 JSONL。 */
export class EventRenderer {
  private streaming = false;

  constructor(
    private readonly json: boolean,
    private readonly painter: Painter,
  ) {}

  handle(event: TaskEvent): void {
    if (this.json) {
      process.stdout.write(`${JSON.stringify(event)}\n`);
      return;
    }
    if (event.type === "text_delta") {
      this.streaming = true;
      process.stdout.write(event.data.text);
      return;
    }
    if (this.streaming) {
      process.stdout.write("\n");
      this.streaming = false;
    }
    for (const line of formatEvent(event, this.painter)) {
      process.stdout.write(`${line}\n`);
    }
  }

  finish(): void {
    if (this.streaming) {
      process.stdout.write("\n");
      this.streaming = false;
    }
  }
}
