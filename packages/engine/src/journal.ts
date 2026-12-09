import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { EngineError, errorMessage } from "./errors.js";
import { createUnifiedDiff } from "./diff.js";
import { decodeUtf8Lossless } from "./text.js";
import type {
  JournalEntry,
  JournalState,
  UndoConflict,
  UndoPreview,
  UndoPreviewChange,
  UndoPreviewStatus,
  UndoReport,
} from "./types.js";
import type { Workspace } from "./workspace.js";

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 记录一次改动的输入：before 为 null 表示文件原本不存在，after 为 null 表示改后删除。 */
export interface JournalInput {
  rel: string;
  before: string | null;
  after: string | null;
  at?: string;
}

/** 读当前文件的核验结果：file 有内容指纹，absent 表示不存在，unreadable 表示无法判定。 */
interface FileSnapshot {
  kind: "file" | "absent" | "unreadable";
  text: string | null;
  hash: string | null;
  reason?: string;
}

/** 已经撤销过（或撤销时被阻断）的记录状态；此时再撤销是空操作。 */
const UNDONE_STATES = new Set<JournalState>(["undone", "conflict", "blocked"]);

/** 一个文件在一趟撤销扫描中的轨迹：磁盘现状、模拟或实际回退后的内容。 */
interface UndoPathTrace {
  rel: string;
  initial: FileSnapshot;
  current: FileSnapshot;
  conflict: UndoConflict | null;
}

interface UndoPass {
  report: UndoReport;
  traces: Map<string, UndoPathTrace>;
}

function changeOf(input: JournalInput): JournalEntry["change"] {
  if (input.before === null) return "added";
  return input.after === null ? "deleted" : "modified";
}

/** 备份文件名的短尾段：取 basename，非 ASCII 安全字符换成下划线，最多 64 个字符。 */
function backupLeafName(rel: string): string {
  const leaf = rel.split(/[\\/]/).pop() ?? "";
  const safe = leaf.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  return safe.length > 0 ? safe : "file";
}

/**
 * 文件改动记录。
 *
 * 写入顺序是「先持久化可核验的改前状态，再改项目文件」：
 * 1. `prepare` 把改前内容落到备份目录、fsync、回读校验，并把记录（含改前/改后指纹与字节数）
 *    写入 `journal.json`；新增文件以 `beforeExists: false` + `beforeHash: null` 记录"原本不存在"。
 * 2. 写入项目文件后调用 `settle`，按当前文件内容核验这次改动到底有没有落地，
 *    把记录定案为 `applied`（已应用）、`not_applied`（未应用）或 `unknown`（无法确认）。
 *    写入抛错但内容已是新值时同样定案为 `applied`，因此中断不会丢记录、也不会误判。
 * 3. `undo` 按记录倒序逐条校验当前文件的改后指纹；指纹不符（手工编辑、删除、重建）就报冲突并
 *    保留用户状态，同一文件更早的历史一并阻断，不跨过冲突覆盖；其余文件照常恢复。
 * 4. `previewUndo` 用同一套校验做只读预演，给出每个文件撤销后的反向 diff 与冲突，不改动任何文件。
 */
export class FileJournal {
  readonly entries: JournalEntry[] = [];
  /** 每个路径在一次任务内的最初内容与最新内容，用于生成单一文件的净 diff */
  private readonly originalByPath = new Map<string, string | null>();
  private readonly latestByPath = new Map<string, string | null>();
  /** 记录对应的改前/改后全文，仅用于生成 diff，不落盘 */
  private readonly texts = new WeakMap<JournalEntry, { before: string | null; after: string | null }>();
  private lastReport: UndoReport | null = null;

  constructor(readonly backupDir: string) {}

  /** 最近一次撤销的报告（含冲突明细）；未撤销前为 null。 */
  get lastUndo(): UndoReport | null {
    return this.lastReport;
  }

