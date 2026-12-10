import { randomUUID } from 'node:crypto';
import { readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DEFAULT_LIMITS, EngineError, FileJournal, SKIP_DIRECTORIES, Workspace, diffFromJournal, sha256 } from '@xingzhou/engine';
import type { createEngineTasks } from './engine-tasks';
import type {
  DesktopBridge, FileContent, FileEntry, FileListing, FileSave, FileUndoRequest, ListFilesRequest,
  ReadFileRequest, SaveFileRequest, SavePreview, UndoPreview,
} from '../shared/desktop';

type ProjectFiles = Pick<DesktopBridge,
  'listFiles' | 'readFile' | 'previewSave' | 'saveFile' | 'previewFileUndo' | 'undoFileSave'
>;

type Save = {
  saveId: string; projectDir: string; rel: string; before: string; after: string; journal: FileJournal;
  /** 保存时项目目录的 dev:ino：撤销只作用于保存时的那个目录。 */
  directoryKey: string;
};

type Snapshot =
  | { kind: 'file'; text: string; hash: string }
  | { kind: 'absent' }
  | { kind: 'unreadable'; reason: string };

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** 手动保存记录的上限：超出后按先后顺序淘汰最旧的，并回收它的备份目录。 */
const MAX_SAVES = 20;

/** 一次手动保存的改前内容备份目录（每条记录一个，撤销或淘汰后删除）。 */
const manualBackupDir = (saveId: string) => join(tmpdir(), 'xingzhou', 'manual', saveId);

/** Node 文件系统错误码；非 errno 错误返回空串。 */
const errnoCode = (error: unknown): string => {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : '';
};

/**
 * 读取失败要报错而不是假装“空”：界面据此显示错误。
 * EACCES/EPERM 这类权限问题给出明确原因，其余错误带上 errno 码与原始信息。
 */
function readFailure(what: string, rel: string, error: unknown): Error {
  const code = errnoCode(error);
  const reason = code === 'EACCES' || code === 'EPERM' ? '权限不足' : code ? `读取失败 ${code}` : '读取失败';
  return new Error(`无法读取${what}：${rel}（${reason}）。${message(error)}`);
}

/** 列举目录：只有“目录在列举期间消失”（ENOENT）算可接受，按空目录返回；其余读取失败一律抛错。 */
async function readDirectory(abs: string, rel: string) {
  try {
    return await readdir(abs, { withFileTypes: true });
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return [];
    throw readFailure('目录内容', rel, error);
  }
}

/** 目录身份：所在设备与 inode。 */
async function directoryKeyOf(root: string): Promise<string> {
  const info = await stat(root, { bigint: true });
  return `${info.dev}:${info.ino}`;
}

/** 规范化相对路径中任一段落在 SKIP_DIRECTORIES（如 .git、node_modules）即受保护。 */
function protectedReason(rel: string): string | null {
  for (const segment of rel.split('/')) {
    if (SKIP_DIRECTORIES.has(segment)) return `该路径位于受保护目录内，不能浏览或编辑：${rel}`;
  }
  return null;
}

/**
 * 项目内文件浏览、编辑保存与撤销。
 *
 * 只接受已绑定的真实项目目录；每次操作都经调度器复核目录身份
 * （规范化路径 + dev:ino 与绑定记录一致），已解绑、目录失效或原路径被替换时拒绝。
 * 所有路径都经 Workspace 解析与越界校验。实际写入从复核目录身份起持有项目占用，直至结算。
 * 每次保存都新建一份 FileJournal：先备份改前内容并落清单，再写项目文件，
 * 写完按磁盘实际内容定案。撤销同样先比对改后指纹，被手动改过就报冲突、不覆盖。
 * 备份放在系统临时目录，不污染项目；因此撤销只在本次会话内有效。
 */
