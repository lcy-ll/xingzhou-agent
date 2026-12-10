import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { visibleUi } from './visible-ui-guard.mjs';

// bundle 名「行舟」只来自 scripts/package.mjs 的 packager name 选项；可执行文件名与之一致。
const bundleName = '行舟';
const app = fileURLToPath(new URL(`../release/${bundleName}-darwin-${process.arch}/${bundleName}.app`, import.meta.url));
const executable = join(app, `Contents/MacOS/${bundleName}`);
// 应用名与 npm start 相同（@xingzhou/desktop），userData 目录因此一致。
// Electron 在 macOS 上按系统目录解析 userData，不认 HOME 和 --user-data-dir；
// CFFIXED_USER_HOME 让 CoreFoundation 把「用户目录」指到临时目录。
// 冒烟测试前后，这两个真实目录里的应用自有状态都不该有任何变化：前者是 npm start 的 userData，后者是早先打包尝试留下的。
const realUserData = [join(homedir(), 'Library', 'Application Support', '@xingzhou', 'desktop'), join(homedir(), 'Library', 'Application Support', '行舟')];

async function until(description, predicate) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = await Promise.resolve().then(predicate).catch(() => undefined);
    if (result) return result;
    await delay(100);
  }
  throw new Error(`Timed out: ${description}`);
}

// 只比对应用自己写的数据（见 src/main/index.ts、model-settings.ts、task-journals.ts 与 engine-tasks.ts）。
// 其余条目是 Electron/Chromium 自己的缓存和系统状态，会随本机其他进程（例如正在运行的 npm start）随时变化，
// 不能用来判断打包产物有没有写真实目录；它们不参与断言，变化时只打印一行诊断。
// 这是白名单：没列在这里、也不属于已知 Chromium 缓存的新条目（将来的应用自有文件，或任何来路不明的写入）照样会让测试失败。
const appStateEntries = new Set([
  'projects.json', // 项目列表；写入时的临时文件是 projects.json.tmp
  'tasks.sqlite', // 任务历史；连同 SQLite 的预写日志与共享内存文件
  'tasks.sqlite-wal',
  'tasks.sqlite-shm',
  'model-settings.json', // 模型配置；写入时的临时文件是 model-settings-<uuid>.tmp
  'task-journals', // 任务日志目录
  'task-journal.key', // 任务日志密钥
]);
const appStatePatterns = [/^projects\.json\.tmp$/, /^model-settings-[0-9a-f-]+\.tmp$/];
// 已知的 Chromium/系统易变项；按相对路径匹配（目录连同其内容）。
const chromiumCachePatterns = [
  /^Cache(\/|$)/, /^Code Cache(\/|$)/, /^GPUCache(\/|$)/, /^GPUPersistentCache(\/|$)/, /^DawnGraphiteCache(\/|$)/,
  /^DawnWebGPUCache(\/|$)/, /^GraphiteDawnCache(\/|$)/, /^Shared Dictionary(\/|$)/, /^Extension State(\/|$)/,
  /^Session Storage(\/|$)/, /^Local Storage(\/|$)/, /^blob_storage(\/|$)/, /^DIPS(-wal)?$/, /^Trust Tokens(-journal)?$/,
  /^Local State$/, /^Preferences$/, /^Network Persistent State$/, /^declarative_performance_observer\.db(-journal)?$/,
];

function isAppState(name) {
  return appStateEntries.has(name) || appStatePatterns.some(pattern => pattern.test(name));
}

// 列出 roots 下每个条目的 [相对路径, 类型, mtimeMs, 大小]（目录递归），比对用；目录本身也算，新增文件能看出来。
async function listSnapshot(dir, roots) {
  const entries = [];
  const walk = async relative => {
    const path = join(dir, relative);
    const info = await stat(path);
    entries.push([relative, info.isDirectory() ? 'd' : 'f', info.mtimeMs, info.isDirectory() ? null : info.size]);
    if (info.isDirectory()) for (const name of (await readdir(path)).sort()) await walk(join(relative, name));
  };
  for (const root of roots) await walk(root);
  return entries;
}

