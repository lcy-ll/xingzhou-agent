import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { FileJournal, sha256 } from '@xingzhou/engine';
import type { TaskSnapshot } from './task-store';

const taskIdPattern = /^task_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function directoryKey(dir: string) {
  const info = lstatSync(dir, { bigint: true });
  if (!info.isDirectory() || realpathSync(dir) !== dir) throw new Error('任务备份目录无效或经过符号链接。');
  return `${info.dev}:${info.ino}`;
}

function sameFile(current: BigIntStats, expected: BigIntStats) {
  return current.isFile() && current.nlink === 1n && current.dev === expected.dev && current.ino === expected.ino
    && current.size === expected.size && current.ctimeNs === expected.ctimeNs && current.mtimeNs === expected.mtimeNs;
}

function backupMatches(file: string, expected: BigIntStats, hash: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    return sameFile(fstatSync(fd, { bigint: true }), expected)
      && createHash('sha256').update(readFileSync(fd)).digest('hex') === hash
      && sameFile(fstatSync(fd, { bigint: true }), expected);
  } finally {
    closeSync(fd);
  }
}

/** 校验密钥独立保存在 userData，任务快照与清单只包含身份元数据和校验值。 */
function integrityKey(file: string, create: boolean) {
  if (create) {
    let fd: number | undefined;
    try {
      fd = openSync(file, 'wx', 0o600);
      writeFileSync(fd, randomBytes(32));
      fsyncSync(fd);
    } catch (error) {
      if (fd !== undefined || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  const expected = lstatSync(file);
  if (!expected.isFile()) throw new Error('任务备份校验密钥不可用。');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.ino !== expected.ino || actual.dev !== expected.dev
        || actual.nlink !== 1 || actual.size !== 32 || (process.platform !== 'win32' && (actual.mode & 0o077) !== 0)) {
      throw new Error('任务备份校验密钥不可用。');
    }
    const key = readFileSync(fd);
    if (key.length !== 32) throw new Error('任务备份校验密钥不可用。');
    return key;
  } finally {
    closeSync(fd);
  }
}

export function taskJournals(tasksFile: string) {
  function location(taskId: string) {
    if (taskId.length !== 41 || !taskIdPattern.test(taskId)) throw new Error('任务 ID 无法安全关联备份。');
    const userData = realpathSync(dirname(tasksFile));
    const root = join(userData, 'task-journals');
    return { root, dir: join(root, taskId), keyFile: join(userData, 'task-journal.key') };
  }

  function storage(task: TaskSnapshot, key: string, integrityKey: Buffer) {
    const { dir, directoryKey: projectDirectoryKey } = task.project;
    return { directoryKey: key, projectDirectoryKey, integrityKey, owner: sha256(JSON.stringify([task.record.id, dir, projectDirectoryKey])) };
  }

  return {
    async create(task: TaskSnapshot) {
      const { root, dir, keyFile } = location(task.record.id);
      const secret = integrityKey(keyFile, true);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      directoryKey(root);
      // 排除预先存在的目录，永远不认领旧内容。
      mkdirSync(dir, { mode: 0o700 });
      const key = directoryKey(dir);
      const journal = await FileJournal.create(dir, storage(task, key, secret));
      return { journal, key };
    },
    open(task: TaskSnapshot, key: string) {
      const { root, dir, keyFile } = location(task.record.id);
      directoryKey(root);
      return FileJournal.open(dir, storage(task, key, integrityKey(keyFile, false)));
    },
    /** 只由成功删除 SQLite 记录的裁剪调用。失败保留现场，启动时不扫描孤立目录。 */
    async remove(task: TaskSnapshot, key: string) {
      try {
        const { root, dir, keyFile } = location(task.record.id);
        const rootKey = directoryKey(root);
        const sameDirectory = () => directoryKey(root) === rootKey && directoryKey(dir) === key;
        if (!sameDirectory()) return;

        const manifest = join(dir, 'journal.json');
        const manifestInfo = lstatSync(manifest, { bigint: true });
        const journal = await FileJournal.open(dir, storage(task, key, integrityKey(keyFile, false)), { forRemoval: true });
        if (!sameDirectory() || !sameFile(lstatSync(manifest, { bigint: true }), manifestInfo)) return;
        const backups = journal.entries.flatMap(({ backupPath, backupIdentity, beforeBytes, beforeHash }) =>
          backupPath === null ? [] : [{ name: basename(backupPath), backupIdentity, beforeBytes, beforeHash }]);
        const allowed = new Set(['journal.json', ...backups.map(({ name }) => name)]);
        const matchesManifest = () => {
          const names = readdirSync(dir);
          return names.length === allowed.size && names.every(name => allowed.has(name));
        };
        if (!matchesManifest()) return;

        // 删前核验全目录。备份即使同名，也要通过清单里的字节数和指纹校验。
        const files = backups.map(({ name, backupIdentity, beforeBytes, beforeHash }) => {
          const file = join(dir, name);
          const info = lstatSync(file, { bigint: true });
          if (!info.isFile() || info.nlink !== 1n || beforeBytes === null || beforeHash === null
              || backupIdentity !== `${info.dev}:${info.ino}:${info.birthtimeNs}`
              || info.size !== BigInt(beforeBytes) || !backupMatches(file, info, beforeHash)) {
            throw new Error('任务备份已变化，保留目录。');
          }
          return { file, info };
        });
        files.push({ file: manifest, info: manifestInfo });
        if (!sameDirectory() || !matchesManifest()
            || !files.every(({ file, info }) => sameFile(lstatSync(file, { bigint: true }), info))) return;

        // 清单最后删，每次 unlink 前复核目录、清单和目标身份。
        for (const { file, info } of files) {
          if (!sameDirectory() || !sameFile(lstatSync(manifest, { bigint: true }), manifestInfo)
              || !sameFile(lstatSync(file, { bigint: true }), info)) return;
          unlinkSync(file);
        }
        if (sameDirectory()) rmdirSync(dir);
      } catch {
        console.warn('任务历史已裁剪，备份回收未完成，保留现场。', task.record.id);
      }
    },
  };
}