export function createProjectFiles({
  projectWorkspace, withProjectWrite,
}: Pick<ReturnType<typeof createEngineTasks>, 'projectWorkspace' | 'withProjectWrite'>): ProjectFiles {
  const saves = new Map<string, Save>();

  /** 丢弃一条保存记录并回收它的备份目录；清理失败不影响内存状态。 */
  async function dropSave(save: Save): Promise<void> {
    saves.delete(save.saveId);
    await rm(manualBackupDir(save.saveId), { recursive: true, force: true }).catch(() => {});
  }

  /**
   * 解析文件路径并做完整的路径策略校验：越界、软链接指向项目外、
   * 任一路径段属于 SKIP_DIRECTORIES（按规范化相对路径和真实路径各查一次）。
   * 越界与外部软链接直接抛错；受保护目录不抛错，由调用方决定是报错还是作为冲突返回。
   */
  async function resolveFile(workspace: Workspace, requested: string) {
    const { abs, rel } = await workspace.resolve(requested);
    const denied = protectedReason(rel);
    if (denied) return { rel, denied };
    await workspace.assertRealContained(abs, rel);
    const real = await realpath(abs).catch(() => realpath(dirname(abs)).catch(() => null));
    if (real) {
      const viaLink = protectedReason(relative(workspace.root, real).split('\\').join('/'));
      if (viaLink) return { rel, denied: `${viaLink}（经符号链接到达）` };
    }
    return { rel, denied: null };
  }

  /** 保存与撤销前的写保护原因；不受保护时返回 null。 */
  function writeDenied(workspace: Workspace, rel: string): string | null {
    try {
      workspace.assertWritable(rel);
      return null;
    } catch (error) {
      return message(error);
    }
  }

  async function snapshot(workspace: Workspace, rel: string): Promise<Snapshot> {
    try {
      const { text } = await workspace.readText(rel, Number.MAX_SAFE_INTEGER);
      return { kind: 'file', text, hash: sha256(text) };
    } catch (error) {
      if (error instanceof EngineError && error.code === 'not_found') return { kind: 'absent' };
      return { kind: 'unreadable', reason: message(error) };
    }
  }

  /** 保存前的共同校验：文件必须还在、且磁盘内容仍是你打开时的那一版。 */
  async function inspect(workspace: Workspace, request: SaveFileRequest) {
    if (typeof request.text !== 'string') throw new Error('保存内容必须是文本。');
    const { rel, denied } = await resolveFile(workspace, request.path);
    // 写保护无条件检查；受保护路径不读盘，直接以占位结果返回，由调用方报冲突或失败。
    const writeBlocked = writeDenied(workspace, rel);
    const protectedPath = denied ?? writeBlocked;
    const current: Snapshot = protectedPath ? { kind: 'absent' } : await snapshot(workspace, rel);
    const conflict = current.kind === 'absent'
      ? '文件已在磁盘上被删除，请重新载入或放弃这次编辑。'
      : current.kind === 'unreadable'
        ? `无法读取磁盘上的当前内容：${current.reason}`
        : current.hash !== request.baseHash
          ? '文件在打开之后被其他程序改过，请重新载入后再保存。'
          : null;
    const bytes = Buffer.byteLength(request.text, 'utf8');
    if (!conflict && bytes > DEFAULT_LIMITS.maxFileBytes) {
      throw new Error(`内容超过可写上限 ${DEFAULT_LIMITS.maxFileBytes} 字节。`);
    }
    return { rel, current, conflict, bytes, protectedPath };
  }

  return {
    async listFiles(request: ListFilesRequest): Promise<FileListing> {
      const workspace = await projectWorkspace(request.projectDir);
      const target = typeof request.dir === 'string' && request.dir.trim() ? request.dir : '.';
      const { abs, rel } = await workspace.resolve(target, { allowRoot: true });
      const denied = protectedReason(rel);
      if (denied) throw new EngineError('write_denied', denied, { path: rel });
      await workspace.assertRealContained(abs, rel);
      // stat 失败只有 ENOENT 才是“目录不存在”；权限等其它失败同样要报清楚。
      const info = await stat(abs).catch(error => {
        if (errnoCode(error) === 'ENOENT') return null;
        throw readFailure('目录', rel, error);
      });
      if (!info) throw new Error(`目录不存在：${rel}`);
      if (!info.isDirectory()) throw new Error(`不是目录：${rel}`);
      const found = await readDirectory(abs, rel);
      const entries: FileEntry[] = [];
      for (const entry of found) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue;
        const childAbs = join(abs, entry.name);
        const childRel = rel === '.' ? entry.name : `${rel}/${entry.name}`;
        if (entry.isDirectory()) {
          entries.push({ name: entry.name, path: childRel, kind: 'directory', bytes: 0 });
          continue;
        }
        if (entry.isSymbolicLink()) {
          // 目录软链可能指向项目外，直接不列出；文件软链在读取时还会再做越界校验。
          const linked = await stat(childAbs).catch(() => null);
          if (!linked || !linked.isFile()) continue;
          entries.push({ name: entry.name, path: childRel, kind: 'file', bytes: linked.size });
          continue;
        }
        if (entry.isFile()) {
          const size = await stat(childAbs).then(item => item.size).catch(() => 0);
          entries.push({ name: entry.name, path: childRel, kind: 'file', bytes: size });
        }
      }
      entries.sort((a, b) => a.kind === b.kind
        ? a.name.localeCompare(b.name)
        : a.kind === 'directory' ? -1 : 1);
      const truncated = entries.length > DEFAULT_LIMITS.maxListEntries;
      return { dir: rel, entries: truncated ? entries.slice(0, DEFAULT_LIMITS.maxListEntries) : entries, truncated };
    },

    async readFile(request: ReadFileRequest): Promise<FileContent> {
      const workspace = await projectWorkspace(request.projectDir);
      const { rel, denied } = await resolveFile(workspace, request.path);
      if (denied) throw new EngineError('write_denied', denied, { path: rel });
      const { text, bytes } = await workspace.readText(rel, DEFAULT_LIMITS.maxFileBytes);
      return { path: rel, text, bytes, hash: sha256(text) };
    },

    async previewSave(request: SaveFileRequest): Promise<SavePreview> {
      const { rel, current, conflict, bytes, protectedPath } = await inspect(await projectWorkspace(request.projectDir), request);
      if (protectedPath) return { kind: 'conflict', path: rel, reason: protectedPath };
      if (conflict) return { kind: 'conflict', path: rel, reason: conflict };
      if (current.kind !== 'file') throw new Error('文件状态已变化，请重新载入。');
      if (current.text === request.text) return { kind: 'unchanged', path: rel };
      const files = diffFromJournal([{ path: rel, before: current.text, after: request.text }]);
      if (files.length === 0) return { kind: 'unchanged', path: rel };
      return { kind: 'ready', path: rel, files, bytes };
    },

    async saveFile(request: SaveFileRequest): Promise<FileSave> {
      return withProjectWrite(request.projectDir, async (workspace, directoryKey) => {
        const { rel, current, conflict, bytes, protectedPath } = await inspect(workspace, request);
        if (protectedPath) throw new Error(protectedPath);
        if (conflict) throw new Error(conflict);
        if (current.kind !== 'file') throw new Error('文件状态已变化，请重新载入。');
        const saveId = randomUUID();
        const journal = new FileJournal(manualBackupDir(saveId));
        const entry = await journal.prepare({ rel, before: current.text, after: request.text });
        let failure: unknown;
        try {
          await workspace.writeText(rel, request.text, DEFAULT_LIMITS.maxFileBytes);
        } catch (error) {
          failure = error;
        }
        const settled = await journal.settle(workspace, entry, failure);
        if (settled.state !== 'applied') {
          // 没落盘的保存不留记录也不留备份目录。
          await rm(manualBackupDir(saveId), { recursive: true, force: true }).catch(() => {});
          throw new Error(failure !== undefined
            ? `保存失败：${message(failure)}`
            : '保存没有落到文件上，已放弃这次修改。');
        }
        const save: Save = {
          saveId, projectDir: request.projectDir, rel, before: current.text, after: request.text, journal,
          directoryKey,
        };
        saves.set(saveId, save);
        // 只保留最近 MAX_SAVES 条：更早的记录与备份一起回收。
        while (saves.size > MAX_SAVES) {
          const oldest = saves.values().next().value;
          if (!oldest) break;
          await dropSave(oldest);
        }
        return { saveId, path: rel, hash: sha256(request.text), bytes };
      });
    },

    async previewFileUndo(request: FileUndoRequest): Promise<UndoPreview> {
      const save = saves.get(request.saveId);
      if (!save || save.projectDir !== request.projectDir) {
        return { kind: 'unavailable', reason: '这次保存的记录已经失效（已撤销、已超过保留上限，或桌面端重启过）。' };
      }
      const workspace = await projectWorkspace(request.projectDir);
      if (await directoryKeyOf(workspace.root) !== save.directoryKey) throw new Error('项目目录已更换，请重新选择项目目录。');
      const blocked = protectedReason(save.rel) ?? writeDenied(workspace, save.rel);
      if (blocked) {
        const files = diffFromJournal([{ path: save.rel, before: save.after, after: save.before }]);
        return { kind: 'conflict', files, conflicts: [{ path: save.rel, reason: blocked }] };
      }
      const files = diffFromJournal([{ path: save.rel, before: save.after, after: save.before }]);
      const current = await snapshot(workspace, save.rel);
      if (current.kind === 'unreadable') {
        return { kind: 'conflict', files, conflicts: [{ path: save.rel, reason: `无法读取当前文件：${current.reason}` }] };
      }
      if (current.kind === 'absent') {
        return { kind: 'conflict', files, conflicts: [{ path: save.rel, reason: '文件在保存之后被删除，撤销会重建它，已保留现状。' }] };
      }
      if (current.hash !== sha256(save.after)) {
        return { kind: 'conflict', files, conflicts: [{ path: save.rel, reason: '文件在保存之后被手动改过，撤销会覆盖你的改动。' }] };
      }
      return { kind: 'ready', files };
    },

    async undoFileSave(request: FileUndoRequest) {
      return withProjectWrite(request.projectDir, async (workspace, directoryKey) => {
        const save = saves.get(request.saveId);
        if (!save || save.projectDir !== request.projectDir) throw new Error('这次保存的记录已经失效，无法撤销。');
        if (directoryKey !== save.directoryKey) throw new Error('项目目录已更换，请重新选择项目目录。');
        const blocked = protectedReason(save.rel) ?? writeDenied(workspace, save.rel);
        if (blocked) throw new Error(blocked);
        const report = await save.journal.undoDetailed(workspace);
        if (report.conflicts.length > 0 || !report.restored.includes(save.rel)) {
          return { saveId: save.saveId, undone: false, restored: report.restored };
        }
        await dropSave(save);
        return { saveId: save.saveId, undone: true, restored: report.restored };
      });
    },
  };
}