  /**
   * 第一阶段：持久化可核验的改前状态（备份 + 记录 + 清单），不改动项目文件。
   * 备份或清单写入失败会抛 `journal_failed`，调用方必须因此放弃修改项目文件。
   */
  async prepare(input: JournalInput): Promise<JournalEntry> {
    const at = input.at ?? new Date().toISOString();
    let backupPath: string | null = null;
    if (input.before !== null) {
      backupPath = await this.writeBackup(input.rel, input.before);
    }

    const entry: JournalEntry = {
      path: input.rel,
      change: changeOf(input),
      at,
      beforeHash: input.before === null ? null : sha256(input.before),
      afterHash: input.after === null ? null : sha256(input.after),
      beforeBytes: input.before === null ? null : Buffer.byteLength(input.before, "utf8"),
      afterBytes: input.after === null ? null : Buffer.byteLength(input.after, "utf8"),
      backupPath,
      beforeExists: input.before !== null,
      state: "pending",
    };
    this.texts.set(entry, { before: input.before, after: input.after });
    this.entries.push(entry);
    try {
      await this.persistManifest();
    } catch (error) {
      this.entries.pop();
      throw new EngineError(
        "journal_failed",
        `无法持久化改动记录，已放弃修改：${errorMessage(error)}`,
        { path: input.rel },
      );
    }
    return entry;
  }

  /**
   * 第二阶段：按当前文件内容核验这次写入是否落地，把 `pending` 记录定案。
   * 传入写入时捕获的错误用于记录失败原因，不影响按内容得出的结论。
   */
  async settle(workspace: Workspace, entry: JournalEntry, error?: unknown): Promise<JournalEntry> {
    const actual = await this.snapshot(workspace, entry.path);
    if (error !== undefined) entry.error = errorMessage(error);
    entry.settledAt = new Date().toISOString();
    entry.state = this.classify(entry, actual);
    if (entry.state === "applied") {
      const texts = this.texts.get(entry);
      if (texts) this.noteChange(entry.path, texts.before, texts.after);
    }
    await this.persistManifestQuiet();
    return entry;
  }

  /**
   * 兼容入口：调用方已经完成写入，直接以"已应用"落记录（备份 + 前后指纹 + 清单）。
   * 新代码请用 `prepare` + `settle`，以便写入失败时区分未应用与已应用。
   */
  async record(input: JournalInput): Promise<JournalEntry> {
    const entry = await this.prepare(input);
    entry.state = "applied";
    entry.settledAt = new Date().toISOString();
    this.noteChange(input.rel, input.before, input.after);
    await this.persistManifestQuiet();
    return entry;
  }

  /** 按记录倒序恢复；返回实际恢复的文件路径（去重）。冲突与跳过明细见 `undoDetailed`。 */
  async undo(workspace: Workspace): Promise<string[]> {
    return (await this.undoDetailed(workspace)).restored;
  }

  /**
   * 按记录倒序恢复，每条记录先校验当前文件的改后指纹：
   * - 指纹相符才回滚到改前状态（新增文件则删除）；
   * - 指纹不符（手工编辑 / 删除 / 重建）或无法读取时保留用户状态并报冲突；
   * - 同一文件一旦冲突，其更早的历史记录一并阻断，不跨过冲突覆盖；
   * - 冲突之外的文件继续恢复。
   * 重复调用不会二次回滚：已 undone / conflict / blocked 的记录直接跳过。
   * 每次调用都重新读取磁盘上的文件与备份，不信任此前预览的结论。
   */
  async undoDetailed(workspace: Workspace): Promise<UndoReport> {
    const pass = await this.undoPass(workspace, false);
    this.lastReport = pass.report;
    await this.persistManifestQuiet();
    return pass.report;
  }