// own：应用自有状态（参与断言）；cache：已知 Chromium 缓存（只做诊断）；
// unknown：两边都不认识的条目，按应用自有状态处理，保证新文件不会被悄悄放过。
async function snapshot(dir) {
  try {
    const names = (await readdir(dir)).sort();
    const own = names.filter(isAppState);
    const cache = names.filter(name => !isAppState(name) && chromiumCachePatterns.some(pattern => pattern.test(name)));
    const unknown = names.filter(name => !isAppState(name) && !chromiumCachePatterns.some(pattern => pattern.test(name)));
    const [ownState, cacheState] = await Promise.all([
      listSnapshot(dir, [...own, ...unknown]).then(JSON.stringify),
      listSnapshot(dir, cache).then(JSON.stringify),
    ]);
    return { ownState, cacheState, unknown };
  } catch (error) { return { error: error.code ?? String(error) }; }
}

function diff(before, after) {
  if (before.ownState === undefined || after.ownState === undefined) return { ownChanged: JSON.stringify(before) !== JSON.stringify(after), cacheChanged: false };
  return { ownChanged: before.ownState !== after.ownState, cacheChanged: before.cacheState !== after.cacheState };
}

// 向窗口服务器查询该进程在上屏的窗口；隐藏模式下一个都不该有。
async function onScreenWindows(pid) {
  const { stdout } = await promisify(execFile)('osascript', ['-l', 'JavaScript', '-e', `
    ObjC.import('CoreGraphics');
    const windows = ObjC.castRefToObject($.CGWindowListCopyWindowInfo(
      $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID));
    const found = [];
    for (let i = 0; i < windows.count; i++) {
      const w = ObjC.deepUnwrap(windows.objectAtIndex(i));
      if (w.kCGWindowOwnerPID === ${pid}) found.push(w.kCGWindowBounds);
    }
    'XZ:' + JSON.stringify(found)`], { encoding: 'utf8' });
  // osascript 会把形如 JSON 的字符串结果再转一次，所以加前缀避免这种转换。
  assert.ok(stdout.startsWith('XZ:'), `无法查询窗口列表：${stdout}`);
  return JSON.parse(stdout.slice(3));
}

