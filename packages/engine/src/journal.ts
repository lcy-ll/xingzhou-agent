import { createHash, createHmac, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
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
import { WRITE_DENY_SEGMENTS, type Workspace } from "./workspace.js";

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

/** 持久清单绑定到调用方校验过的目录与任务、项目身份。 */
export interface JournalStorage {
  directoryKey: string;
  projectDirectoryKey: string;
  owner: string;
  integrityKey: Buffer;
}

function journalChecksum(key: Buffer, owner: string, entries: JournalEntry[]): string {
  return createHmac("sha256", key).update(JSON.stringify({ owner, entries })).digest("hex");
}

function manifestSeal(storage: JournalStorage, checksum: string, info: BigIntStats): string {
  return createHmac("sha256", storage.integrityKey)
    .update(JSON.stringify([checksum, storage.directoryKey, String(info.dev), String(info.ino), String(info.birthtimeNs)]))
    .digest("hex");
}

const states = new Set<JournalState>([
  "pending", "applied", "not_applied", "unknown", "undone", "conflict", "blocked",
]);
const backupName = /^before-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.txt$/;
const fingerprint = /^[0-9a-f]{64}$/;

function validContent(hash: string | null, bytes: number | null): boolean {
  return hash === null ? bytes === null
    : typeof hash === "string" && fingerprint.test(hash)
      && typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0;
}

function validEntry(entry: JournalEntry): boolean {
  return !!entry && typeof entry.path === "string" && entry.path === entry.path.trim()
    && !/[\\\0]/.test(entry.path) && !/^[A-Za-z]:/.test(entry.path)
    && entry.path.split("/").every(part => part && part !== "." && part !== ".." && !WRITE_DENY_SEGMENTS.has(part))
    && states.has(entry.state) && typeof entry.at === "string"
    && validContent(entry.beforeHash, entry.beforeBytes) && validContent(entry.afterHash, entry.afterBytes)
    && (entry.beforeHash === null
      ? entry.beforeExists === false && entry.backupPath === null && entry.afterHash !== null && entry.change === "added"
      : entry.beforeExists === true && typeof entry.backupPath === "string" && entry.backupPath.length === 47 && backupName.test(entry.backupPath)
        && entry.change === (entry.afterHash === null ? "deleted" : "modified"));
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

  constructor(readonly backupDir: string, private readonly storage?: JournalStorage) {}

  static async create(backupDir: string, storage: JournalStorage): Promise<FileJournal> {
    const journal = new FileJournal(backupDir, storage);
    await journal.persistManifest();
    await journal.syncDirectory(path.dirname(backupDir));
    await journal.syncDirectory(path.dirname(path.dirname(backupDir)));
    return journal;
  }

  /** 打开持久清单，只读取并校验。备份在预览和恢复时分别回读校验。 */
  static async open(backupDir: string, storage: JournalStorage, options: { forRemoval?: boolean } = {}): Promise<FileJournal> {
    const journal = new FileJournal(backupDir, storage);
    const info = await fs.lstat(path.join(backupDir, "journal.json"), { bigint: true });
    const bytes = await journal.readStoredFile("journal.json");
    const text = decodeUtf8Lossless(bytes);
    if (text === null) throw new EngineError("journal_failed", "改动清单不是有效的 UTF-8 文本。");
    const manifest = JSON.parse(text);
    const { version, owner, entries, checksum } = manifest ?? {};
    if (version !== 2 || owner !== storage.owner || !Array.isArray(entries)
        || checksum !== journalChecksum(storage.integrityKey, owner, entries)
        || !entries.every(validEntry)) {
      throw new EngineError("journal_failed", "改动清单的格式、身份或校验值不符。");
    }
    const seal = manifestSeal(storage, checksum, info);
    if (manifest.fileSeal !== undefined && manifest.fileSeal !== seal) {
      throw new EngineError("journal_failed", "改动清单的文件身份不符。");
    }
    if (options.forRemoval && (manifest.fileSeal !== seal ||
        text !== JSON.stringify({ version, owner, entries, checksum, fileSeal: seal }, null, 2) + "\n")) {
      throw new EngineError("journal_failed", "改动清单已变化或缺少文件身份，保留备份。");
    }
    const names = entries.flatMap(entry => entry.backupPath === null ? [] : [entry.backupPath]);
    if (new Set(names).size !== names.length) throw new EngineError("journal_failed", "改动清单包含重复的备份文件。");
    for (const entry of entries) {
      const { path: rel, change, at, beforeHash, afterHash, beforeBytes, afterBytes, beforeExists, backupPath, state } = entry;
      journal.entries.push({
        path: rel, change, at, beforeHash, afterHash, beforeBytes, afterBytes, beforeExists, state,
        backupIdentity: entry.backupIdentity,
        backupPath: backupPath === null ? null : path.join(backupDir, backupPath),
      });
    }
    return journal;
  }

  async assertWorkspace(workspace: Workspace): Promise<void> {
    if (!this.storage) return;
    const info = await fs.lstat(workspace.root, { bigint: true });
    if (!info.isDirectory() || `${info.dev}:${info.ino}` !== this.storage.projectDirectoryKey
        || await fs.realpath(workspace.root) !== workspace.root) {
      throw new EngineError("journal_failed", "项目目录已更换，无法使用任务改动记录。");
    }
  }

  private async checkStorage(): Promise<void> {
    if (!this.storage) return;
    const info = await fs.lstat(this.backupDir, { bigint: true });
    if (!info.isDirectory() || `${info.dev}:${info.ino}` !== this.storage.directoryKey
        || await fs.realpath(this.backupDir) !== this.backupDir) {
      throw new EngineError("journal_failed", "任务备份目录已更换或经过符号链接。");
    }
  }

  private async readStoredFile(name: string, expectedBytes?: number, expectedIdentity?: string): Promise<Buffer> {
    await this.checkStorage();
    const file = path.join(this.backupDir, name);
    const original = await fs.lstat(file, { bigint: true });
    if (!original.isFile()) throw new EngineError("journal_failed", "备份或清单不是普通文件。");
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile() || info.nlink !== 1n || info.ino !== original.ino || info.dev !== original.dev
          || (expectedBytes !== undefined && info.size !== BigInt(expectedBytes))
          || (expectedIdentity !== undefined && `${info.dev}:${info.ino}:${info.birthtimeNs}` !== expectedIdentity)) {
        throw new EngineError("journal_failed", "备份或清单的文件身份、类型、链接数或大小不符。");
      }
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }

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
    if (this.storage) await this.checkStorage();
    const backup = input.before === null ? null : await this.writeBackup(input.rel, input.before);

    const entry: JournalEntry = {
      path: input.rel,
      change: changeOf(input),
      at,
      beforeHash: input.before === null ? null : sha256(input.before),
      afterHash: input.after === null ? null : sha256(input.after),
      beforeBytes: input.before === null ? null : Buffer.byteLength(input.before, "utf8"),
      afterBytes: input.after === null ? null : Buffer.byteLength(input.after, "utf8"),
      backupPath: backup?.target ?? null,
      backupIdentity: backup?.identity,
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
    if (this.storage) await this.persistManifest();
    else await this.persistManifestQuiet();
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
    if (this.storage) await this.persistManifest();
    else await this.persistManifestQuiet();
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
  async undoDetailed(workspace: Workspace, beforeReplace?: (entry: JournalEntry, staged: BigIntStats) => Promise<void>): Promise<UndoReport> {
    const pass = await this.undoPass(workspace, false, beforeReplace);
    this.lastReport = pass.report;
    if (this.storage) await this.persistManifest();
    else await this.persistManifestQuiet();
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
  private async undoPass(workspace: Workspace, dryRun: boolean, beforeReplace?: (entry: JournalEntry, staged: BigIntStats) => Promise<void>): Promise<UndoPass> {
    await this.assertWorkspace(workspace);
    const restored: string[] = [];
    const conflicts: UndoConflict[] = [];
    const conflictByPath = new Map<string, UndoConflict>();
    const blockedPaths = new Set<string>();
    const traces = new Map<string, UndoPathTrace>();
    let checked = 0;
    let skipped = 0;

    /** 记录一条冲突；任何冲突都阻断同文件更早的记录，统一在这里维护，避免各调用点漏加。 */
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
      blockedPaths.add(entry.path);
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
      // 持久记录缺少写后定案时，内容相同也不能证明由本任务写入。
      if (this.storage && state === "pending") state = "unknown";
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

      if (this.storage && (state === "conflict" || state === "blocked")) {
        // 上次回退可能在处理其他路径后退出，同文件更早的记录尚未来得及标记。
        blockedPaths.add(entry.path);
      }
      if (state !== "applied") {
        skipped += 1;
        continue;
      }

      const trace = await traceFor(entry.path, observe);
      if (blockedPaths.has(entry.path)) {
        const reason = "同文件更晚的记录发生冲突，不再跨过冲突回滚";
        if (conflictByPath.has(entry.path)) block(entry, reason);
        else recordConflict(entry, reason, trace.current.hash);
        skipped += 1;
        continue;
      }

      // 预览没有真的写回，同文件更早的记录要接着看模拟出来的内容
      const current = dryRun ? trace.current : await observe();
      if (current.kind === "unreadable") {
        recordConflict(entry, `无法读取当前文件，未撤销：${current.reason ?? "读取失败"}`, null);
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
        continue;
      }

      let restoredText: string | null = null;
      if (entry.beforeHash !== null) {
        const backup = await this.loadBackup(entry);
        if (!backup.ok) {
          recordConflict(entry, `恢复失败，保留当前内容：${backup.reason}`, current.hash);
          continue;
        }
        restoredText = backup.before;
      }

      if (!dryRun) {
        if (this.storage && !(await this.markUndoPending(workspace, entry))) {
          recordConflict(entry, "撤销写入前文件内容已变化，保留当前内容", null);
          continue;
        }
        try {
          // 新增文件的改前状态是不存在。
          if (restoredText === null) await workspace.removeFile(entry.path);
          else await workspace.writeText(entry.path, restoredText, Number.MAX_SAFE_INTEGER, beforeReplace && (staged => beforeReplace(entry, staged)));
        } catch (error) {
          recordConflict(entry, `恢复失败，保留当前内容：${errorMessage(error)}`, current.hash);
          continue;
        }
        entry.state = "undone";
        entry.undoneAt = new Date().toISOString();
        if (this.storage) await this.persistManifest();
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

  private async markUndoPending(workspace: Workspace, entry: JournalEntry): Promise<boolean> {
    // 若在恢复写入前后退出，下次按 unknown 阻断同文件更早的改动。
    entry.state = "unknown";
    await this.persistManifest();
    await this.assertWorkspace(workspace);
    const current = await this.snapshot(workspace, entry.path);
    return current.kind !== "unreadable" && current.hash === entry.afterHash;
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
      const backupBytes = this.storage
        ? await this.readStoredFile(path.basename(entry.backupPath), entry.beforeBytes ?? undefined, entry.backupIdentity)
        : await fs.readFile(entry.backupPath);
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
      if (this.storage) await workspace.resolveWritable(rel);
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
  private async writeBackup(rel: string, before: string) {
    const sequence = String(this.entries.length + 1).padStart(3, "0");
    const safeName = rel.replace(/[\\/]/g, "__");
    const readable = `${sequence}-${safeName}`;
    // 文件名上限 255 字节：普通路径保留可读名；过长的换成「序号 + 路径指纹 + 短文件名」，
    // 指纹保证不同路径不会撞名，短文件名只取 basename 并限制在 64 个字符内。
    const fileName = this.storage ? `before-${randomUUID()}.txt` :
      Buffer.byteLength(readable, "utf8") <= 240
        ? readable
        : `${sequence}-${sha256(rel).slice(0, 16)}-${backupLeafName(rel)}`;
    const target = path.join(this.backupDir, fileName);
    if (!this.storage) await fs.mkdir(this.backupDir, { recursive: true });
    const handle = await fs.open(target, this.storage ? "wx" : "w", this.storage ? 0o600 : undefined);
    let identity: string | undefined;
    try {
      await handle.writeFile(before, "utf8");
      await handle.sync();
      if (this.storage) {
        const info = await handle.stat({ bigint: true });
        identity = `${info.dev}:${info.ino}:${info.birthtimeNs}`;
      }
    } finally {
      await handle.close();
    }
    const readBackBytes = this.storage ? await this.readStoredFile(fileName) : await fs.readFile(target);
    const readBack = decodeUtf8Lossless(readBackBytes);
    const lossless =
      readBack !== null &&
      Buffer.from(readBack, "utf8").equals(readBackBytes) &&
      sha256(readBack) === sha256(before);
    if (!lossless) {
      throw new EngineError("journal_failed", `备份回读校验失败：${rel}`, { path: rel, backupPath: target });
    }
    return { target, identity };
  }

  /** 记录清单落盘（原子替换），便于进程中断后核对每条记录的状态。 */
  private async persistManifest(): Promise<void> {
    const manifestPath = path.join(this.backupDir, "journal.json");
    let manifest: { checksum?: string; fileSeal?: string } & Record<string, unknown> = { version: 1, entries: this.entries };
    if (this.storage) {
      await this.checkStorage();
      // 持久清单仅保存恢复所需的元数据。错误上下文与工具输出不落在清单里。
      const entries = this.entries.map(({ path: rel, change, at, beforeHash, afterHash, beforeBytes,
        afterBytes, beforeExists, backupPath, backupIdentity, state }) => ({
        path: rel, change, at, beforeHash, afterHash, beforeBytes, afterBytes, beforeExists,
        backupPath: backupPath === null ? null : path.basename(backupPath), backupIdentity, state,
      }));
      if (!entries.every(validEntry)) {
        throw new EngineError("journal_failed", "改动记录包含无法安全恢复的路径或元数据。");
      }
      const owner = this.storage.owner;
      manifest = { version: 2, owner, entries, checksum: journalChecksum(this.storage.integrityKey, owner, entries) };
    } else {
      await fs.mkdir(this.backupDir, { recursive: true });
    }
    const tmp = path.join(this.backupDir, `journal-${randomUUID()}.tmp`);
    const handle = await fs.open(tmp, "wx", 0o600);
    try {
      if (this.storage && manifest.checksum) {
        manifest.fileSeal = manifestSeal(this.storage, manifest.checksum, await handle.stat({ bigint: true }));
      }
      await handle.writeFile(JSON.stringify(manifest, null, 2) + "\n", "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await this.checkStorage();
    await fs.rename(tmp, manifestPath);
    // 同时落稳改前备份名和清单替换，之后才允许修改项目文件。
    if (this.storage) await this.syncDirectory(this.backupDir);
  }

  private async syncDirectory(dir: string): Promise<void> {
    if (process.platform === "win32") return;
    const directory = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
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