  /**
   * 只读的撤销预览：与 `undoDetailed` 走同一套核验（改后指纹、备份回读与指纹比对），
   * 在内存里按记录倒序模拟回退，不写项目文件、不备份、不改记录状态、不更新 `journal.json`
   * 与 `lastUndo`。同一文件多次修改时逐条倒序模拟：中间若有人工修改，停在该处并报冲突。
   *
   * 每个文件的 `diff` 是「当前磁盘内容 → 实际撤销后会得到的内容」的反向 diff；
   * 有冲突的文件同样给出撤销后仍会保留 / 部分回退到的内容。当前文件无法读取时
   * `before` 为 null、`diff` 为空字符串、`change` 为 `none`。
   */
  async previewUndo(workspace: Workspace): Promise<UndoPreview> {
    const pass = await this.undoPass(workspace, true);
    let status: UndoPreviewStatus;
    if (pass.traces.size === 0) {
      status = this.entries.some((entry) => UNDONE_STATES.has(entry.state))
        ? "already_undone"
        : "no_changes";
    } else {
      status = pass.report.conflicts.length > 0 ? "conflicts" : "ready";
    }
    return {
      status,
      files: [...pass.traces.values()].map(({ rel: filePath, initial, current, conflict }) => {
        const before = initial.kind === "file" ? initial.text : null;
        const after = current.kind === "file" ? current.text : null;
        const diff = initial.kind === "unreadable" ? "" : createUnifiedDiff(filePath, before, after);
        const change: UndoPreviewChange =
          diff.length === 0 ? "none" : after === null ? "delete" : before === null ? "create" : "restore";
        return { path: filePath, change, before, after, diff, conflict };
      }),
      conflicts: pass.report.conflicts,
      checked: pass.report.checked,
    };
  }

