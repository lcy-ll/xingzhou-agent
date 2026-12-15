import type { BigIntStats } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { DEFAULT_LIMITS, EngineError, type FileJournal, SKIP_DIRECTORIES, Workspace, diffFromJournal, sha256 } from '@xingzhou/engine';
import type { createEngineTasks } from './engine-tasks';
import { manualSaves } from './manual-saves';
import type {
  DesktopBridge, FileContent, FileEntry, FileListing, FileSave, FileUndoRequest, ListFilesRequest,
  ReadFileRequest, SaveFileRequest, SavePreview, UndoPreview,
} from '../shared/desktop';

type ProjectFiles = Pick<DesktopBridge,
  'listFiles' | 'readFile' | 'previewSave' | 'saveFile' | 'latestFileSave' | 'previewFileUndo' | 'undoFileSave'
> & {
  resolveOpenableHtml(request: ReadFileRequest): Promise<string>;
};

const openableHtmlPattern = /\.(?:html?|svg)$/i;

type FileVersion = { directoryKey: string; stagedVersion: string; fingerprint: string };

type Snapshot =
  | ({ kind: 'file'; text: string; hash: string } & FileVersion)
  | { kind: 'absent' }
  | { kind: 'unreadable'; reason: string };

// rename 会改变 ctime，先用暂存文件的身份和 mtime 核验写入归属。
const stagedVersionOf = (info: BigIntStats) => `${info.dev}:${info.ino}:${info.birthtimeNs}:${info.mtimeNs}:${info.nlink}`;

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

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

