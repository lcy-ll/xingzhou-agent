import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FileJournal, sha256, Workspace } from '../dist/index.js';

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'xingzhou-journal-reopen-')));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const project = join(root, 'project');
  const backup = join(root, 'journal');
  await Promise.all([fs.mkdir(project), fs.mkdir(backup)]);
  const key = async dir => {
    const { dev, ino } = await fs.stat(dir, { bigint: true });
    return `${dev}:${ino}`;
  };
  const integrityKey = Buffer.alloc(32, 42);
  const storage = { integrityKey, directoryKey: await key(backup), projectDirectoryKey: await key(project), owner: 'task and project' };
  const workspace = await Workspace.open(project);
  const journal = await FileJournal.create(backup, storage);
  return {
    project, backup, workspace, journal, integrityKey,
    manifest: join(backup, 'journal.json'),
    reopen: (overrides = {}) => FileJournal.open(backup, { ...storage, ...overrides }),
    async edit(rel, before, after, settle = true) {
      const entry = await journal.prepare({ rel, before, after });
      if (after === null) await workspace.removeFile(rel);
      else await workspace.writeText(rel, after, 1024);
      if (settle) await journal.settle(workspace, entry);
      return entry;
    },
  };
}

test('重开 journal：只读反向 diff、恢复新增/修改/删除、再次重开幂等', async t => {
  const { project, workspace, manifest, reopen, edit } = await fixture(t);
  await fs.writeFile(join(project, 'edit'), '原文\n');
  await fs.writeFile(join(project, 'deleted'), '旧文\n');
  await edit('edit', '原文\n', '中间\n');
  await edit('edit', '中间\n', '改后\n');
  await edit('new', null, '新增\n');
  await edit('deleted', '旧文\n', null);

  const saved = await fs.readFile(manifest, 'utf8');
  const opened = await reopen();
  const preview = await opened.previewUndo(workspace);
  assert.equal(preview.status, 'ready');
  assert.deepEqual(preview.files.map(({ path, change, after }) => [path, change, after]), [
    ['deleted', 'create', '旧文\n'], ['new', 'delete', null], ['edit', 'restore', '原文\n'],
  ]);
  assert.equal(await fs.readFile(manifest, 'utf8'), saved);
  assert.equal(await fs.readFile(join(project, 'edit'), 'utf8'), '改后\n');
  assert.deepEqual((await opened.undoDetailed(workspace)).restored, ['deleted', 'new', 'edit']);
  assert.equal(await fs.readFile(join(project, 'edit'), 'utf8'), '原文\n');
  assert.equal(await fs.readFile(join(project, 'deleted'), 'utf8'), '旧文\n');
  await assert.rejects(fs.access(join(project, 'new')), { code: 'ENOENT' });

  const reopened = await reopen();
  assert.equal((await reopened.previewUndo(workspace)).status, 'already_undone');
  await fs.writeFile(join(project, 'edit'), '改后\n');
  assert.deepEqual((await reopened.undoDetailed(workspace)).restored, []);
  assert.equal(await fs.readFile(join(project, 'edit'), 'utf8'), '改后\n');
});

test('中断的 pending 和 unknown 都保护手改，阻断同一路径更早的写入', async t => {
  const { project, workspace, journal, reopen, edit } = await fixture(t);
  for (const rel of ['pending', 'pending-match', 'unknown']) {
    await fs.writeFile(join(project, rel), 'before');
    await edit(rel, 'before', 'first');
    const entry = await journal.prepare({ rel, before: 'first', after: 'second' });
    const target = join(project, rel);
    await fs.writeFile(target, rel === 'pending-match' ? 'second' : 'manual');
    if (rel === 'unknown') {
      await journal.settle(workspace, entry);
      await fs.writeFile(target, 'second');
    }
  }
  const opened = await reopen();
  const preview = await opened.previewUndo(workspace);
  assert.equal(preview.status, 'conflicts');
  assert.deepEqual(preview.conflicts.map(item => [item.path, item.blockedEntries]), [['unknown', 1], ['pending-match', 1], ['pending', 1]]);
  assert.deepEqual((await opened.undoDetailed(workspace)).restored, []);
  assert.equal(await fs.readFile(join(project, 'pending'), 'utf8'), 'manual');
  assert.equal(await fs.readFile(join(project, 'pending-match'), 'utf8'), 'second');
  assert.equal(await fs.readFile(join(project, 'unknown'), 'utf8'), 'second');
});

