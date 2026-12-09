import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// 非 GUI 策略测试：只打包主进程的 project-files 模块并直接调用，不启动 Electron。
// 运行：node --test test/project-files-policy.test.mjs

const { createProjectFiles } = await (async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'xingzhou-policy-'));
  await build({
    entryPoints: [fileURLToPath(new URL('../src/main/project-files.ts', import.meta.url))],
    outfile: join(outDir, 'project-files.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
  });
  const module = await import(join(outDir, 'project-files.mjs'));
  await rm(outDir, { recursive: true, force: true });
  return module;
})();

async function makeProject() {
  const dir = await mkdtemp(join(tmpdir(), 'xingzhou-policy-project-'));
  await mkdir(join(dir, '.git'));
  await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(dir, '.xingzhou'), { recursive: true });
  await mkdir(join(dir, 'coverage'), { recursive: true });
  await mkdir(join(dir, 'src'));
  await writeFile(join(dir, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n');
  await writeFile(join(dir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
  await writeFile(join(dir, '.xingzhou', 'state.json'), '{}\n');
  await writeFile(join(dir, 'coverage', 'report.txt'), 'coverage\n');
  await writeFile(join(dir, 'src', 'app.txt'), 'hello\n');
  await writeFile(join(dir, '.git', 'big.bin'), Buffer.alloc(64 * 1024 * 1024, 1));
  return dir;
}

async function withProject(run) {
  const dir = await makeProject();
  const files = createProjectFiles(bound => bound === dir);
  try {
    await run({ dir, files });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const sha = async (path) => {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(await readFile(path)).digest('hex');
};

const BLOCKED = ['.git/config', 'node_modules/pkg/index.js', '.xingzhou/state.json', 'coverage/report.txt'];
const ALIASES = ['./.git/config', '.git//config', '.git/../.git/config', '.git\\config', ' .git/config '];

test('readFile 拒绝 SKIP_DIRECTORIES 下的文件，正常文件仍可读', async () => {
  await withProject(async ({ dir, files }) => {
    for (const path of BLOCKED) {
      await assert.rejects(files.readFile({ projectDir: dir, path }), /受保护目录/, path);
    }
    for (const path of ALIASES) {
      await assert.rejects(files.readFile({ projectDir: dir, path }), /受保护目录/, JSON.stringify(path));
    }
    const content = await files.readFile({ projectDir: dir, path: 'src/app.txt' });
    assert.equal(content.text, 'hello\n');
    assert.equal(content.hash, await sha(join(dir, 'src', 'app.txt')));
  });
});

test('previewSave 把受保护路径作为 conflict 返回，saveFile 失败且不写盘', async () => {
  await withProject(async ({ dir, files }) => {
    for (const path of BLOCKED) {
      const request = { projectDir: dir, path, text: 'tampered\n', baseHash: '0'.repeat(64) };
      const preview = await files.previewSave(request);
      assert.equal(preview.kind, 'conflict', path);
      assert.match(preview.reason, /受保护目录/);
      assert.equal(preview.path, path);
      await assert.rejects(files.saveFile(request), /受保护目录/);
    }
    assert.equal(await readFile(join(dir, '.git', 'config'), 'utf8'), '[core]\n\trepositoryformatversion = 0\n');
  });
});

test('受保护路径的预览与保存不读盘（64 MB 文件仍在毫秒级返回）', async () => {
  await withProject(async ({ dir, files }) => {
    for (const path of ['.git/config', '.git/big.bin']) {
      const request = { projectDir: dir, path, text: 'x', baseHash: '0'.repeat(64) };
      const started = performance.now();
      const preview = await files.previewSave(request);
      await assert.rejects(files.saveFile(request), /受保护/);
      const elapsed = performance.now() - started;
      assert.equal(preview.kind, 'conflict', path);
      assert.ok(elapsed < 50, `${path} 用时 ${elapsed.toFixed(1)} ms`);
    }
  });
});

test('软链接指向受保护目录同样被拒绝', async () => {
  await withProject(async ({ dir, files }) => {
    await symlink(join(dir, '.git'), join(dir, 'src', 'meta'));
    await assert.rejects(files.readFile({ projectDir: dir, path: 'src/meta/config' }), /受保护目录/);
    const request = { projectDir: dir, path: 'src/meta/config', text: 'x', baseHash: '0'.repeat(64) };
    assert.equal((await files.previewSave(request)).kind, 'conflict');
    await assert.rejects(files.saveFile(request), /受保护目录/);
  });
});

test('正常文件：预览、保存、撤销完整可用，冲突语义不变', async () => {
  await withProject(async ({ dir, files }) => {
    const path = 'src/app.txt';
    const opened = await files.readFile({ projectDir: dir, path });
    const stale = { projectDir: dir, path, text: 'stale\n', baseHash: '0'.repeat(64) };
    assert.equal((await files.previewSave(stale)).kind, 'conflict');

    const request = { projectDir: dir, path, text: 'changed\n', baseHash: opened.hash };
    const preview = await files.previewSave(request);
    assert.equal(preview.kind, 'ready');
    const saved = await files.saveFile(request);
    assert.equal(await readFile(join(dir, path), 'utf8'), 'changed\n');
    assert.equal((await files.previewFileUndo({ projectDir: dir, saveId: saved.saveId })).kind, 'ready');
    const undone = await files.undoFileSave({ projectDir: dir, saveId: saved.saveId });
    assert.equal(undone.undone, true);
    assert.equal(await readFile(join(dir, path), 'utf8'), 'hello\n');
  });
});

test('目录列举仍过滤受保护目录，直接列出受保护目录被拒绝', async () => {
  await withProject(async ({ dir, files }) => {
    const listing = await files.listFiles({ projectDir: dir, dir: '.' });
    assert.deepEqual(listing.entries.map(entry => entry.name), ['src']);
    await assert.rejects(files.listFiles({ projectDir: dir, dir: '.git' }), /受保护目录/);
  });
});

const backupDirOf = saveId => join(tmpdir(), 'xingzhou', 'manual', saveId);
const exists = async path => stat(path).then(() => true, () => false);

test('撤销成功后回收这次保存的备份目录', async () => {
  await withProject(async ({ dir, files }) => {
    const path = 'src/app.txt';
    const opened = await files.readFile({ projectDir: dir, path });
    const saved = await files.saveFile({ projectDir: dir, path, text: 'changed\n', baseHash: opened.hash });
    assert.equal(await exists(backupDirOf(saved.saveId)), true, '保存后应有改前内容备份');

    const undone = await files.undoFileSave({ projectDir: dir, saveId: saved.saveId });
    assert.equal(undone.undone, true);
    assert.equal(await exists(backupDirOf(saved.saveId)), false, '撤销后备份目录应被回收');
    assert.equal((await files.previewFileUndo({ projectDir: dir, saveId: saved.saveId })).kind, 'unavailable');
  });
});

test('撤销遇冲突时保留记录与备份，可再次尝试', async () => {
  await withProject(async ({ dir, files }) => {
    const path = 'src/app.txt';
    const opened = await files.readFile({ projectDir: dir, path });
    const saved = await files.saveFile({ projectDir: dir, path, text: 'changed\n', baseHash: opened.hash });
    await writeFile(join(dir, path), 'manual\n', 'utf8');

    const blocked = await files.undoFileSave({ projectDir: dir, saveId: saved.saveId });
    assert.equal(blocked.undone, false);
    assert.equal(await readFile(join(dir, path), 'utf8'), 'manual\n');
    assert.equal(await exists(backupDirOf(saved.saveId)), true, '冲突时不应回收备份');
  });
});

test('保存记录有上限：超过 20 条后最旧的记录与备份一起淘汰', async () => {
  await withProject(async ({ dir, files }) => {
    const path = 'src/app.txt';
    let baseHash = (await files.readFile({ projectDir: dir, path })).hash;
    const ids = [];
    for (let i = 0; i < 21; i += 1) {
      const saved = await files.saveFile({ projectDir: dir, path, text: `v${i}\n`, baseHash });
      ids.push(saved.saveId);
      baseHash = saved.hash;
    }

    const oldest = ids[0];
    assert.equal((await files.previewFileUndo({ projectDir: dir, saveId: oldest })).kind, 'unavailable');
    assert.equal(await exists(backupDirOf(oldest)), false, '被淘汰的记录应回收备份目录');
    // 第二条没被淘汰（记录还在），只是文件之后又被改过，所以撤销预览是冲突而不是 ready。
    assert.equal((await files.previewFileUndo({ projectDir: dir, saveId: ids[1] })).kind, 'conflict');
    assert.equal(await exists(backupDirOf(ids[1])), true);
    const latest = ids.at(-1);
    assert.equal((await files.previewFileUndo({ projectDir: dir, saveId: latest })).kind, 'ready');
    assert.equal(await readFile(join(dir, path), 'utf8'), 'v20\n');
  });
});
