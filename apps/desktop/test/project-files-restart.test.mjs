import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { buildDesktopMain } from './project-files-harness.mjs';

const { createEngineTasks, createProjectFiles } = await buildDesktopMain();
const path = 'src/file.txt';
const before = '\ufeff原始内容\r\n';
const after = '保存后\n';

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'xingzhou-file-restart-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const userData = join(root, 'userData');
  const projectsFile = join(userData, 'projects.json');
  const target = join(project, path);
  await fs.mkdir(join(project, 'src'), { recursive: true });
  await fs.writeFile(target, before);

  const create = () => createEngineTasks({}, { projectsFile });
  let real = create();
  t.after(() => real.shutdown());
  const { dir: projectDir } = await real.addProject(project);
  const context = {
    files: createProjectFiles(real, userData),
    projectDir, target, root,
    async restart() {
      await real.shutdown();
      real = create();
      await real.loadProjects();
      context.files = createProjectFiles(real, userData);
      return context.files;
    },
    unbind: () => real.removeProject(projectDir),
    async save(text = after) {
      const { hash: baseHash } = await context.files.readFile({ projectDir, path });
      return context.files.saveFile({ projectDir, path, text, baseHash });
    },
    request: saveId => ({ projectDir, saveId }),
    backupDir: saveId => join(userData, 'manual-saves', saveId),
    indexFile: join(userData, 'manual-saves.json'),
  };
  return context;
}

test('重建主进程服务后查找最近保存，只读预览反向 diff，撤销后重启也不能再次撤销', async t => {
  const ctx = await fixture(t);
  const { saveId } = await ctx.save();
  const request = ctx.request(saveId);
  const files = await ctx.restart();
  assert.deepEqual(await files.latestFileSave(request), { saveId, path });
  const manifest = join(ctx.backupDir(saveId), 'journal.json');
  const indexBefore = await fs.readFile(ctx.indexFile);
  const manifestBefore = await fs.readFile(manifest);
  const preview = await files.previewFileUndo(request);
  assert.equal(preview.kind, 'ready');
  assert.equal(preview.files[0].path, path);
  assert.match(preview.files[0].diff, /-保存后/);
  assert.match(preview.files[0].diff, /\+.*原始内容/);
  assert.deepEqual(await fs.readFile(ctx.indexFile), indexBefore);
  assert.deepEqual(await fs.readFile(manifest), manifestBefore);
  assert.equal(await fs.readFile(ctx.target, 'utf8'), after);

  assert.deepEqual(await files.undoFileSave(request), { saveId, undone: true, restored: [path] });
  assert.equal(await fs.readFile(ctx.target, 'utf8'), before);
  const again = await ctx.restart();
  assert.equal(await again.latestFileSave(request), null);
  assert.equal((await again.undoFileSave(request)).undone, false);
  assert.equal((await again.previewFileUndo(request)).kind, 'unavailable');
});

test('预览之后手改、删除或换成内外部软链，确认时拒绝覆盖', async t => {
  for (const scenario of ['edit', 'delete', 'local-link', 'outside-parent-link']) {
    await t.test(scenario, async t => {
      const ctx = await fixture(t);
      const request = ctx.request((await ctx.save()).saveId);
      const files = await ctx.restart();
      assert.equal((await files.previewFileUndo(request)).kind, 'ready');
      if (scenario === 'edit') {
        await fs.writeFile(ctx.target, '手改\n');
      } else if (scenario === 'outside-parent-link') {
        const src = join(ctx.projectDir, 'src');
        await fs.rename(src, join(ctx.root, 'outside'));
        await fs.symlink(join(ctx.root, 'outside'), src);
      } else {
        await fs.unlink(ctx.target);
        if (scenario === 'local-link') {
          const other = join(ctx.projectDir, 'other.txt');
          await fs.writeFile(other, after);
          await fs.symlink(other, ctx.target);
        }
      }
      assert.equal((await files.previewFileUndo(request)).kind, 'conflict');
      assert.equal((await files.undoFileSave(request)).undone, false);
      if (scenario === 'delete') await assert.rejects(fs.lstat(ctx.target), { code: 'ENOENT' });
      else assert.equal(await fs.readFile(ctx.target, 'utf8'), scenario === 'edit' ? '手改\n' : after);
    });
  }
});

