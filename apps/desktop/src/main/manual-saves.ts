import { createHmac, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync,
} from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { integrityKey, journalDirectories, type JournalReference } from './journal-directories';

const limit = 20;
const saveIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const validId = (id: unknown): id is string => typeof id === 'string' && id.length === 36 && saveIdPattern.test(id);
const directoryIdentity = /^\d+:\d+$/;

const fingerprint = /^[0-9a-f]{64}$/;

type SaveRecord = JournalReference & {
  path: string;
  backupDirectoryKey: string;
  beforeFingerprint?: string;
  afterFingerprint?: string;
};

function validFingerprint(value: unknown) {
  return value === undefined || (typeof value === 'string' && fingerprint.test(value));
}

function validRecord(record: SaveRecord): boolean {
  return !!record && validId(record.id) && typeof record.path === 'string' && !!record.path
    && typeof record.projectDir === 'string' && !!record.projectDir
    && typeof record.projectDirectoryKey === 'string' && directoryIdentity.test(record.projectDirectoryKey)
    && typeof record.backupDirectoryKey === 'string' && directoryIdentity.test(record.backupDirectoryKey)
    && validFingerprint(record.beforeFingerprint) && validFingerprint(record.afterFingerprint);
}

export function manualSaves(userData: string) {
  const keyName = 'manual-save.key';
  const journals = journalDirectories(userData, 'manual-saves', keyName, saveIdPattern);
  const active = new Set<string>();
  const checksum = (records: SaveRecord[], key: Buffer) =>
    createHmac('sha256', key).update(JSON.stringify({ version: 1, records })).digest('hex');

  function read(): SaveRecord[] {
    let file: string;
    let fd: number;
    try {
      file = join(realpathSync(userData), 'manual-saves.json');
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    let data: string;
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) throw new Error('手动保存索引不可用。');
      data = readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
    const index = JSON.parse(data);
    const { records } = index ?? {};
    if (index?.version !== 1 || !Array.isArray(records) || records.length > limit || !records.every(validRecord)
        || new Set(records.map(record => record.id)).size !== records.length
        || checksum(records, integrityKey(join(dirname(file), keyName), false)) !== index.checksum) {
      throw new Error('手动保存索引的格式或校验值不符。');
    }
    return records;
  }

  // 事务内没有 await。兄弟项目允许同时写入，但不会交叉更新索引。
  function write(records: SaveRecord[]) {
    const data = realpathSync(userData);
    const temporary = join(data, `manual-saves-${randomUUID()}.tmp`);
    const signed = { version: 1, records, checksum: checksum(records, integrityKey(join(data, keyName), false)) };
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(signed) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, join(data, 'manual-saves.json'));
    if (process.platform !== 'win32') {
      const directory = openSync(data, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    }
  }

  const removeBackup = (record: SaveRecord) => journals.remove(record, record.backupDirectoryKey, true);

  return {
    async prepare(workspace: { root: string }, directoryKey: string, path: string, before: string, after: string, beforeFingerprint: string) {
      await mkdir(userData, { recursive: true, mode: 0o700 });
      const ref = { id: randomUUID(), projectDir: workspace.root, projectDirectoryKey: directoryKey };
      const { journal, key } = await journals.create(ref);
      const entry = await journal.prepare({ rel: path, before, after });
      const records = read();
      let evicted: SaveRecord | undefined;
      if (records.length === limit) {
        const oldest = records.findIndex(record => !active.has(record.id));
        if (oldest < 0) throw new Error('手动保存正在结算，请稍后重试。');
        [evicted] = records.splice(oldest, 1);
      }
      const record = { ...ref, path, backupDirectoryKey: key, beforeFingerprint };
      write([...records, record]);
      active.add(record.id);
      return { record, journal, entry, evicted };
    },
    confirm(record: SaveRecord, afterFingerprint: string) {
      const records = read();
      if (!records.some(item => item.id === record.id)) throw new Error('手动保存索引已变化。');
      write(records.map(item => item.id === record.id ? { ...item, afterFingerprint } : item));
    },
    latest(projectDir: string) {
      return read().reverse().find(record => record.projectDir === projectDir);
    },
    get(projectDir: string, id: string) {
      if (!validId(id)) return undefined;
      return read().find(record => record.id === id && record.projectDir === projectDir);
    },
    async open(record: SaveRecord) {
      const journal = await journals.open(record, record.backupDirectoryKey, { forRemoval: true });
      const [entry] = journal.entries;
      if (journal.entries.length !== 1 || entry.path !== record.path || entry.change !== 'modified' || !entry.backupIdentity) {
        throw new Error('手动保存清单与索引不一致。');
      }
      return { journal, entry };
    },
    hold: (id: string) => active.add(id),
    release: (id: string) => active.delete(id),
    removeBackup,
    async retire(record: SaveRecord, restoredFingerprint?: string) {
      const remaining = read().filter(item => item.id !== record.id);
      // 原子恢复会生成新 inode。只把新指纹交给保存前确实匹配的那条历史。
      const previous = record.beforeFingerprint && restoredFingerprint && remaining.find(item =>
        item.projectDir === record.projectDir && item.projectDirectoryKey === record.projectDirectoryKey
        && item.path === record.path && item.afterFingerprint === record.beforeFingerprint);
      if (previous) previous.afterFingerprint = restoredFingerprint;
      // 若索引更新失败，已经定案的 undone 清单仍会阻止重复撤销。
      write(remaining);
      await removeBackup(record);
    },
  };
}
