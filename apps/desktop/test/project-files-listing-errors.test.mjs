import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, chmod, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// 任务 gho_b8584bc185a8482a960dbb13b173628f：listFiles 不得把读取失败吞成空目录。
// 非 GUI 测试：只打包主进程的 project-files 模块并直接调用，不启动 Electron、不创建窗口。
// 运行：node --test test/project-files-listing-errors.test.mjs
//
// 为了确定性地覆盖“目录在列举期间消失 / EPERM / EIO”等难以稳定复现的分支，
// 这里把 node:fs/promises 换成一个薄包装：默认全部走真实实现，
// 只有测试显式设置 globalThis.__xingzhouReadDir / __xingzhouStat 时才改写行为。
const { createProjectFiles } = await (async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'xingzhou-listing-'));
  await build({
    entryPoints: [fileURLToPath(new URL('../src/main/project-files.ts', import.meta.url))],
    outfile: join(outDir, 'project-files.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    plugins: [{
      name: 'xingzhou-fs-hooks',
      setup(builder) {
        builder.onResolve({ filter: /^node:fs\/promises$/ }, args => (
          args.namespace === 'xingzhou-fs'
            ? { path: args.path, external: true }
            : { path: args.path, namespace: 'xingzhou-fs' }
        ));
        builder.onLoad({ filter: /.*/, namespace: 'xingzhou-fs' }, () => ({
          loader: 'js',
          contents: `
import * as real from 'node:fs/promises';
export * from 'node:fs/promises';
export const readdir = (...args) => (globalThis.__xingzhouReadDir
  ? globalThis.__xingzhouReadDir(...args)
  : real.readdir(...args));
export const stat = (...args) => (globalThis.__xingzhouStat
  ? globalThis.__xingzhouStat(...args)
  : real.stat(...args));
`,
        }));
      },
    }],
  });
  const module = await import(join(outDir, 'project-files.mjs'));
  await rm(outDir, { recursive: true, force: true });
  return module;
})();

const fsPromises = await import('node:fs/promises');

function errno(code, syscall = 'scandir') {
  const error = new Error(`${code}: simulated, ${syscall} '/simulated'`);
  error.code = code;
  error.syscall = syscall;
  return error;
}

async function makeProject() {
  const dir = await mkdtemp(join(tmpdir(), 'xingzhou-listing-project-'));
  await mkdir(join(dir, 'src'));
  await writeFile(join(dir, 'src', 'app.txt'), 'hello\n');
  return dir;
}

async function withProject(run) {
  const dir = await makeProject();
  // Workspace.open 会 realpath 一次（macOS 上 /var → /private/var），钩子要按真实路径匹配。
  const root = await realpath(dir);
  const files = createProjectFiles(bound => bound === dir);
  delete globalThis.__xingzhouReadDir;
  delete globalThis.__xingzhouStat;
  try {
    await run({ dir, root, files });
  } finally {
    delete globalThis.__xingzhouReadDir;
    delete globalThis.__xingzhouStat;
    await rm(dir, { recursive: true, force: true });
  }
}

/** 只对指定绝对路径改写 readdir / stat，其余路径仍走真实实现。 */
function hookPath(path, readdir, stat) {
  if (readdir) {
    globalThis.__xingzhouReadDir = (target, options) => (
      target === path ? Promise.reject(readdir) : fsPromises.readdir(target, options));
  }
  if (stat) {
    globalThis.__xingzhouStat = target => (
      target === path ? Promise.reject(stat) : fsPromises.stat(target));
  }
}

test('无权限目录：listFiles 抛出清晰错误，而不是“这个目录是空的”', async t => {
  if (process.getuid?.() === 0) return t.skip('root 会绕过目录权限位');
  await withProject(async ({ dir, files }) => {
    const locked = join(dir, 'locked');
    await mkdir(locked);
    await writeFile(join(locked, 'secret.txt'), 'secret\n');
    await chmod(locked, 0o000);
    try {
      await assert.rejects(
        files.listFiles({ projectDir: dir, dir: 'locked' }),
        error => {
          assert.match(error.message, /无法读取目录内容：locked/);
          assert.match(error.message, /权限不足/);
          assert.match(error.message, /EACCES/);
          return true;
        },
      );
      // 父目录仍可正常列举，并且看得到这个无权限子目录。
      const listing = await files.listFiles({ projectDir: dir, dir: '.' });
      assert.deepEqual(listing.entries.map(entry => entry.name), ['locked', 'src']);
    } finally {
      await chmod(locked, 0o755);
    }
  });
});

test('EPERM / EIO 等读取失败同样报错并带上 errno 码', async () => {
  await withProject(async ({ dir, root, files }) => {
    const src = join(root, 'src');
    hookPath(src, errno('EPERM'));
    await assert.rejects(files.listFiles({ projectDir: dir, dir: 'src' }), error => {
      assert.match(error.message, /无法读取目录内容：src/);
      assert.match(error.message, /权限不足/);
      assert.match(error.message, /EPERM/);
      return true;
    });

    hookPath(src, errno('EIO'));
    await assert.rejects(files.listFiles({ projectDir: dir, dir: 'src' }), error => {
      assert.match(error.message, /无法读取目录内容：src/);
      assert.match(error.message, /读取失败 EIO/);
      return true;
    });
  });
});

test('目录在列举期间消失（ENOENT）仍按空目录返回，不报错', async () => {
  await withProject(async ({ dir, root, files }) => {
    const src = join(root, 'src');
    hookPath(src, errno('ENOENT'));
    const listing = await files.listFiles({ projectDir: dir, dir: 'src' });
    assert.deepEqual(listing, { dir: 'src', entries: [], truncated: false });
  });
});

test('stat 失败：ENOENT 仍报“目录不存在”，权限类失败给出清晰错误', async () => {
  await withProject(async ({ dir, root, files }) => {
    const src = join(root, 'src');
    hookPath(src, undefined, errno('ENOENT', 'stat'));
    await assert.rejects(files.listFiles({ projectDir: dir, dir: 'src' }), /目录不存在：src/);

    hookPath(src, undefined, errno('EACCES', 'stat'));
    await assert.rejects(files.listFiles({ projectDir: dir, dir: 'src' }), error => {
      assert.match(error.message, /无法读取目录：src/);
      assert.match(error.message, /权限不足/);
      assert.match(error.message, /EACCES/);
      return true;
    });
  });
});

test('正常目录的列举结果不变', async () => {
  await withProject(async ({ dir, files }) => {
    const listing = await files.listFiles({ projectDir: dir, dir: 'src' });
    assert.deepEqual(listing, {
      dir: 'src',
      entries: [{ name: 'app.txt', path: 'src/app.txt', kind: 'file', bytes: 6 }],
      truncated: false,
    });
    await assert.rejects(files.listFiles({ projectDir: dir, dir: 'src/app.txt' }), /不是目录/);
  });
});