  /**
   * 撤销的单趟扫描，实际撤销与只读预览共用：逐条核验当前文件与改前备份，按文件汇总
   * 「撤销前 / 撤销后」的内容。`dryRun` 为 true 时只模拟，不产生任何写入与状态变更。
   */
  private async undoPass(workspace: Workspace, dryRun: boolean): Promise<UndoPass> {
    const restored: string[] = [];
    const conflicts: UndoConflict[] = [];
    const conflictByPath = new Map<string, UndoConflict>();
    const blockedPaths = new Set<string>();
    const traces = new Map<string, UndoPathTrace>();
    let checked = 0;
    let skipped = 0;

    const recordConflict = (entry: JournalEntry, reason: string, actualHash: string | null) => {
      const conflict: UndoConflict = {
        path: entry.path,
        reason,
        expectedHash: entry.afterHash,
        actualHash,
        blockedEntries: 0,
      };
      conflicts.push(conflict);
      conflictByPath.set(entry.path, conflict);
      const trace = traces.get(entry.path);
      if (trace) trace.conflict = conflict;
      if (!dryRun) {
        entry.state = "conflict";
        entry.blockReason = reason;
      }
    };

    const block = (entry: JournalEntry, reason: string) => {
      if (!dryRun) {
        entry.state = "blocked";
        entry.blockReason = reason;
      }
      const conflict = conflictByPath.get(entry.path);
      if (conflict) conflict.blockedEntries += 1;
    };

    /** 取某个文件在本趟扫描中的轨迹；首次遇到时记下磁盘上的当前内容。 */
    const traceFor = async (rel: string, observe: () => Promise<FileSnapshot>): Promise<UndoPathTrace> => {
      let trace = traces.get(rel);
      if (trace === undefined) {
        const observed = await observe();
        trace = { rel, initial: observed, current: observed, conflict: null };
        traces.set(rel, trace);
      }
      return trace;
    };

    for (const entry of [...this.entries].reverse()) {
      checked += 1;

      let actual: FileSnapshot | null = null;
      const observe = async (): Promise<FileSnapshot> => {
        actual ??= await this.snapshot(workspace, entry.path);
        return actual;
      };

      // 中断留下的 pending 记录：先按当前文件核验到底有没有落地；预览只在内存里判定
      let state = entry.state;
      if (state === "pending") {
        const observed = await observe();
        if (dryRun) {
          state = this.classify(entry, observed);
        } else {
          await this.settle(workspace, entry);
          state = entry.state;
        }
      }

      if (state === "unknown") {
        // 无法确认是否落地的记录：预览也要把这个文件列出来
        await traceFor(entry.path, observe);
        const observed = await observe();
        recordConflict(
          entry,
          `无法确认这次写入是否落到文件（${entry.error ?? "未记录原因"}），为避免覆盖用户内容未撤销`,
          observed.hash,
        );
        continue;
      }

      if (state !== "applied") {
        skipped += 1;
        continue;
      }

      const trace = await traceFor(entry.path, observe);
      if (blockedPaths.has(entry.path)) {
        block(entry, "同文件更晚的记录发生冲突，不再跨过冲突回滚");
        skipped += 1;
        continue;
      }

      // 预览没有真的写回，同文件更早的记录要接着看模拟出来的内容
      const current = dryRun ? trace.current : await observe();
      if (current.kind === "unreadable") {
        recordConflict(entry, `无法读取当前文件，未撤销：${current.reason ?? "读取失败"}`, null);
        blockedPaths.add(entry.path);
        continue;
      }

      if (current.hash !== entry.afterHash) {
        const reason =
          entry.afterHash === null && current.kind === "file"
            ? "文件在任务结束后被重新创建，保留当前内容未撤销"
            : current.kind === "absent"
              ? "文件在任务结束后被删除，保留现状未撤销"
              : "文件在任务结束后被手动修改，保留你的内容未撤销";
        recordConflict(entry, reason, current.hash);
        blockedPaths.add(entry.path);
        continue;
      }

      // 新增文件：改前不存在，删除即恢复
      let restoredText: string | null = null;
      if (entry.beforeHash === null) {
        if (!dryRun) {
          try {
            if (current.kind === "file") await workspace.removeFile(entry.path);
          } catch (error) {
            recordConflict(entry, `恢复失败，保留当前内容：${errorMessage(error)}`, current.hash);
            blockedPaths.add(entry.path);
            continue;
          }
        }
      } else {
        const backup = await this.loadBackup(entry);
        if (!backup.ok) {
          recordConflict(entry, `恢复失败，保留当前内容：${backup.reason}`, current.hash);
          blockedPaths.add(entry.path);
          continue;
        }
        restoredText = backup.before;
        if (!dryRun) {
          const failure = await this.writeRestored(workspace, entry, backup.before);
          if (failure !== null) {
            recordConflict(entry, `恢复失败，保留当前内容：${failure}`, current.hash);
            blockedPaths.add(entry.path);
            continue;
          }
        }
      }

      if (!dryRun) {
        entry.state = "undone";
        entry.undoneAt = new Date().toISOString();
      }
      trace.current =
        entry.beforeHash === null
          ? { kind: "absent", text: null, hash: null }
          : { kind: "file", text: restoredText, hash: entry.beforeHash };
      restored.push(entry.path);
    }

    return {
      report: { restored: [...new Set(restored)], conflicts, checked, skipped },
      traces,
    };
  }

  paths(): string[] {
    const changed = this.entries.filter(
      (entry) => entry.state === "applied" || entry.state === "undone",
    );
    return [...new Set(changed.map((entry) => entry.path))];
  }

  /** 净改动：同一文件多次编辑时取最初 before 与最终 after。 */
  diffInputs(): Array<{ path: string; before: string | null; after: string | null }> {
    return [...this.originalByPath.entries()].map(([rel, before]) => ({
      path: rel,
      before,
      after: this.latestByPath.get(rel) ?? null,
    }));
  }

  /** 回读并核验改前备份；实际撤销与只读预览共用。 */
  private async loadBackup(entry: JournalEntry): Promise<{ ok: true; before: string } | { ok: false; reason: string }> {
    if (entry.backupPath === null) return { ok: false, reason: "缺少改前内容备份，无法恢复" };
    try {
      const backupBytes = await fs.readFile(entry.backupPath);
      const decoded = decodeUtf8Lossless(backupBytes);
      if (decoded === null) {
        return { ok: false, reason: "改前备份不是可无损解码的 UTF-8 文本，拒绝覆盖当前文件" };
      }
      if (sha256(decoded) !== entry.beforeHash) {
        return { ok: false, reason: "备份内容与记录的改前指纹不符，拒绝覆盖当前文件" };
      }
      return { ok: true, before: decoded };
    } catch (error) {
      return { ok: false, reason: `改前备份不可读：${errorMessage(error)}` };
    }
  }

