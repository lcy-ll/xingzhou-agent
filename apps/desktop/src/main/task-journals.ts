import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FileJournal, sha256 } from '@xingzhou/engine';
import type { TaskSnapshot } from './task-store';

const taskIdPattern = /^task_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ownedFile = /^(?:before-[0-9a-f-]{36}\.txt|journal-[0-9a-f-]{36}\.tmp)(?![\s\S])/;

function directoryKey(dir: string) {
  const info = lstatSync(dir, { bigint: true });
  if (!info.isDirectory() || realpathSync(dir) !== dir) throw new Error('任务备份目录无效或经过符号链接。');
  return `${info.dev}:${info.ino}`;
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
    remove(task: TaskSnapshot, key: string) {
      try {
        const { root, dir } = location(task.record.id);
        directoryKey(root);
        if (directoryKey(dir) !== key) return;
        const files = readdirSync(dir, { withFileTypes: true });
        if (!files.every(file => file.isFile() && (file.name === 'journal.json' || ownedFile.test(file.name)))) return;
        for (const file of files) unlinkSync(join(dir, file.name));
        rmdirSync(dir);
      } catch {
        // 记录已删除，回收失败时宁可留下备份。
      }
    },
  };
}
