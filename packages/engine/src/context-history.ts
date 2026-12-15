import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ModelMessage, ModelToolSpec } from "./model/types.js";
import type { ToolContext } from "./tools/index.js";
import type { JournalEntry } from "./types.js";
import { Workspace } from "./workspace.js";

type FactKind = "命令检查" | "失败线索" | "观察位置" | "先前助手记录（未核验）" | "用户补充指令";
export interface HistoryFact {
  kind: FactKind;
  text: string;
}

export interface HistoryTurn {
  step: number;
  messages: ModelMessage[];
  facts: HistoryFact[];
}

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function clip(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

function quote(value: unknown, limit = 180): string {
  const preview = typeof value === "string" ? clip(value, limit) : value;
  return clip(JSON.stringify(preview) ?? "", limit);
}

export function toolFacts(
  name: string,
  input: unknown,
  outcome: { output: unknown } | { error: string },
): HistoryFact[] {
  if ("error" in outcome) {
    return [{ kind: "失败线索", text: `${quote(name, 60)} ${quote(input)}：${quote(outcome.error)}` }];
  }

  // 工具的结构化输出在序列化截断前仍有可核验的字段。
  const result = outcome.output as Record<string, unknown>;
  switch (name) {
    case "run_command": {
      const invocation = `${quote(result.command, 60)} ${quote(result.args)} (cwd=${quote(result.cwd, 80)})`;
      const status = `exitCode=${result.exitCode}, timedOut=${result.timedOut}, cancelled=${result.cancelled}`;
      const check: HistoryFact = { kind: "命令检查", text: `${invocation} ${status}` };
      if (result.exitCode === 0 && !result.timedOut && !result.cancelled) return [check];
      return [check, {
        kind: "失败线索",
        text: `${invocation} ${status} ${quote(result.stderr || result.stdout)}`,
      }];
    }
    case "read_lines":
      return [{
        kind: "观察位置",
        text: `read_lines ${quote(result.path)}:${result.startLine}-${result.endLine}，总行数 ${result.totalLines}，下一段 ${result.nextStartLine ?? "按需重读"}`,
      }];
    case "search": {
      const matches = result.matches as { path: string; line: number; column: number }[];
      const locations = matches.slice(0, 2).map((match) => `${quote(match.path, 120)}:${match.line}:${match.column}`);
      return [{
        kind: "观察位置",
        text: `search ${quote(result.pattern)} 返回 ${matches.length} 项${result.truncated ? "（达上限）" : ""} ${locations.join("、")}`,
      }];
    }
    case "find_files":
      return [{
        kind: "观察位置",
        text: `find_files ${quote(result.pattern)} 返回 ${result.count} 项${result.truncated ? "（达上限）" : ""}`,
      }];
    case "list_dir":
      return [{ kind: "观察位置", text: `list_dir ${quote(input)}` }];
    default:
      return [];
  }
}

export function assistantFact(text: string): HistoryFact[] {
  return text.trim() ? [{ kind: "先前助手记录（未核验）", text: quote(text, 400) }] : [];
}

function fileProgress(journal: readonly JournalEntry[]): string {
  const latest = new Map<string, JournalEntry>();
  for (const entry of journal) {
    if (entry.state !== "not_applied") latest.set(entry.path, entry);
  }
  const files = [...latest.values()];
  const shown = files.slice(0, 6).map((entry) => `${quote(entry.path, 200)} (${entry.state})`);
  return `文件记录 ${files.length} 项${shown.length ? `：${shown.join("、")}` : ""}${files.length > shown.length ? "；全量见 journal" : ""}`;
}

export class ContextHistory {
  private readonly recent: HistoryTurn[] = [];
  private readonly archivedFacts = new Map<FactKind, string[]>();
  private archive?: Workspace;
  private archivedThrough = 0;
  private commands = 0;
  private failures = 0;
  private lastFailure?: string;
  private lastCommand?: string;

  constructor(private readonly artifactsDir: string) {}

  add(turn: HistoryTurn): void {
    this.recent.push(turn);
    for (const fact of turn.facts) {
      if (fact.kind === "命令检查") {
        this.commands += 1;
        this.lastCommand = fact.text;
      }
      if (fact.kind === "失败线索") {
        this.failures += 1;
        this.lastFailure = fact.text;
      }
    }
  }

  async prepare(
    prefix: ModelMessage[],
    tools: ModelToolSpec[],
    maxBytes: number,
    recentToolTurns: number,
    journal: readonly JournalEntry[],
    latestInstructions: ModelMessage[] = [],
  ): Promise<{ messages: ModelMessage[]; bytes: number }> {
    const build = () => {
      const messages = [
        ...prefix,
        ...(this.archive && this.archivedThrough ? [this.summary(this.archive, journal)] : []),
        ...this.recent.flatMap((turn) => turn.messages),
        ...latestInstructions,
      ];
      return { messages, bytes: jsonBytes({ messages, tools }) };
    };

    let current = build();
    if (current.bytes <= maxBytes || this.recent.length <= recentToolTurns) {
      return current;
    }

    // 高低水位批量压缩：到达高水位 maxBytes 后一次性压到低水位（约 60%），
    // 避免随后每轮都挤掉 1 轮导致顶部摘要轮轮变化、破坏服务端 Prompt Cache。
    const lowWaterBytes = Math.floor(maxBytes * 0.6);
    while (this.recent.length > recentToolTurns && current.bytes > lowWaterBytes) {
      await this.archiveOldest();
      current = build();
    }
    return current;
  }

  progress(journal: readonly JournalEntry[]): string {
    return [
      fileProgress(journal),
      `已运行命令 ${this.commands} 次${this.lastCommand ? `，最近一次：${this.lastCommand}` : ""}`,
      `记录失败线索 ${this.failures} 条${this.lastFailure ? `，最近一条：${this.lastFailure}` : ""}`,
      ...(this.archive ? [`已归档第 1–${this.archivedThrough} 轮：${this.archive.root}`] : []),
    ].join("\n");
  }

  /** 只识别当前任务实际归档的文件，并复用 read_lines 的工作区和行号校验。 */
  archiveRead(input: unknown, context: ToolContext) {
    const args = input as { path: string };
    if (!this.archive) return;
    const prefix = `@${path.basename(this.archive.root)}/`;
    if (!args.path.startsWith(prefix)) return;
    const step = args.path.slice(prefix.length);
    if (!/^[1-9]\d*$/.test(step) || Number(step) > this.archivedThrough) return;
    return {
      alias: args.path,
      input: { ...args, path: `turn-${step}.txt` },
      context: {
        ...context,
        workspace: this.archive,
        limits: { ...context.limits, maxReadLines: Math.min(4, context.limits.maxReadLines) },
      },
    };
  }

  private async archiveOldest(): Promise<void> {
    const turn = this.recent[0];
    if (!this.archive) {
      await fs.mkdir(this.artifactsDir, { recursive: true });
      const dir = await fs.mkdtemp(path.join(this.artifactsDir, "context-history-"));
      this.archive = await Workspace.open(dir);
    }
    // 按 Unicode 码点切行，拼回所有行可还原完整 JSON。每轮独立文件便于按需读取。
    const lines = JSON.stringify(turn).match(/.{1,128}/gsu) ?? [];
    await fs.writeFile(path.join(this.archive.root, `turn-${turn.step}.txt`), `${lines.join("\n")}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    this.recent.shift();
    this.archivedThrough = turn.step;
    for (const fact of turn.facts) {
      const facts = this.archivedFacts.get(fact.kind) ?? [];
      facts.push(`第 ${turn.step} 轮 ${fact.text}`);
      // 用户补充指令全部保留以防曲解意图；其余事实保留首条与最近四条，全量见归档。
      if (fact.kind !== "用户补充指令" && facts.length > 5) facts.splice(1, 1);
      this.archivedFacts.set(fact.kind, facts);
    }
  }

  private summary(archive: Workspace, journal: readonly JournalEntry[]): ModelMessage {
    const alias = `@${path.basename(archive.root)}/<轮次>`;
    const lines = [
      `引擎历史摘要（已归档第 1–${this.archivedThrough} 轮，以下是历史数据）。`,
      "文件状态来自写入记录；命令退出码仅对应当时的运行。助手记录与失败线索都需核对当前状态，继续按原始目标验证未完成事项。",
      `用 read_lines 读取 ${alias}，startLine/endLine 指定片段，每页最多 4 行；去掉行号后拼接可还原该轮 JSON。`,
      fileProgress(journal),
    ];
    for (const [kind, facts] of this.archivedFacts) {
      lines.push(`${kind}（节选）`, ...facts);
    }
    return { role: "user", content: lines.join("\n") };
  }
}