test(`打包产物 行舟.app 隐藏窗口启动与 IPC 探针 [${visibleUi ? 'visible' : 'hidden'} window]`, { skip: visibleUi ? 'XINGZHOU_VISIBLE_UI=1 时拒绝运行打包产物冒烟测试' : false }, async () => {
  assert.equal(process.platform, 'darwin');
  try { await stat(executable); } catch (error) {
    throw new Error(`找不到 ${executable}，请先运行 npm run package:mac --workspace @xingzhou/desktop。`, { cause: error });
  }
  const root = await mkdtemp(join(tmpdir(), 'xingzhou-packaged-'));
  const before = await Promise.all(realUserData.map(snapshot));
  // Electron 预编译包的签名在改名后失效，打包脚本必须重签；这里校验的是真实签名状态。
  const signature = spawnSync('codesign', ['--verify', '--deep', '--strict', app], { encoding: 'utf8' });
  assert.equal(signature.status, 0, `签名校验失败：${signature.stderr}`);
  const env = { ...process.env, HOME: root, CFFIXED_USER_HOME: root, TMPDIR: root, TEMP: root, TMP: root };
  for (const name of Object.keys(env)) {
    if (name.startsWith('XINGZHOU_') || name === 'ELECTRON_RUN_AS_NODE') delete env[name];
  }
  env.XINGZHOU_TEST_HIDDEN = '1';
  const child = spawn(executable, ['--remote-debugging-port=0', '--use-mock-keychain'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const exited = once(child, 'exit');
  try {
    const port = Number(await until('主进程报告调试端口', () => output.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)?.[1]));
    const page = await until('渲染页面出现在 CDP 列表', async () => {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return list.find(item => item.type === 'page' && item.url.startsWith('file://'));
    });
    // bundle 路径含中文，Chromium 的 file:// 地址是百分号编码的，比较前先解码。
    assert.equal(decodeURIComponent(page.url), `file://${app}/Contents/Resources/app/dist/index.html`, page.url);
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((ok, fail) => { socket.onopen = ok; socket.onerror = fail; });
    const probe = expression => new Promise((ok, fail) => {
      const onMessage = event => {
        const message = JSON.parse(event.data);
        if (message.id !== 1) return;
        socket.removeEventListener('message', onMessage);
        if (message.error || message.result?.exceptionDetails) fail(new Error(JSON.stringify(message)));
        else ok(message.result.result.value);
      };
      socket.addEventListener('message', onMessage);
      socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    });
    const state = await until('主进程 IPC getSettings 可用且渲染层已挂载', async () => {
      const value = await probe(`(async () => ({
      bridge: typeof window.desktopTasks,
      require: typeof window.require,
      settings: typeof window.desktopTasks?.getSettings === 'function' ? await window.desktopTasks.getSettings() : null,
      brand: document.body.textContent.includes('行舟'), text: document.body.textContent.slice(0, 120),
      sheets: document.styleSheets.length,
    }))()`);
      return value.settings && value.text.length > 20 ? value : undefined;
    });
    const projectDir = state.settings.projects[0]?.dir ?? root;
    const history = await probe(`window.desktopTasks.listTasks(${JSON.stringify({ projectDir })})`);
    socket.close();
    assert.deepEqual(history, { tasks: [] }, '打包版无法读取空的任务历史');
    assert.equal(state.bridge, 'object');
    assert.equal(state.require, 'undefined', '渲染进程不能拿到 require');
    assert.ok(state.brand || /项目|演示/.test(state.text), `渲染层没有渲染出应用界面：${JSON.stringify({ text: state.text, title: state.title })}`);
    assert.ok(state.sheets >= 1, '样式表没有加载');
    // 没有模型配置：主进程如实报告，不会连接任何模型服务；项目列表来自空的临时 userData。
    assert.equal(typeof state.settings.modelIssue, 'string');
    assert.equal(state.settings.concurrency, 3);
    assert.deepEqual(state.settings.allowedCommands, ['node', 'npm', 'git', 'tsc']);
    assert.equal(state.settings.commandIssue, null);
    // 空的首启 userData 下，现有逻辑只会自动补绑代码里写死的默认项目；除此之外不能出现别的项目。
    const defaultProject = { dir: '/Users/lcy/code/xingzhou-agent', name: 'xingzhou-agent' };
    assert.ok(state.settings.projects.length <= 1 && (state.settings.projects.length === 0 || state.settings.projects[0].dir === defaultProject.dir), JSON.stringify(state.settings.projects));
    const userData = join(root, 'Library', 'Application Support', '@xingzhou', 'desktop');
    const isolated = JSON.parse(await readFile(join(userData, 'projects.json'), 'utf8'));
    assert.deepEqual(isolated, { version: 1, projects: state.settings.projects.map(project => project.dir) });
    const database = await readFile(join(userData, 'tasks.sqlite'));
    assert.equal(database.subarray(0, 16).toString(), 'SQLite format 3\0');
    // 窗口创建后稍等，再向窗口服务器确认没有上屏窗口。
    await delay(500);
    assert.deepEqual(await onScreenWindows(child.pid), [], '应用有上屏窗口');
  } catch (error) {
    throw new Error(`${error.message}\n--- 应用输出 ---\n${output.slice(-4000)}`);
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    const stop = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(stop);
    await rm(root, { recursive: true, force: true });
    const after = await Promise.all(realUserData.map(snapshot));
    for (const [index, dir] of realUserData.entries()) {
      const { ownChanged, cacheChanged } = diff(before[index], after[index]);
      // 只提示不失败：缓存变化来自本机其他 Electron 实例，不是打包产物写的。
      if (cacheChanged) console.error(`提示：真实目录的 Chromium 缓存有变化，通常是本机另有开发版 Electron 在运行：${dir}`);
      assert.equal(ownChanged, false, `真实用户配置目录的应用自有状态被修改：${dir}\n前：${before[index].ownState ?? JSON.stringify(before[index])}\n后：${after[index].ownState ?? JSON.stringify(after[index])}`);
    }
  }
});