/** 项目文件写入在调度占用内完成，改前备份与索引先于项目文件落盘。 */
export function createProjectFiles({
  projectWorkspace, withProjectWrite,
}: Pick<ReturnType<typeof createEngineTasks>, 'projectWorkspace' | 'withProjectWrite'>, userData: string): ProjectFiles {
  const saves = manualSaves(userData);
  const unavailable = (reason: string): UndoPreview => ({ kind: 'unavailable', reason });
  const undoConflict = (path: string, reason: string): UndoPreview =>
    ({ kind: 'conflict', files: [], conflicts: [{ path, reason }] });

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

  async function assertUnlinkedFile(workspace: Workspace, rel: string) {
    const { abs, target } = await workspace.resolveWritable(rel);
    const real = await realpath(abs);
    if (abs !== target || abs !== real) throw new Error(`文件路径经过符号链接：${rel}`);
    return abs;
  }

  async function fileVersion(abs: string): Promise<FileVersion> {
    const directory = await lstat(dirname(abs), { bigint: true });
    const info = await lstat(abs, { bigint: true });
    if (!directory.isDirectory() || !info.isFile() || await realpath(abs) !== abs) {
      throw new Error('文件路径或链接已变化。');
    }
    const directoryKey = `${directory.dev}:${directory.ino}`;
    const stagedVersion = stagedVersionOf(info);
    return { directoryKey, stagedVersion, fingerprint: sha256(`${directoryKey}:${stagedVersion}:${info.ctimeNs}`) };
  }

  async function snapshot(workspace: Workspace, rel: string): Promise<Snapshot> {
    try {
      const abs = await assertUnlinkedFile(workspace, rel);
      const version = await fileVersion(abs);
      const { text } = await workspace.readText(rel, DEFAULT_LIMITS.maxFileBytes);
      if ((await fileVersion(abs)).fingerprint !== version.fingerprint) throw new Error('读取期间文件身份已变化。');
      return { kind: 'file', text, hash: sha256(text), ...version };
    } catch (error) {
      if (errnoCode(error) === 'ENOENT' || (error instanceof EngineError && error.code === 'not_found')) return { kind: 'absent' };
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

  /** 暂存内容写完后，在替换目标前再次检查目录、路径和文件内容。 */
  async function assertCurrent(journal: FileJournal, workspace: Workspace, path: string, hash: string | null) {
    await journal.assertWorkspace(workspace);
    const current = await snapshot(workspace, path);
    if (current.kind !== 'file' || current.hash !== hash) throw new Error('磁盘文件已变化，已取消写入。');
    await journal.assertWorkspace(workspace);
    return current;
  }

  function matchesWrite(current: FileVersion, previous: FileVersion, staged: string | undefined) {
    return current.directoryKey === previous.directoryKey && current.stagedVersion === staged;
  }

  function assertSaveDirectory(directoryKey: string, projectDirectoryKey: string) {
    if (directoryKey !== projectDirectoryKey) throw new Error('项目目录已更换，请重新选择项目目录。');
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

    async resolveOpenableHtml({ projectDir, path: requested }: ReadFileRequest): Promise<string> {
      const workspace = await projectWorkspace(projectDir);
      const { rel, denied } = await resolveFile(workspace, requested);
      if (denied) throw new Error(denied);
      if (!openableHtmlPattern.test(rel)) {
        throw new Error(`只允许在本地打开 .html、.htm 或 .svg 文件：${rel}`);
      }
      const { abs } = await workspace.resolve(rel);
      let real: string;
      try {
        real = await realpath(abs);
      } catch (error) {
        if (errnoCode(error) === 'ENOENT') throw new Error(`文件不存在：${rel}`);
        throw readFailure('文件', rel, error);
      }
      workspace.assertContained(real, rel);
      const viaLink = protectedReason(relative(workspace.root, real).split('\\').join('/'));
      if (viaLink) throw new Error(`${viaLink}（经符号链接到达）`);
      if (!openableHtmlPattern.test(real)) {
        throw new Error(`符号链接目标不是 .html、.htm 或 .svg 文件：${rel}`);
      }
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(real);
      } catch (error) {
        throw readFailure('文件', rel, error);
      }
      if (!info.isFile()) throw new Error(`目标不是普通文件：${rel}`);
      return real;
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
        const { record, journal, entry, evicted } = await saves.prepare(
          workspace, directoryKey, rel, current.text, request.text, current.fingerprint,
        );
        try {
          // 写入失败时保留 pending。即便文件恰好有相同内容，也不能归因为本次保存。
          let staged: string | undefined;
          await workspace.writeText(rel, request.text, DEFAULT_LIMITS.maxFileBytes, async info => {
            staged = stagedVersionOf(info);
            if ((await assertCurrent(journal, workspace, rel, current.hash)).fingerprint !== current.fingerprint) {
              throw new Error('磁盘文件身份已变化，已取消写入。');
            }
          });
          const saved = await assertCurrent(journal, workspace, rel, entry.afterHash);
          if (!matchesWrite(saved, current, staged)) throw new Error('无法核验这次保存写入的文件。');
          saves.confirm(record, saved.fingerprint);
          if ((await journal.settle(workspace, entry)).state !== 'applied') {
            throw new Error('无法确认这次保存已经落盘。');
          }
          return { saveId: record.id, path: rel, hash: sha256(request.text), bytes };
        } catch (error) {
          throw new Error(`保存失败：${message(error)}`);
        } finally {
          saves.release(record.id);
          if (evicted) await saves.removeBackup(evicted);
        }
      });
    },

    async latestFileSave({ projectDir }) {
      const workspace = await projectWorkspace(projectDir);
      const latest = saves.latest(workspace.root);
      return latest ? { saveId: latest.id, path: latest.path } : null;
    },

    async previewFileUndo({ projectDir, saveId }: FileUndoRequest): Promise<UndoPreview> {
      const workspace = await projectWorkspace(projectDir);
      const save = saves.get(workspace.root, saveId);
      if (!save) return unavailable('这次保存的记录已经失效或已超过保留上限。');
      assertSaveDirectory(await directoryKeyOf(workspace.root), save.projectDirectoryKey);
      try {
        const { journal, entry } = await saves.open(save);
        if (entry.state === 'pending' || entry.state === 'unknown') {
          return undoConflict(save.path, '上次写入尚未定案，已保留当前文件和备份。');
        }
        if (entry.state !== 'applied') return unavailable('这次保存的撤销记录已不可用。');
        const blocked = protectedReason(save.path);
        if (blocked) return undoConflict(save.path, blocked);
        const current = await snapshot(workspace, save.path);
        if (current.kind === 'unreadable') return undoConflict(save.path, current.reason);
        if (current.kind === 'absent') return undoConflict(save.path, '文件已被删除，已保留现状。');
        if (current.fingerprint !== save.afterFingerprint) return undoConflict(save.path, '文件或所属目录已变化，已保留现状。');
        const result = await journal.previewUndo(workspace);
        const files = result.files.filter(file => file.diff).map(({ path, diff }) => ({ path, diff }));
        return result.status === 'ready' ? { kind: 'ready', files } : { kind: 'conflict', files, conflicts: result.conflicts };
      } catch (error) {
        return unavailable(`无法核验这次保存的记录：${message(error)}`);
      }
    },

    async undoFileSave({ projectDir, saveId }: FileUndoRequest) {
      return withProjectWrite(projectDir, async (workspace, directoryKey) => {
        const refused = { saveId, undone: false, restored: [] };
        const save = saves.get(workspace.root, saveId);
        if (!save) return refused;
        assertSaveDirectory(directoryKey, save.projectDirectoryKey);
        saves.hold(save.id);
        try {
          const { journal, entry } = await saves.open(save);
          if (entry.state !== 'applied' || protectedReason(save.path)) return refused;
          const current = await assertCurrent(journal, workspace, entry.path, entry.afterHash);
          if (current.fingerprint !== save.afterFingerprint) return refused;
          let staged: string | undefined;
          const report = await journal.undoDetailed(workspace, async (_, info) => {
            staged = stagedVersionOf(info);
            if ((await assertCurrent(journal, workspace, entry.path, entry.afterHash)).fingerprint !== save.afterFingerprint) {
              throw new Error('磁盘文件身份已变化，已取消撤销。');
            }
          });
          if (report.conflicts.length > 0 || !report.restored.includes(save.path)) return refused;
          const restored = await assertCurrent(journal, workspace, entry.path, entry.beforeHash).catch(() => undefined);
          const fingerprint = restored && matchesWrite(restored, current, staged) ? restored.fingerprint : undefined;
          // 清单已标记为 undone，索引回收失败时仍不可重复撤销。
          await saves.retire(save, fingerprint).catch(() => console.warn('已撤销保存，索引回收未完成。', save.id));
          return { saveId, undone: true, restored: report.restored };
        } catch {
          return refused;
        } finally {
          saves.release(save.id);
        }
      });
    },
  };
}
