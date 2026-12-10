import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { basename, join } from 'node:path';
import { FileJournal, sha256 } from '@xingzhou/engine';

function directoryKey(dir: string) {
  const info = lstatSync(dir, { bigint: true });
  if (!info.isDirectory() || realpathSync(dir) !== dir) throw new Error('备份目录无效或经过符号链接。');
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

/** 校验密钥独立保存在 userData，清单只保存核验和恢复需要的元数据。 */
export function integrityKey(file: string, create: boolean) {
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
  if (!expected.isFile()) throw new Error('备份校验密钥不可用。');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.ino !== expected.ino || actual.dev !== expected.dev
        || actual.nlink !== 1 || actual.size !== 32 || (process.platform !== 'win32' && (actual.mode & 0o077) !== 0)) {
      throw new Error('备份校验密钥不可用。');
    }
    const key = readFileSync(fd);
    if (key.length !== 32) throw new Error('备份校验密钥不可用。');
    return key;
  } finally {
    closeSync(fd);
  }
}

export type JournalReference = { id: string; projectDir: string; projectDirectoryKey: string };

export function journalDirectories(userData: string, folder: string, keyName: string, idPattern: RegExp) {
  function location(id: string) {
    if (idPattern.exec(id)?.[0] !== id) throw new Error('记录 ID 无法安全关联备份。');
    const data = realpathSync(userData);
    const root = join(data, folder);
    return { root, dir: join(root, id), keyFile: join(data, keyName) };
  }

  function storage(ref: JournalReference, key: string, integrityKey: Buffer) {
    const { id, projectDir, projectDirectoryKey } = ref;
    return { directoryKey: key, projectDirectoryKey, integrityKey, owner: sha256(JSON.stringify([id, projectDir, projectDirectoryKey])) };
  }

  return {
    async create(ref: JournalReference) {
      const { root, dir, keyFile } = location(ref.id);
      const secret = integrityKey(keyFile, true);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      directoryKey(root);
      // 排除预先存在的目录，永远不认领旧内容。
      mkdirSync(dir, { mode: 0o700 });
      const key = directoryKey(dir);
      const journal = await FileJournal.create(dir, storage(ref, key, secret));
      return { journal, key };
    },
    open(ref: JournalReference, key: string, options?: { forRemoval?: boolean }) {
      const { root, dir, keyFile } = location(ref.id);
      directoryKey(root);
      return FileJournal.open(dir, storage(ref, key, integrityKey(keyFile, false)), options);
    },
    /** 索引落盘移除后才回收。失败保留现场，启动时不扫描孤立目录。 */
    async remove(ref: JournalReference, key: string, preserveUnsettled = false) {
      try {
        const { root, dir, keyFile } = location(ref.id);
        const rootKey = directoryKey(root);
        const sameDirectory = () => directoryKey(root) === rootKey && directoryKey(dir) === key;
        if (!sameDirectory()) return;

        const manifest = join(dir, 'journal.json');
        const manifestInfo = lstatSync(manifest, { bigint: true });
        const journal = await FileJournal.open(dir, storage(ref, key, integrityKey(keyFile, false)), { forRemoval: true });
        if (!sameDirectory() || !sameFile(lstatSync(manifest, { bigint: true }), manifestInfo)) return;
        if (preserveUnsettled && journal.entries.some(({ state }) => state === 'pending' || state === 'unknown')) return;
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
            throw new Error('备份已变化，保留目录。');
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
        console.warn('备份回收未完成，保留现场。', ref.id);
      }
    },
  };
}