test('恢复中断后仍遵守先前已落盘的冲突', async t => {
  const { project, workspace, manifest, reopen, edit, integrityKey } = await fixture(t);
  await fs.writeFile(join(project, 'file'), 'before');
  await edit('file', 'before', 'first');
  await edit('file', 'first', 'second');
  // 模拟旧版签名清单：晚一条已记录冲突，早一条还没标记 blocked 就退出。
  const { version, owner, entries } = JSON.parse(await fs.readFile(manifest, 'utf8'));
  entries[1].state = 'conflict';
  const checksum = createHmac('sha256', integrityKey).update(JSON.stringify({ owner, entries })).digest('hex');
  await fs.writeFile(manifest, JSON.stringify({ version, owner, entries, checksum }));
  await fs.writeFile(join(project, 'file'), 'first');
  const opened = await reopen();
  assert.equal((await opened.previewUndo(workspace)).status, 'conflicts');
  assert.deepEqual((await opened.undoDetailed(workspace)).restored, []);
  assert.equal(await fs.readFile(join(project, 'file'), 'utf8'), 'first');
});

test('拒绝坏清单、换任务、篡改摘要及带绝对路径或穿越的清单', async t => {
  const { project, manifest, reopen, edit, integrityKey } = await fixture(t);
  await fs.writeFile(join(project, 'file'), 'before');
  await edit('file', 'before', 'after');
  const saved = await fs.readFile(manifest, 'utf8');
  await assert.rejects(reopen({ owner: 'different task' }));
  await assert.rejects(reopen({ directoryKey: '0:0' }));
  await fs.writeFile(manifest, '{');
  await assert.rejects(reopen());
  const tampered = JSON.parse(saved);
  tampered.entries.length = 0;
  tampered.checksum = sha256(JSON.stringify({ owner: tampered.owner, entries: tampered.entries }));
  await fs.writeFile(manifest, JSON.stringify(tampered));
  await assert.rejects(reopen(), /校验值/);
  for (const [field, value] of [
    ['path', '/absolute'], ['path', 'nested/../../escape'], ['path', '..\\escape'],
    ['backupPath', '/absolute'], ['backupPath', '../escape'], ['state', 'valid-looking-state'],
  ]) {
    const { owner, entries } = JSON.parse(saved);
    entries[0][field] = value;
    const checksum = createHmac('sha256', integrityKey).update(JSON.stringify({ owner, entries })).digest('hex');
    await fs.writeFile(manifest, JSON.stringify({ version: 2, owner, entries, checksum }));
    await assert.rejects(reopen(), /格式/);
  }
  assert.equal(await fs.readFile(join(project, 'file'), 'utf8'), 'after');
});

test('重开后备份损坏、软链与项目路径逃逸均保留文件', async t => {
  const { project, backup, workspace, manifest, reopen, edit } = await fixture(t);
  const original = join(project, 'file');
  await fs.writeFile(original, 'before');
  const entry = await edit('file', 'before', 'after');
  await fs.writeFile(entry.backupPath, 'forged'); // 相同字节数，仍须校验指纹。
  let opened = await reopen();
  assert.match((await opened.previewUndo(workspace)).conflicts[0].reason, /指纹/);
  const outside = join(backup, '..', 'outside');
  await fs.writeFile(outside, 'before');
  await fs.unlink(entry.backupPath);
  await fs.symlink(outside, entry.backupPath);
  assert.equal((await opened.previewUndo(workspace)).status, 'conflicts');
  await fs.unlink(entry.backupPath);
  await fs.writeFile(entry.backupPath, 'before');
  await fs.writeFile(outside, 'after');
  await fs.unlink(original);
  await fs.symlink(outside, original);
  assert.equal((await opened.previewUndo(workspace)).status, 'conflicts');
  assert.deepEqual((await opened.undoDetailed(workspace)).restored, []);
  assert.equal(await fs.readFile(outside, 'utf8'), 'after');

  await fs.rename(manifest, `${manifest}.saved`);
  await fs.symlink(`${manifest}.saved`, manifest);
  await assert.rejects(reopen(), /普通文件/);
  await fs.rename(backup, `${backup}.saved`);
  await fs.symlink(`${backup}.saved`, backup, 'dir');
  await assert.rejects(reopen(), /备份目录/);
});

test('持久清单无法替换时，编辑工具拒绝写入项目文件', async t => {
  const { project, workspace, journal, manifest } = await fixture(t);
  const { createEditFileTool } = await import('../dist/tools/edit-file.js');
  const { DEFAULT_LIMITS } = await import('../dist/index.js');
  const target = join(project, 'file');
  await fs.writeFile(target, 'before');
  await fs.unlink(manifest);
  await fs.mkdir(manifest);
  await assert.rejects(createEditFileTool().execute({ path: 'file', oldString: 'before', newString: 'after' },
    { workspace, journal, limits: DEFAULT_LIMITS }), /已放弃写入/);
  assert.equal(await fs.readFile(target, 'utf8'), 'before');
});