  /** 把核验过的改前内容写回；成功返回 null，失败返回原因。调用前已校验改后指纹与备份。 */
  private async writeRestored(workspace: Workspace, entry: JournalEntry, before: string): Promise<string | null> {
    try {
      await workspace.writeText(entry.path, before, Number.MAX_SAFE_INTEGER);
      return null;
    } catch (error) {
      if (error instanceof EngineError) return error.message;
      return errorMessage(error);
    }
  }

  private classify(entry: JournalEntry, actual: FileSnapshot): JournalState {
    if (actual.kind === "unreadable") return "unknown";
    if (actual.hash === entry.afterHash) return "applied";
    if (actual.hash === entry.beforeHash) return "not_applied";
    return "unknown";
  }

  private noteChange(rel: string, before: string | null, after: string | null): void {
    if (!this.originalByPath.has(rel)) this.originalByPath.set(rel, before);
    this.latestByPath.set(rel, after);
  }

  private async snapshot(workspace: Workspace, rel: string): Promise<FileSnapshot> {
    try {
      const { text } = await workspace.readText(rel, Number.MAX_SAFE_INTEGER);
      return { kind: "file", text, hash: sha256(text) };
    } catch (error) {
      if (error instanceof EngineError && error.code === "not_found") {
        return { kind: "absent", text: null, hash: null };
      }
      return { kind: "unreadable", text: null, hash: null, reason: errorMessage(error) };
    }
  }

  /** 备份改前内容：写入后 fsync 并回读校验，确保中断后仍可核验。 */
  private async writeBackup(rel: string, before: string): Promise<string> {
    const sequence = String(this.entries.length + 1).padStart(3, "0");
    const safeName = rel.replace(/[\\/]/g, "__");
    const readable = `${sequence}-${safeName}`;
    // 文件名上限 255 字节：普通路径保留可读名；过长的换成「序号 + 路径指纹 + 短文件名」，
    // 指纹保证不同路径不会撞名，短文件名只取 basename 并限制在 64 个字符内。
    const fileName =
      Buffer.byteLength(readable, "utf8") <= 240
        ? readable
        : `${sequence}-${sha256(rel).slice(0, 16)}-${backupLeafName(rel)}`;
    const target = path.join(this.backupDir, fileName);
    await fs.mkdir(this.backupDir, { recursive: true });
    const handle = await fs.open(target, "w");
    try {
      await handle.writeFile(before, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    const readBackBytes = await fs.readFile(target);
    const readBack = decodeUtf8Lossless(readBackBytes);
    const lossless =
      readBack !== null &&
      Buffer.from(readBack, "utf8").equals(readBackBytes) &&
      sha256(readBack) === sha256(before);
    if (!lossless) {
      throw new EngineError("journal_failed", `备份回读校验失败：${rel}`, { path: rel, backupPath: target });
    }
    return target;
  }

  /** 记录清单落盘（原子替换），便于进程中断后核对每条记录的状态。 */
  private async persistManifest(): Promise<void> {
    const manifestPath = path.join(this.backupDir, "journal.json");
    await fs.mkdir(this.backupDir, { recursive: true });
    const tmp = `${manifestPath}.tmp`;
    const payload = `${JSON.stringify({ version: 1, entries: this.entries }, null, 2)}\n`;
    const handle = await fs.open(tmp, "w");
    try {
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, manifestPath);
  }

  /** 定案与撤销后的清单更新属于尽力而为：失败不影响内存中的结论。 */
  private async persistManifestQuiet(): Promise<void> {
    try {
      await this.persistManifest();
    } catch {
      // 记录已在新进程中不可依赖时不阻塞主流程；内存状态仍然有效
    }
  }
}
