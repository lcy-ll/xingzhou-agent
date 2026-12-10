import { isUtf8 } from "node:buffer";
import { readFile } from "node:fs/promises";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 识别 run --json 的结果尾行，其字段与事件信封不同。
function isRunResult(line: Record<string, unknown>, taskId: string): boolean {
  return !("seq" in line) && !("type" in line) &&
    isRecord(line.task) && line.task.id === taskId &&
    Array.isArray(line.checks) && Array.isArray(line.diff) && Array.isArray(line.journal) &&
    isRecord(line.usage) && typeof line.artifactsDir === "string" && typeof line.backupDir === "string";
}

export async function runReplayCommand(file: string, afterSeq: number): Promise<number> {
  const raw = await readFile(file).catch((error: Error) => {
    throw new Error(`无法读取回放文件 ${file}：${error.message}`);
  });
  if (raw.length === 0) throw new Error(`回放文件 ${file} 没有事件`);

  const events: string[] = [];
  let taskId: string | undefined;
  let previousSeq = 0;
  let offset = 0;
  for (let lineNumber = 1; offset < raw.length; lineNumber += 1) {
    const newline = raw.indexOf(0x0a, offset);
    const end = newline === -1 ? raw.length : newline;
    const bytes = raw.subarray(offset, end);
    offset = end + 1;
    const location = `${file} 第 ${lineNumber} 行`;
    if (!isUtf8(bytes)) throw new Error(`${location} 不是合法 UTF-8`);
    const line = bytes.toString("utf8");
    const eventLine = newline !== -1 && line.endsWith("\r") ? line.slice(0, -1) : line;
    let record: unknown;
    try {
      record = JSON.parse(eventLine);
    } catch {
      throw new Error(`${location} 不是合法 JSON`);
    }
    if (!isRecord(record)) throw new Error(`${location} 需要是 JSON 对象`);
    if (taskId !== undefined && offset >= raw.length && isRunResult(record, taskId)) break;

    const { seq } = record;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= previousSeq) {
      throw new Error(`${location} 的事件 seq 必须是严格递增的正安全整数`);
    }
    if (
      typeof record.taskId !== "string" || record.taskId.length === 0 ||
      typeof record.at !== "string" ||
      typeof record.type !== "string" || record.type.length === 0 ||
      !isRecord(record.data)
    ) {
      throw new Error(`${location} 缺少有效的事件字段 taskId、at、type 或 data`);
    }
    taskId ??= record.taskId;
    if (record.taskId !== taskId) throw new Error(`${location} 的事件 taskId 与首条事件不一致`);

    previousSeq = seq;
    if (seq > afterSeq) events.push(eventLine);
  }

  if (events.length > 0) process.stdout.write(`${events.join("\n")}\n`);
  return 0;
}
