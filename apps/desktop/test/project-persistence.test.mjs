import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, realpath, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { hiddenWindowEnv, visibleUi } from './visible-ui-guard.mjs';

/**
 * 项目绑定持久化回归：每次「重启」都是一次真实的 Electron 启动
 * （dist/main.cjs 主进程 → preload.cjs → 渲染层），共用同一个 userData 目录。
 * 这些测试只依赖已暴露给渲染层的桌面桥，不改产品接口。
 */
const run = promisify(execFile);
const fixture = fileURLToPath(new URL('./project-persistence-fixture.cjs', import.meta.url));
// 必须通过 require('electron') 取可执行文件路径：缺二进制时 electron 包会在此时自动补装，
// 不要绕过它直接读 node_modules/electron/path.txt。ELECTRON_OVERRIDE_DIST_PATH 语义由 electron 包保留。
const electron = (() => {
  try {
    return createRequire(import.meta.url)('electron');
  } catch (error) {
    throw new Error(
      'Electron 二进制自动补装失败，无法运行桌面端测试。请在仓库根运行 npm run install-electron --workspace @xingzhou/desktop 后重试；'
      + '仍失败时检查网络，或按 Electron 官方文档配置 npm 的 electron 镜像（electron_mirror）后重试。',
      { cause: error },
    );
  }
})();

const projectsFile = root => join(root, 'userData', 'projects.json');

/** 启动一次桌面端；step 和 payload 决定这次启动里做什么检查。 */
async function launch(root, step, payload = {}) {
  const env = { ...process.env, HOME: root, CFFIXED_USER_HOME: root, TMPDIR: root, TEMP: root, TMP: root };
  for (const name of Object.keys(env)) {
    if (name.startsWith('XINGZHOU_') || name === 'ELECTRON_RUN_AS_NODE') delete env[name];
  }
  Object.assign(env, hiddenWindowEnv);
  try {
    const { stdout } = await run(electron, [fixture, step, root, JSON.stringify(payload)], { cwd: root, env, timeout: 60_000 });
    assert.notEqual(step, 'tasks-crash', '应由 SIGKILL 结束桌面进程');
    assert(stdout.includes(`Verified project-persistence ${step}`));
  } catch (error) {
    if (step === 'tasks-crash' && error.signal === 'SIGKILL' && !error.killed) return;
    throw new Error(`${step}: ${error.message}`);
  }
}

