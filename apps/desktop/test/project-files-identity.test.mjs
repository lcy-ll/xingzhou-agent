import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDesktopMain, desktopFilesFor } from './project-files-harness.mjs';

// 任务 tk_85dedbb69aa94b83a286d2521a51b8b8：文件浏览/编辑/保存/撤销必须复核绑定目录的身份。
// 非 GUI 测试：只用临时目录，经真实绑定记录与受校验 workspace 入口直接调用主进程模块。
// 运行：node --test test/project-files-identity.test.mjs

const desktop = await buildDesktopMain();

async function makeProject(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await mkdir(join(dir, 'src'));
  await writeFile(join(dir, 'src', 'app.txt'), 'hello\n');
  return dir;
}

async function withProject(run) {
  const dir = await makeProject('xingzhou-identity-project-');
  const userData = await mkdtemp(join(tmpdir(), 'xingzhou-identity-data-'));
  const { real, files, dir: boundDir } = await desktopFilesFor(dir, desktop, userData);
  const roots = [dir, userData];
  try {
    await run({ real, files, dir: boundDir, roots });
  } finally {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
}

const DENIED = ['listFiles', 'readFile', 'previewSave', 'saveFile', 'latestFileSave', 'previewFileUndo', 'undoFileSave'];

/** 文件入口在身份不符时都必须拒绝，且提示重新选择项目目录。 */
async function assertDenied(files, dir, saveId) {
  const save = { projectDir: dir, path: 'src/app.txt', text: 'tampered\n', baseHash: '0'.repeat(64) };
  const undo = { projectDir: dir, saveId: saveId ?? 'missing' };
  const calls = {
    listFiles: () => files.listFiles({ projectDir: dir }),
    readFile: () => files.readFile({ projectDir: dir, path: 'src/app.txt' }),
    previewSave: () => files.previewSave(save),
    saveFile: () => files.saveFile(save),
    latestFileSave: () => files.latestFileSave({ projectDir: dir }),
    previewFileUndo: () => files.previewFileUndo(undo),
    undoFileSave: () => files.undoFileSave(undo),
  };
  for (const name of DENIED) {
    await assert.rejects(calls[name](), /请重新选择项目目录/, name);
  }
}

test('原绑定目录改名、另一普通目录补到原路径后：读取/列举/保存/撤销一律拒绝', async () => {
  await withProject(async ({ files, dir, roots }) => {
    const original = join(dir, 'src', 'app.txt');
    const moved = `${dir}-moved`;
    roots.push(moved);
    // 撤销前先留一条真实的保存记录，撤销分支才有东西可写。
    const content = await files.readFile({ projectDir: dir, path: 'src/app.txt' });
    const saved = await files.saveFile({ projectDir: dir, path: 'src/app.txt', text: 'edited\n', baseHash: content.hash });
    const edited = await readFile(original);
    assert.equal(edited.toString(), 'edited\n');

    await rename(dir, moved);
    await makeProjectInto(dir);
    await writeFile(join(dir, 'src', 'app.txt'), 'replacement\n');
    const replacementBefore = await readFile(join(dir, 'src', 'app.txt'), 'utf8');

    await assertDenied(files, dir, saved.saveId);

    assert.equal(await readFile(join(moved, 'src', 'app.txt'), 'utf8'), 'edited\n', '原目录里的文件保持原字节');
    assert.equal(await readFile(join(dir, 'src', 'app.txt'), 'utf8'), replacementBefore, '补位目录的文件保持原字节');
  });
});

test('显式解绑并重新绑定后：读取/列举/保存/撤销恢复可用', async () => {
  await withProject(async ({ real, files, dir, roots }) => {
    const content = await files.readFile({ projectDir: dir, path: 'src/app.txt' });
    const saved = await files.saveFile({ projectDir: dir, path: 'src/app.txt', text: 'edited\n', baseHash: content.hash });

    const moved = `${dir}-moved`;
    roots.push(moved);
    await rename(dir, moved);
    await makeProjectInto(dir);
    await writeFile(join(dir, 'src', 'app.txt'), 'replacement\n');
    await assertDenied(files, dir, saved.saveId);

    // 用户重新选择同一原路径：解绑旧记录，再显式绑定。
    // 让替代文件与旧记录的“改后内容”完全一致，确认拦截靠的是目录身份而不是内容比对。
    await writeFile(join(dir, 'src', 'app.txt'), 'edited\n');
    await real.removeProject(dir);
    await real.addProject(dir);
    assert.equal(real.hasProject(dir), true);

    const current = await files.readFile({ projectDir: dir, path: 'src/app.txt' });
    assert.equal(current.text, 'edited\n');
    const list = await files.listFiles({ projectDir: dir });
    assert.equal(list.dir, '.');
    assert.deepEqual(list.entries.map(entry => entry.path), ['src']);

    // 替代目录里的文件按正常流程保存并撤销。
    const again = await files.saveFile({ projectDir: dir, path: 'src/app.txt', text: 'second\n', baseHash: current.hash });
    assert.equal((await files.previewFileUndo({ projectDir: dir, saveId: again.saveId })).kind, 'ready');
    const undone = await files.undoFileSave({ projectDir: dir, saveId: again.saveId });
    assert.equal(undone.undone, true);
    assert.equal(await readFile(join(dir, 'src', 'app.txt'), 'utf8'), 'edited\n', '新记录撤销后回到保存前内容');
    assert.equal(await readFile(join(moved, 'src', 'app.txt'), 'utf8'), 'edited\n', '原目录里的文件保持原字节');

    // 旧绑定时期的保存记录属于原目录，不能作用到新绑定的目录上。
    await assert.rejects(files.previewFileUndo({ projectDir: dir, saveId: saved.saveId }), /请重新选择项目目录/);
    await assert.rejects(files.undoFileSave({ projectDir: dir, saveId: saved.saveId }), /请重新选择项目目录/);
    assert.equal(await readFile(join(dir, 'src', 'app.txt'), 'utf8'), 'edited\n', '旧记录没有把新目录的文件改成 hello\n');
  });
});

test('绑定目录已不存在：全部入口拒绝并提示重新选择', async () => {
  await withProject(async ({ files, dir }) => {
    const content = await files.readFile({ projectDir: dir, path: 'src/app.txt' });
    const saved = await files.saveFile({ projectDir: dir, path: 'src/app.txt', text: 'edited\n', baseHash: content.hash });
    await rm(dir, { recursive: true, force: true });
    await assertDenied(files, dir, saved.saveId);
  });
});

test('解绑后：全部入口拒绝，提示先绑定', async () => {
  await withProject(async ({ real, files, dir }) => {
    const content = await files.readFile({ projectDir: dir, path: 'src/app.txt' });
    const saved = await files.saveFile({ projectDir: dir, path: 'src/app.txt', text: 'edited\n', baseHash: content.hash });
    await real.removeProject(dir);
    const calls = [
      () => files.listFiles({ projectDir: dir }),
      () => files.readFile({ projectDir: dir, path: 'src/app.txt' }),
      () => files.previewSave({ projectDir: dir, path: 'src/app.txt', text: 'x\n', baseHash: content.hash }),
      () => files.saveFile({ projectDir: dir, path: 'src/app.txt', text: 'x\n', baseHash: content.hash }),
      () => files.previewFileUndo({ projectDir: dir, saveId: saved.saveId }),
      () => files.undoFileSave({ projectDir: dir, saveId: saved.saveId }),
    ];
    for (const call of calls) await assert.rejects(call(), /请先在左侧绑定/);
  });
});

test('未改动的普通目录：读取/列举/保存/预览撤销/撤销的常规路径可用', async () => {
  await withProject(async ({ files, dir }) => {
    const list = await files.listFiles({ projectDir: dir });
    assert.deepEqual(list.entries.map(entry => [entry.path, entry.kind]), [['src', 'directory']]);
    const before = await files.readFile({ projectDir: dir, path: './src/../src/app.txt' });
    assert.equal(before.text, 'hello\n');
    const preview = await files.previewSave({ projectDir: dir, path: 'src/app.txt', text: 'edited\n', baseHash: before.hash });
    assert.equal(preview.kind, 'ready');
    const saved = await files.saveFile({ projectDir: dir, path: 'src/app.txt', text: 'edited\n', baseHash: before.hash });
    assert.equal(await readFile(join(dir, 'src', 'app.txt'), 'utf8'), 'edited\n');
    assert.equal((await files.previewFileUndo({ projectDir: dir, saveId: saved.saveId })).kind, 'ready');
    assert.equal((await files.undoFileSave({ projectDir: dir, saveId: saved.saveId })).undone, true);
    assert.equal(await readFile(join(dir, 'src', 'app.txt'), 'utf8'), 'hello\n');
  });
});

async function makeProjectInto(dir) {
  await mkdir(join(dir, 'src'), { recursive: true });
}
