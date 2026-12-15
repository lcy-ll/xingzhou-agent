const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

if (!process.versions.electron) {
  const { test } = require('node:test');
  test('TaskSession replay can be disabled without disabling streamed events or the run result', async () => {
    const { ScriptedModelAdapter, startTask } = await import('@xingzhou/engine');
    const root = await fs.mkdtemp(join(tmpdir(), 'xingzhou-session-'));
    try {
      for (const options of [{}, { retainEvents: false }]) {
        const streamed = [];
        const session = startTask({
          ...options, projectDir: root, artifactsDir: join(root, 'artifacts'), prompt: 'local fixture',
          model: new ScriptedModelAdapter([{ text: 'done' }]), onEvent: event => streamed.push(event),
        });
        const result = await session.done;
        assert.equal(result.task.status, 'completed');
        assert.equal(streamed.at(-1).type, 'terminal');
        assert.deepEqual(result.events, streamed);
        assert.deepEqual(session.getEvents(), options.retainEvents === false ? [] : streamed);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('bounded task history, cursors, undo and renderer cleanup [hidden window]', async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'xingzhou-history-')));
    try {
      const env = { ...process.env, HOME: root, CFFIXED_USER_HOME: root, TMPDIR: root, TEMP: root, TMP: root };
      for (const name of Object.keys(env)) {
        if (name.startsWith('XINGZHOU_') || name === 'ELECTRON_RUN_AS_NODE') delete env[name];
      }
      env.XINGZHOU_TEST_HIDDEN = '1';
      const { stdout } = await promisify(execFile)(require('electron'), [__filename, root], {
        cwd: root, env, timeout: 30_000,
      });
      assert.match(stdout, /Verified bounded desktop history/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
} else {
  verifyDesktop().catch(error => {
    console.error(error);
    require('electron').app.exit(1);
  });
}

async function until(label, predicate) {
  for (let attempts = 0; attempts < 160; attempts++) {
    const result = await predicate();
    if (result) return result;
    await delay(35);
  }
  throw new Error(`Timed out: ${label}`);
}

async function verifyDesktop() {
  const { app, ipcMain } = require('electron');
  assert.equal(process.env.XINGZHOU_TEST_HIDDEN, '1');
  assert.equal(process.env.XINGZHOU_VISIBLE_UI, undefined);
  const root = process.argv.at(-1);
  for (const name of ['userData', 'sessionData', 'logs', 'crashDumps']) {
    await fs.mkdir(join(root, name));
    app.setPath(name, join(root, name));
  }
  app.commandLine.appendSwitch('use-mock-keychain');
  const projects = ['a', 'b', 'c', 'd'].map(name => join(root, name));
  const [a, b, c, d] = projects;
  const seed = 'export const seed = 0;\n';
  for (const dir of projects) {
    await fs.mkdir(dir);
    await fs.writeFile(join(dir, 'target.mjs'), seed);
  }
  await fs.writeFile(join(root, 'userData', 'projects.json'), JSON.stringify({ version: 1, projects }));

  let heldStream;
  const server = createServer(async (request, response) => {
    try {
      let body = '';
      for await (const chunk of request) body += chunk;
      const { messages } = JSON.parse(body);
      const { content: prompt } = messages.find(message => message.role === 'user');
      response.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      const send = (delta, finish_reason = null) => response.write(
        `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`,
      );
      if (prompt === 'hold-a') {
        heldStream = send;
        return;
      }
      if (prompt === 'edit-b' && !messages.some(message => message.role === 'tool')) {
        const args = { path: 'target.mjs', oldString: seed.trim(), newString: 'export const seed = 42;' };
        send({ tool_calls: [{ index: 0, id: 'edit', function: { name: 'edit_file', arguments: JSON.stringify(args) } }] }, 'tool_calls');
      } else {
        send({ content: `finished ${prompt}` }, 'stop');
      }
      response.end('data: [DONE]\n\n');
    } catch (error) {
      console.error(error);
      app.exit(1);
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  Object.assign(process.env, {
    XINGZHOU_MODEL_NAME: 'history-fixture',
    XINGZHOU_MODEL_API_KEY: 'local-fixture',
    XINGZHOU_MODEL_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
    XINGZHOU_DESKTOP_CONCURRENCY: '3',
    XINGZHOU_DESKTOP_CHECK_JS: 'target.mjs',
    XINGZHOU_DESKTOP_TASK_HISTORY_LIMIT: '1',
    XINGZHOU_DESKTOP_TASK_EVENT_LIMIT: '2',
  });

  const calls = [];
  let holdEventsFor;
  let delayedEvents;
  const originalHandle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, handler) => originalHandle(channel, async (event, request) => {
    if (channel === 'tasks:events' || channel === 'tasks:diff') calls.push({ channel, ...request });
    const result = await handler(event, request);
    if (channel === 'tasks:events' && request.limit === 100 && request.taskId === holdEventsFor) {
      holdEventsFor = undefined;
      await new Promise(resolve => { delayedEvents = resolve; });
    }
    return result;
  });

  const created = once(app, 'browser-window-created');
  require('../dist/main.cjs');
  const [, window] = await created;
  if (window.isVisible()) {
    window.hide();
    throw new Error('隐藏窗口模式失效');
  }
  const script = source => window.webContents.executeJavaScript(source);
  const invoke = (method, request) => script(`window.desktopTasks[${JSON.stringify(method)}](${JSON.stringify(request)})`);
  const start = async (projectDir, prompt) => (await invoke('startTask', { projectDir, prompt })).task;
  const list = async () => (await invoke('listTasks', {})).tasks.filter(task => task.id.startsWith('task_'));
  const events = (taskId, afterSeq = 0, limit) => invoke('getEvents', { taskId, afterSeq, limit });
  const terminal = taskId => until('terminal', async () => (await events(taskId)).events.find(event => event.type === 'terminal'));
  const click = (selector, label) => script(`(() => {
    const button = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find(item => item.firstChild?.textContent.trim() === ${JSON.stringify(label)});
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`);
  const open = label => until(`open ${label}`, () => click('.task-list button', label));
  const pollCount = taskId => calls.filter(call => call.channel === 'tasks:events' && call.taskId === taskId && call.limit === 100).length;
  const diffCount = taskId => calls.filter(call => call.channel === 'tasks:diff' && call.taskId === taskId).length;

  await until('renderer initialized', () => script('Boolean(document.querySelector(".projects button"))'));
  const running = await start(a, 'hold-a');
  await until('local model request', () => heldStream);
  const first = await events(running.id, 0, 1);
  assert.deepEqual(first.events.map(event => event.seq), [1]);
  assert.equal(first.firstAvailableSeq, 1);
  assert.equal(first.nextSeq, 1);
  assert.equal(first.hasMore, true);
  const second = await events(running.id, first.nextSeq, 1);
  assert.deepEqual(second.events.map(event => event.seq), [2]);
  assert.equal(second.nextSeq, 2);
  assert.equal(second.hasMore, false);
  await until('initial renderer log', () => click('.tabs button', '日志'));
  await until('renderer reached sequence 2', () => calls.some(call => call.taskId === running.id && call.limit === 100 && call.afterSeq === 2));

  for (let index = 1; index <= 5; index++) heldStream({ content: `chunk-${index};` });
  const tail = await until('trimmed running tail', async () => {
    const page = await events(running.id, 2, 1);
    return page.firstAvailableSeq === 6 && page;
  });
  assert.deepEqual(tail.events.map(event => event.seq), [6]);
  assert.equal(tail.nextSeq, 6);
  assert.equal(tail.hasMore, true);
  const last = await events(running.id, tail.nextSeq, 1);
  assert.deepEqual(last.events.map(event => event.seq), [7]);
  assert.equal(last.hasMore, false);
  const caughtUp = await events(running.id, last.nextSeq);
  assert.deepEqual(caughtUp.events, []);
  assert.equal(caughtUp.nextSeq, 7);
  assert.equal(caughtUp.firstAvailableSeq, 6);
  assert.equal((await events(running.id, 99)).nextSeq, 99);
  await assert.rejects(events(running.id, 0, 0), /分页上限/);
  await until('renderer dropped expired events', () => script(`(() => {
    const entries = [...document.querySelectorAll('.log li')].map(row => row.textContent);
    return entries.length === 2 && entries[0].includes('chunk-4') && entries[1].includes('chunk-5')
      && document.querySelector('.review [role=status]')?.textContent.includes('早期事件已裁剪');
  })()`));
  await until('full assistant reply remains visible after event trimming', () => script(
    "document.querySelector('.thread .bubble.assistant')?.textContent === 'chunk-1;chunk-2;chunk-3;chunk-4;chunk-5;'",
  ));

  await open('hold-a');
  const queued = await start(a, 'queued-a');
  assert.equal(queued.status, 'queued');
  const edited = await start(b, 'edit-b');
  assert.equal((await terminal(edited.id)).data.status, 'completed');
  const editHistory = await events(edited.id);
  assert.deepEqual(editHistory.events.map(event => event.type), ['status', 'terminal']);
  assert.deepEqual((await list()).map(task => task.id), [edited.id, queued.id, running.id]);

  holdEventsFor = running.id;
  await until('old detail response in flight', () => delayedEvents);
  await open('edit-b');
  delayedEvents();
  const stoppedPolls = pollCount(running.id);
  await until('retained diff visible after switch', () => script(`
    document.querySelector('h1')?.textContent === 'edit-b'
      && document.querySelector('.review .diff')?.textContent.includes('seed = 42')
      && document.querySelector('.thread .bubble.assistant')?.textContent === 'finished edit-b'
      && !document.querySelector('.thread')?.textContent.includes('chunk-5')
  `));
  assert(await click('.tabs button', '检查'));
  await until('check available outside event window', () => script(
    "document.querySelector('.checks')?.textContent.includes('语法检查')",
  ));
  const readDiffs = diffCount(edited.id);
  const idlePolls = pollCount(edited.id);
  await until('idle polls continued', () => pollCount(edited.id) >= idlePolls + 3);
  assert.equal(diffCount(edited.id), readDiffs, 'idle polls must not resend the diff');
  assert.equal(pollCount(running.id), stoppedPolls, 'previous detail must stop polling');

  const originalOpen = fs.open;
  let releaseUndo;
  let backup;
  fs.open = async (path, ...args) => {
    if (!backup && typeof path === 'string' && path.startsWith(join(root, 'userData', 'task-journals', edited.id, 'before-'))) {
      backup = path;
      await new Promise(resolve => { releaseUndo = resolve; });
    }
    return originalOpen(path, ...args);
  };
  const undo = invoke('undoTask', { taskId: edited.id });
  // The IPC promise is awaited below after letting other tasks settle.
  void undo.catch(() => {});
  await until('undo is reading backup', () => releaseUndo);
  const originalRename = fs.rename;
  let releaseSave;
  let save;
  try {
    const superseded = await start(d, 'superseded-d');
    assert.equal((await terminal(superseded.id)).data.status, 'completed');
    const target = join(d, 'target.mjs');
    fs.rename = async (from, to) => {
      if (to === target) await new Promise(resolve => { releaseSave = resolve; });
      return originalRename(from, to);
    };
    const request = { projectDir: d, path: 'target.mjs' };
    const { hash: baseHash } = await invoke('readFile', request);
    save = invoke('saveFile', { ...request, baseHash, text: 'export const seed = 1;\n' });
    void save.catch(() => {});
    await until('manual save is about to rename', () => releaseSave);

    const newer = await start(c, 'newer-c');
    assert.equal((await terminal(newer.id)).data.status, 'completed');
    assert.deepEqual((await list()).map(task => task.id), [newer.id, edited.id, queued.id, running.id]);
    assert.equal((await invoke('getDiff', { taskId: edited.id })).files.length, 1);
    await assert.rejects(events(superseded.id), /历史保留范围/);
    releaseUndo();
    assert.deepEqual(await undo, { taskId: edited.id, undone: true });
    assert.equal(await fs.readFile(join(b, 'target.mjs'), 'utf8'), seed);
    await assert.rejects(fs.access(backup), { code: 'ENOENT' });
    await assert.rejects(events(edited.id), /历史保留范围/);
    await assert.rejects(invoke('previewUndo', { taskId: edited.id }), /历史保留范围/);
    assert.deepEqual((await list()).map(task => task.id), [newer.id, queued.id, running.id]);
    releaseSave();
    await save;
    assert.equal(await fs.readFile(target, 'utf8'), 'export const seed = 1;\n');
    await until('evicted detail falls back to composer with notice', () => script(`
      Boolean(document.querySelector('.blank') && !document.querySelector('.review .checks')
        && document.querySelector('.center [role=status]')?.textContent.includes('历史保留范围'))
    `));

    await open('newer-c');
    await until('newer terminal task', () => script("document.querySelector('.task-head-bar .status')?.textContent === '完成'"));
    assert(await click('.nav-primary button', '新聊天'));
    await until('blank chat visible', () => script('Boolean(document.querySelector(".blank"))'));
    const newestPolls = pollCount(newer.id);
    await delay(550);
    assert.equal(pollCount(newer.id), newestPolls, 'leaving task must stop detail polling');
    await open('newer-c');
    await until('detail reloaded from zero', () => pollCount(newer.id) > newestPolls);
    assert.equal(calls.filter(call => call.taskId === newer.id && call.limit === 100).at(-1).afterSeq, 0);

    assert.equal((await invoke('cancelTask', { taskId: queued.id })).task.status, 'cancelled');
    assert.equal((await invoke('cancelTask', { taskId: running.id })).task.status, 'running');
    await until('older tasks pruned after release', async () => (await list()).length === 1);
    assert.deepEqual((await list()).map(task => task.id), [newer.id], 'newest is based on creation, independent of finish order');
  } finally {
    releaseUndo();
    releaseSave?.();
    await save?.catch(() => {});
    fs.rename = originalRename;
    fs.open = originalOpen;
  }
  assert.equal(window.isVisible(), false);
  server.closeAllConnections();
  server.close();
  console.log('Verified bounded desktop history');
  app.quit();
}