async function withRoot(work) {
  const root = await mkdtemp(join(tmpdir(), 'xingzhou-project-persistence-'));
  try {
    return await work(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** 预置「没有绑定任何项目」的持久化文件，避免落到首次启动的默认绑定逻辑。 */
async function seedEmpty(root) {
  await mkdir(dirname(projectsFile(root)), { recursive: true });
  await writeFile(projectsFile(root), '{"version": 1, "projects": []}\n');
}

async function makeProject(root, name) {
  const dir = join(root, name);
  await mkdir(dir);
  return realpath(dir);
}

async function persisted(root) {
  return JSON.parse(await readFile(projectsFile(root), 'utf8'));
}

test(`绑定项目目录后重启仍恢复（含符号链接去重） [${visibleUi ? 'visible' : 'hidden'} window]`, async () => withRoot(async root => {
  const a = await makeProject(root, 'project-a');
  const b = await makeProject(root, 'project-b');
  await seedEmpty(root);
  const alias = join(root, 'alias-b');
  await symlink(b, alias, 'dir');

  await launch(root, 'bind', { expected: [], after: [a], selections: [a] });
  let saved = await persisted(root);
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.projects, [a]);

  // 第二次启动：绑定 B 的符号链接，再绑定 A（已绑定，不应重复）。
  await launch(root, 'bind', { expected: [a], after: [a, b], selections: [alias, a] });
  assert.deepEqual((await persisted(root)).projects, [a, b], '符号链接按真实目录去重，重复绑定不新增条目');

  // 第三次启动：不做任何操作，两个项目都从磁盘恢复并在侧栏可见。
  await launch(root, 'restore', { expected: [a, b] });
  assert.deepEqual((await persisted(root)).projects, [a, b], '只恢复不改写持久化文件');
}));

test(`解绑项目后重启不再恢复 [${visibleUi ? 'visible' : 'hidden'} window]`, async () => withRoot(async root => {
  const a = await makeProject(root, 'project-a');
  const b = await makeProject(root, 'project-b');
  await seedEmpty(root);
  await launch(root, 'bind', { expected: [], after: [a, b], selections: [a, b] });

  await launch(root, 'unbind', { expected: [a, b] });
  assert.deepEqual((await persisted(root)).projects, [b]);

  await launch(root, 'restore', { expected: [b] });
  // 再解绑最后一个项目。
  await launch(root, 'unbind', { expected: [b] });
  assert.deepEqual((await persisted(root)).projects, []);
  await launch(root, 'restore', { expected: [] });
}));

test(`首次启动（无持久化文件）绑定默认项目并落盘，重启后恢复 [${visibleUi ? 'visible' : 'hidden'} window]`, async () => withRoot(async root => {
  await launch(root, 'restore-default', {});
  const saved = await persisted(root);
  assert.equal(saved.version, 1);
  assert(Array.isArray(saved.projects) && saved.projects.length > 0, '首次启动写入了默认项目');
  await launch(root, 'restore', { expected: saved.projects });
  assert.deepEqual(await persisted(root), saved, '重启只恢复，不改写');
}));

test(`持久化文件含失效或重复目录时启动安全处理 [${visibleUi ? 'visible' : 'hidden'} window]`, async () => withRoot(async root => {
  const a = await makeProject(root, 'project-a');
  const b = await makeProject(root, 'project-b');
  const alias = join(root, 'alias-a');
  await symlink(a, alias, 'dir');
  const dangling = join(root, 'dangling');
  await symlink(join(root, 'gone'), dangling, 'dir');
  const plainFile = join(root, 'plain-file');
  await writeFile(plainFile, 'not a directory');
  await mkdir(dirname(projectsFile(root)), { recursive: true });
  await writeFile(projectsFile(root), `${JSON.stringify({ version: 1, projects: [
    join(root, 'deleted-project'), dangling, plainFile, a, alias, a, '/demo/xingzhou-agent',
  ] }, null, 2)}\n`);
  // 上次落盘中断遗留的临时文件不应影响启动。
  await writeFile(`${projectsFile(root)}.tmp`, '{"version":1,"projects":["/stale');

  await launch(root, 'restore', { expected: [a] });
  // 恢复阶段只跳过坏条目，不改写文件；直到下一次绑定才整体重写。
  assert.equal((await persisted(root)).projects.length, 7, '启动恢复不改写持久化文件');

  await launch(root, 'bind', { expected: [a], after: [a, b], selections: [b] });
  const saved = await persisted(root);
  assert.deepEqual(saved.projects, [a, b], '失效、重复和演示保留目录在下次落盘时被清理');
  await assert.rejects(access(`${projectsFile(root)}.tmp`), '临时文件已被原子替换');
  await launch(root, 'restore', { expected: [a, b] });
}));

test(`持久化 JSON 损坏或结构错误时桌面仍可启动 [${visibleUi ? 'visible' : 'hidden'} window]`, async t => {
  const cases = {
    '截断的 JSON': '{"version": 1, "projects": ["/tmp/pro',
    '非 JSON 文本': '\u0000\u0000 not json at all',
    '顶层不是对象': '["/tmp/project-a"]',
    'projects 不是数组': '{"version": 1, "projects": {"/tmp/project-a": true}}',
    'projects 含非字符串': '{"version": 1, "projects": [null, 7, "", {"dir": "/tmp/project-a"}]}',
    '空文件': '',
  };
  for (const [name, content] of Object.entries(cases)) {
    await t.test(name, async () => withRoot(async root => {
      const a = await makeProject(root, 'project-a');
      await mkdir(dirname(projectsFile(root)), { recursive: true });
      await writeFile(projectsFile(root), content);
      // 启动不崩溃：主进程、preload 和渲染层都就绪，项目列表为空。
      await launch(root, 'corrupt', { expected: [] });
      assert.equal(await readFile(projectsFile(root), 'utf8'), content, '损坏的文件在恢复阶段保持原样');
      // 桌面仍可用：可以重新绑定项目，并覆盖为合法的持久化文件。
      await launch(root, 'bind', { expected: [], after: [a], selections: [a] });
      assert.deepEqual(await persisted(root), { version: 1, projects: [a] });
      await launch(root, 'restore', { expected: [a] });
    }));
  }
});

test(`真实任务重启保留结果，强制退出后恢复中断 [${visibleUi ? 'visible' : 'hidden'} window]`, async () => withRoot(async root => {
  const project = await makeProject(root, 'task-project');
  await seedEmpty(root);
  const binding = JSON.stringify({ version: 1, projects: [project] });
  await writeFile(projectsFile(root), binding);
  await writeFile(join(project, 'target.mjs'), 'export const value = 0;\n');
  const payload = { expected: [project] };

  await launch(root, 'tasks-save', payload);
  await launch(root, 'tasks-crash', payload);
  await launch(root, 'tasks-restore', payload);
  await launch(root, 'tasks-restore', payload);
  assert.equal(await readFile(projectsFile(root), 'utf8'), binding);
}));

test(`任务完成、退出、重启后通过界面预览和撤销 [${visibleUi ? 'visible' : 'hidden'} window]`, async () => withRoot(async root => {
  const project = await makeProject(root, 'task-project');
  await seedEmpty(root);
  await writeFile(projectsFile(root), JSON.stringify({ version: 1, projects: [project] }));
  await writeFile(join(project, 'target.mjs'), 'export const value = 0;\n');
  const payload = { expected: [project] };

  await launch(root, 'tasks-save', payload);
  const { id } = JSON.parse(await readFile(join(root, 'completed.json'), 'utf8'));
  const manifest = join(root, 'userData', 'task-journals', id, 'journal.json');
  const before = await readFile(manifest, 'utf8');
  assert(!before.includes('local-fixture'));
  await launch(root, 'tasks-undo', payload);
  assert.equal(JSON.parse(await readFile(manifest, 'utf8')).entries[0].state, 'undone');
  await launch(root, 'tasks-undone', payload);
}));

test(`会话离开项目后重启，仍可重新加入并撤销原项目改动 [${visibleUi ? 'visible' : 'hidden'} window]`, async () => withRoot(async root => {
  const project = await makeProject(root, 'task-project');
  await seedEmpty(root);
  await writeFile(projectsFile(root), JSON.stringify({ version: 1, projects: [project] }));
  await writeFile(join(project, 'target.mjs'), 'export const value = 0;\n');
  await launch(root, 'tasks-context-save', { expected: [project] });
  await launch(root, 'tasks-context-restore', { expected: [project] });
}));

test(`SQLite 损坏时在窗口中显示错误，保留原文件 [${visibleUi ? 'visible' : 'hidden'} window]`, async () => withRoot(async root => {
  const dir = await makeProject(root, 'task-project');
  await seedEmpty(root);
  await writeFile(projectsFile(root), JSON.stringify({ version: 1, projects: [dir] }));
  const sqlite = join(root, 'userData', 'tasks.sqlite');
  const original = Buffer.from('invalid sqlite bytes');
  await writeFile(sqlite, original);
  await launch(root, 'tasks-corrupt', { expected: [dir] });
  assert.deepEqual(await readFile(sqlite), original);
}));