test('重启后拒绝覆盖字节相同的重建文件、补位子目录和同 inode 手改', async t => {
  for (const scenario of ['file', 'directory', 'same-inode edit']) {
    await t.test(scenario, async t => {
      const ctx = await fixture(t);
      const request = ctx.request((await ctx.save()).saveId);
      const files = await ctx.restart();
      assert.equal((await files.previewFileUndo(request)).kind, 'ready');
      if (scenario === 'file') {
        await fs.rename(ctx.target, join(ctx.root, 'saved.txt'));
        await fs.writeFile(ctx.target, after);
      } else if (scenario === 'directory') {
        await fs.rename(dirname(ctx.target), join(ctx.root, 'saved-dir'));
        await fs.mkdir(dirname(ctx.target));
        await fs.writeFile(ctx.target, after);
      } else {
        await fs.writeFile(ctx.target, '同 inode 手改');
        await fs.writeFile(ctx.target, after);
      }
      assert.equal((await files.previewFileUndo(request)).kind, 'conflict');
      assert.equal((await files.undoFileSave(request)).undone, false);
      assert.equal(await fs.readFile(ctx.target, 'utf8'), after);
    });
  }
});

test('确认撤销已暂存时收到外部写入，替换前再次复核并保留手改', async t => {
  const ctx = await fixture(t);
  const request = ctx.request((await ctx.save()).saveId);
  const files = await ctx.restart();
  assert.equal((await files.previewFileUndo(request)).kind, 'ready');
  const original = fs.open;
  let edited = false;
  const hook = t.mock.method(fs, 'open', async (file, ...args) => {
    const handle = await original(file, ...args);
    if (dirname(file) === dirname(ctx.target) && basename(file).startsWith('.xingzhou-write-')) {
      edited = true;
      await fs.writeFile(ctx.target, '暂存期间的手改\n');
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await files.undoFileSave(request)).undone, false);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(edited, true);
  assert.equal(await fs.readFile(ctx.target, 'utf8'), '暂存期间的手改\n');
  assert.deepEqual(await fs.readdir(dirname(ctx.target)), [basename(ctx.target)]);
});

test('重启后拒绝在补位目录撤销，即使路径和改后字节相同；解绑后也不暴露撤销', async t => {
  const ctx = await fixture(t);
  const request = ctx.request((await ctx.save()).saveId);
  const moved = join(ctx.root, 'original');
  await fs.rename(ctx.projectDir, moved);
  await fs.mkdir(join(ctx.projectDir, 'src'), { recursive: true });
  await fs.writeFile(ctx.target, after);
  const files = await ctx.restart();
  assert.equal((await files.latestFileSave(request)).saveId, request.saveId);
  await assert.rejects(files.previewFileUndo(request), /项目目录已更换/);
  await assert.rejects(files.undoFileSave(request), /项目目录已更换/);
  assert.equal(await fs.readFile(ctx.target, 'utf8'), after);
  assert.equal(await fs.readFile(join(moved, path), 'utf8'), after);
  await ctx.unbind();
  const unbound = await ctx.restart();
  await assert.rejects(unbound.latestFileSave(request), /请先在左侧绑定/);
  await assert.rejects(unbound.undoFileSave(request), /请先在左侧绑定/);
});

test('改前备份、清单或索引受损时，重启后无法覆盖项目文件', async t => {
  for (const name of ['backup-content', 'backup-copy', 'manifest', 'index']) {
    await t.test(name, async t => {
      const ctx = await fixture(t);
      const { saveId } = await ctx.save();
      const request = ctx.request(saveId);
      const dir = ctx.backupDir(saveId);
      const manifest = join(dir, 'journal.json');
      const backup = join(dir, JSON.parse(await fs.readFile(manifest, 'utf8')).entries[0].backupPath);
      if (name === 'backup-content') {
        await fs.writeFile(backup, Buffer.alloc(Buffer.byteLength(before), 'x'));
      } else if (name === 'backup-copy') {
        await fs.rename(backup, `${backup}.old`);
        await fs.copyFile(`${backup}.old`, backup);
      } else if (name === 'manifest') {
        await fs.writeFile(manifest, '{}');
      } else {
        const index = JSON.parse(await fs.readFile(ctx.indexFile, 'utf8'));
        index.records[0].path = 'other.txt';
        await fs.writeFile(ctx.indexFile, JSON.stringify(index));
      }
      const files = await ctx.restart();
      if (name === 'index') {
        await assert.rejects(files.latestFileSave(request), /校验值不符/);
        await assert.rejects(files.undoFileSave(request), /校验值不符/);
      } else {
        assert.equal((await files.previewFileUndo(request)).kind, name === 'manifest' ? 'unavailable' : 'conflict');
        assert.equal((await files.undoFileSave(request)).undone, false);
      }
      assert.equal(await fs.readFile(ctx.target, 'utf8'), after);
    });
  }
});

test('写入中断留下未定案记录，即使磁盘已有改后字节也不能撤销', async t => {
  const ctx = await fixture(t);
  const original = fs.rename;
  const hook = t.mock.method(fs, 'rename', async (from, to) => {
    await original(from, to);
    if (to === ctx.target) throw new Error('模拟替换之后、定案之前中断');
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(ctx.save(), /模拟替换之后、定案之前中断/);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  const files = await ctx.restart();
  const { saveId } = await files.latestFileSave({ projectDir: ctx.projectDir });
  const request = ctx.request(saveId);
  const preview = await files.previewFileUndo(request);
  assert.equal(preview.kind, 'conflict');
  assert.match(preview.conflicts[0].reason, /尚未定案/);
  assert.equal((await files.undoFileSave(request)).undone, false);
  assert.equal(await fs.readFile(ctx.target, 'utf8'), after);
});

test('索引无法落盘时不写项目文件', async t => {
  const ctx = await fixture(t);
  await fs.mkdir(ctx.indexFile);
  await assert.rejects(ctx.save(), /索引不可用/);
  assert.equal(await fs.readFile(ctx.target, 'utf8'), before);
});

test('索引裁剪跨重启保留最近 20 条，不删带未知文件的目录或孤立目录', async t => {
  const ctx = await fixture(t);
  const { saveId: oldest } = await ctx.save();
  const unknown = join(ctx.backupDir(oldest), 'keep.txt');
  await fs.writeFile(unknown, 'keep');
  const orphan = ctx.backupDir('11111111-aaaa-bbbb-cccc-111111111111');
  await fs.mkdir(orphan);
  await fs.writeFile(join(orphan, 'untracked'), 'keep');
  const retired = (await ctx.save('second')).saveId;
  let latest;
  for (let i = 0; i < 20; i += 1) latest = await ctx.save(`v${i}\n`);
  const files = await ctx.restart();
  assert.equal(JSON.parse(await fs.readFile(ctx.indexFile, 'utf8')).records.length, 20);
  assert.equal((await files.latestFileSave(ctx.request(latest.saveId))).saveId, latest.saveId);
  assert.equal((await files.previewFileUndo(ctx.request(oldest))).kind, 'unavailable');
  assert.equal(await fs.readFile(unknown, 'utf8'), 'keep');
  assert.equal(await fs.readFile(join(orphan, 'untracked'), 'utf8'), 'keep');
  await assert.rejects(fs.lstat(ctx.backupDir(retired)), { code: 'ENOENT' });
});
