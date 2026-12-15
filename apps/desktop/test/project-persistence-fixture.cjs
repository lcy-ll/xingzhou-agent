const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, readFile, realpath, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, dialog } = require('electron');

// argv: electron <fixture> <step> <root> <payload JSON>
const [step, root, payloadText] = process.argv.slice(-3);
const payload = JSON.parse(payloadText);
const selections = [...(payload.selections ?? [])];
let window;
let dialogCalls = 0;
const contextImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCVEAAAAASUVORK5CYII=';

async function until(description, predicate) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await delay(40);
  }
  const state = window ? await script(`JSON.stringify({ brand: document.querySelector('.brand span')?.textContent, nav: document.querySelector('.projects')?.outerHTML, body: document.body.innerText.slice(0, 400) })`).catch(error => String(error)) : 'no window';
  throw new Error(`Timed out: ${description} :: ${state}`);
}

function script(source) { return window.webContents.executeJavaScript(source); }
function invoke(method, request) {
  return script(`window.desktopTasks[${JSON.stringify(method)}](${JSON.stringify(request) ?? ''})`);
}

async function click(label, selector = '.projects button') {
  return script(`(() => {
    const node = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find(item => item.textContent.trim() === ${JSON.stringify(label)} || item.getAttribute('aria-label') === ${JSON.stringify(label)});
    if (!node || node.disabled) return false;
    node.click();
    return true;
  })()`);
}

/** 真实链路：主进程 getSettings + preload 桥 + 渲染层侧栏/标题栏 三者要一致。 */
async function expectProjects(expected, activeIndex = 0) {
  const settings = await invoke('getSettings');
  assert.deepEqual(settings.projects.map(item => item.dir), expected, '主进程恢复的项目列表');
  assert.equal(typeof settings.concurrency, 'number');
  await until('renderer shows restored projects', () => script(`(() => {
    const labels = [...document.querySelectorAll('.projects .project-button')].map(item => item.textContent.trim());
    const names = ${JSON.stringify(settings.projects.map(item => item.name))};
    return JSON.stringify(labels) === JSON.stringify(names)
      && document.querySelector('.brand span').textContent === ${JSON.stringify(expected[activeIndex] ?? '尚未选择真实目录')};
  })()`));
  const pressed = await script(`[...document.querySelectorAll('.projects .project-button')].map(item => item.getAttribute('aria-pressed'))`);
  assert.deepEqual(pressed, expected.map((_, index) => index === activeIndex ? 'true' : 'false'), '当前项目与预期一致');
  assert.equal(await script('typeof window.require'), 'undefined');
  return settings;
}

async function taskModel() {
  let calls = 0;
  let waiting = false;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    calls++;
    const { messages } = JSON.parse(body);
    const latest = messages.findLast(message => message.role === 'user').content;
    const prompt = Array.isArray(latest) ? latest.find(part => part.type === 'text')?.text : latest;
    if (prompt === 'context-start') assert.equal(latest.find(part => part.type === 'image_url').image_url.url, contextImage);
    if (prompt === 'context-resume') assert.doesNotMatch(JSON.stringify(messages), /ds_safety|内部分类/);
    const hadTool = messages.some(message => message.role === 'tool');
    response.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
    const send = (delta, finish_reason) => response.write(
      `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`,
    );
    if (prompt === 'crash-edit' && hadTool) {
      waiting = true;
      return;
    }
    if ((prompt === 'crash-edit' || prompt === 'completed-edit') && !hadTool) {
      const args = {
        path: 'target.mjs',
        oldString: prompt === 'crash-edit' ? 'value = 1' : 'value = 0',
        newString: prompt === 'crash-edit' ? 'value = 2' : 'value = 1',
      };
      send({ tool_calls: [{ index: 0, id: 'edit', function: { name: 'edit_file', arguments: JSON.stringify(args) } }] }, 'tool_calls');
    } else {
      send({ content: 'fixture finished' }, 'stop');
    }
    response.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  Object.assign(process.env, {
    XINGZHOU_MODEL_NAME: 'task-persistence-fixture',
    XINGZHOU_MODEL_API_KEY: 'local-fixture',
    XINGZHOU_MODEL_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
    XINGZHOU_DESKTOP_CHECK_JS: 'target.mjs',
    XINGZHOU_DESKTOP_TASK_EVENT_LIMIT: step === 'tasks-save' ? '2' : '3',
  });
  return {
    get calls() { return calls; },
    get waiting() { return waiting; },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function verifyTasks(model) {
  const [projectDir] = payload.expected;
  const target = join(projectDir, 'target.mjs');
  const state = name => join(root, `${name}.json`);
  const diskState = async name => JSON.parse(await readFile(state(name), 'utf8'));
  const start = async prompt => (await invoke('startTask', { projectDir, prompt })).task;
  const history = (taskId, afterSeq = 0) => invoke('getEvents', { taskId, afterSeq });
  const result = taskId => invoke('getDiff', { taskId });
  const list = async () => (await invoke('listTasks', { projectDir })).tasks;
  await expectProjects(payload.expected);

  if (step === 'tasks-context-save' || step === 'tasks-context-restore') {
    const findChat = async () => (await invoke('listTasks', {})).tasks.find(task => task.prompt === 'context-start');
    const finished = () => until('conversation completed', async () => (await findChat())?.status === 'completed');
    if (step === 'tasks-context-save') {
      const { task } = await invoke('startChat', { prompt: 'context-start', images: [contextImage] });
      await finished();
      await invoke('setConversationProject', { taskId: task.id, projectDir });
      await invoke('replyToTask', { taskId: task.id, message: 'completed-edit', expectedProjectDir: projectDir });
      await finished();
      assert.equal((await invoke('previewUndo', { taskId: task.id })).kind, 'ready');
      await invoke('setConversationProject', { taskId: task.id, projectDir: null });
      // 模拟旧版把供应方附加块同时写入正文、日志及模型上下文。
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(join(app.getPath('userData'), 'tasks.sqlite'));
      const legacyText = 'fixture finished<ds_safety>[判定]内部分类</ds_safety>Safe';
      try {
        const { events } = await invoke('getTranscript', { taskId: task.id, afterSeq: 0 });
        const firstReply = events.find(event => event.type === 'text_delta');
        for (const table of ['task_events', 'task_transcript']) {
          db.prepare(`UPDATE ${table} SET event = json_set(event, '$.data.text', ?) WHERE task_id = ? AND seq = ?`)
            .run(legacyText, task.id, firstReply.seq);
        }
        db.prepare("UPDATE tasks SET snapshot = json_set(snapshot, '$.conversation[1].content', ?) WHERE id = ?").run(legacyText, task.id);
      } finally {
        db.close();
      }
    } else {
      const task = await findChat();
      assert.equal(task?.projectDir, '');
      assert.deepEqual(await invoke('getChatImages', { taskId: task.id, ids: task.promptImageIds }),
        { [task.promptImageIds[0]]: contextImage });
      const { events } = await invoke('getTranscript', { taskId: task.id, afterSeq: 0 });
      assert(events.some(event => event.type === 'user_message' && event.data.text === 'completed-edit'));
      await until('reopen old conversation', () => click('context-start', '.recent .task-list button'));
      await until('old response renders without provider metadata', () => script(
        "document.querySelector('.thread .bubble.assistant')?.textContent === 'fixture finished'",
      ));
      await invoke('replyToTask', { taskId: task.id, message: 'context-resume', expectedProjectDir: '' });
      await finished();
      assert.deepEqual((await result(task.id)).files, []);
      await invoke('setConversationProject', { taskId: task.id, projectDir });
      assert.equal((await findChat()).id, task.id);
      assert.equal((await result(task.id)).checks[0].data.passed, true);
      assert.equal((await invoke('previewUndo', { taskId: task.id })).kind, 'ready');
      assert.equal((await invoke('undoTask', { taskId: task.id })).undone, true);
      assert.equal(await readFile(target, 'utf8'), 'export const value = 0;\n');
    }
    return;
  }
  if (step === 'tasks-save') {
    const task = await start('completed-edit');
    const page = await until('completed task', async () => {
      const page = await history(task.id);
      return page.events.at(-1)?.type === 'terminal' && page;
    });
    assert.equal(page.events.at(-1).data.status, 'completed');
    assert(page.firstAvailableSeq > 1);
    const diff = await result(task.id);
    assert.match(diff.files[0].diff, /\+export const value = 1;/);
    assert.equal(diff.checks[0].data.passed, true);
    assert(diff.checks[0].seq < page.firstAvailableSeq);
    assert.equal((await invoke('previewUndo', { taskId: task.id })).kind, 'ready');
    await writeFile(state('completed'), JSON.stringify({ id: task.id, page, diff }));
    return;
  }
  if (step === 'tasks-corrupt') {
    await assert.rejects(list(), /任务数据库不可用/);
    await assert.rejects(start('must not start'), /任务数据库不可用/);
    await until('renderer shows database failure', () => script(
      "[...document.querySelectorAll('[role=alert]')].some(el => el.textContent.includes('任务数据库不可用'))",
    ));
    assert.equal(model.calls, 0);
    return;
  }

  const completed = await diskState('completed');
  const request = { taskId: completed.id };
  if (step === 'tasks-undone') {
    assert.deepEqual(await history(completed.id), { ...completed.page, resultRevision: completed.page.resultRevision + 1 });
    assert.match((await invoke('previewUndo', request)).reason, /已撤销/);
    assert.equal((await invoke('undoTask', request)).undone, false);
    assert.deepEqual((await result(completed.id)).files, []);
    assert.equal(await readFile(target, 'utf8'), 'export const value = 0;\n');
    assert.equal(model.calls, 0);
    return;
  }
  assert.deepEqual(await history(completed.id), completed.page);
  assert.deepEqual(await result(completed.id), completed.diff);
  if (step === 'tasks-undo') {
    await until('select completed task', () => script(`(() => {
      const button = [...document.querySelectorAll('.task-list button')].find(el => el.textContent.includes('completed-edit'));
      if (!button) return false;
      button.click();
      return true;
    })()`));
    await until('open undo dialog', () => script(`(() => {
      const button = [...document.querySelectorAll('.review button')].find(el => el.textContent === '撤销改动');
      if (!button || button.disabled) return false;
      button.click();
      return true;
    })()`));
    await until('reverse diff shows original content', () => script(
      "document.querySelector('dialog[open] .diff')?.textContent.includes('+export const value = 0;')",
    ));
    assert.equal(await readFile(target, 'utf8'), 'export const value = 1;\n');
    assert.equal(await script(`(() => {
      const button = document.querySelector('dialog[open] button.primary');
      if (!button || button.disabled || button.textContent !== '确认撤销') return false;
      button.click();
      return true;
    })()`), true);
    await until('renderer confirms undo', () => script("document.querySelector('.review [role=status]')?.textContent.includes('已撤销')"));
    assert.equal(await readFile(target, 'utf8'), 'export const value = 0;\n');
    assert.deepEqual((await result(completed.id)).files, []);
    assert.equal(model.calls, 0);
    return;
  }

  const preview = await invoke('previewUndo', request);
  assert.equal(preview.kind, step === 'tasks-crash' ? 'ready' : 'conflict');
  if (step === 'tasks-crash') {
    assert.equal(await readFile(target, 'utf8'), 'export const value = 1;\n');
    const active = await start('crash-edit');
    await until('model held after a file write', () => model.waiting);
    const pending = await start('must not start');
    assert.equal(active.status, 'running');
    assert.equal(pending.status, 'queued');
    assert.equal(await readFile(target, 'utf8'), 'export const value = 2;\n');
    const cursor = (await history(active.id)).nextSeq;
    await writeFile(state('crash'), JSON.stringify({ active: active.id, pending: pending.id, cursor }));
    // Kill the desktop process without before-quit, cancellation or closing SQLite.
    process.kill(process.pid, 'SIGKILL');
    return;
  }

  const { active, pending, cursor } = await diskState('crash');
  assert.deepEqual((await list()).map(task => [task.id, task.status]), [
    [pending, 'interrupted'], [active, 'interrupted'], [completed.id, 'completed'],
  ]);
  const replay = await history(active, cursor);
  assert.deepEqual(replay.events.map(event => [event.seq, event.type]), [
    [cursor + 1, 'status'], [cursor + 2, 'terminal'],
  ]);
  const retained = await history(active);
  assert.equal(retained.firstAvailableSeq, cursor);
  assert.equal(retained.events[0].seq, cursor);
  assert.match(replay.events.at(-1).data.error, /已中断.*不会自动重跑/);
  assert.equal((await history(pending)).nextSeq, 3);
  assert.equal((await invoke('previewUndo', { taskId: active })).kind, 'ready');
  assert.equal((await invoke('undoTask', request)).undone, false);
  await until('interrupted task view', () => script(`(() => {
    const button = [...document.querySelectorAll('.task-list button')].find(el => el.textContent.includes('crash-edit'));
    if (!button) return false;
    button.click();
    return true;
  })()`));
  await until('renderer shows interruption', () => script(
    "document.querySelector('.task-head-bar .status')?.textContent === '中断' && document.body.innerText.includes('不会自动重跑')",
  ));
  assert.equal(await readFile(target, 'utf8'), 'export const value = 2;\n');
  assert.equal(model.calls, 0);
}

async function main() {
  for (const name of ['userData', 'sessionData', 'logs', 'crashDumps']) {
    await mkdir(join(root, name), { recursive: true });
    app.setPath(name, join(root, name));
  }
  assert.equal(await realpath(app.getPath('userData')), await realpath(join(root, 'userData')));
  app.commandLine.appendSwitch('use-mock-keychain');
  const hiddenWindow = process.env.XINGZHOU_TEST_HIDDEN;
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('XINGZHOU_') || name === 'ELECTRON_RUN_AS_NODE') delete process.env[name];
  }
  // 隐藏窗口开关不属于被测配置，清理环境后单独恢复。
  if (hiddenWindow) process.env.XINGZHOU_TEST_HIDDEN = hiddenWindow;
  // 每弹一次选择框都记数：用来确认渲染层确实发起了这次选择（包括重复选择已绑定的目录）。
  dialog.showOpenDialog = async () => { dialogCalls += 1; return { canceled: !selections.length, filePaths: selections.splice(0, 1) }; };
  const model = step.startsWith('tasks-') ? await taskModel() : undefined;
  const created = once(app, 'browser-window-created');
  require('../dist/main.cjs');
  [, window] = await created;
  if (process.env.XINGZHOU_TEST_HIDDEN === '1' && window.isVisible()) {
    window.hide();
    throw new Error('隐藏窗口模式失效：测试窗口被显示出来。');
  }
  if (process.env.XINGZHOU_TEST_HIDDEN === '1') {
    window.on('show', () => {
      window.hide();
      console.error('测试窗口在运行期间被显示。');
      app.exit(1);
    });
  }
  await until('isolated renderer bridge', () => script('Boolean(window.desktopTasks)'));
  await until('settings loaded', () => invoke('getSettings'));

  if (model) {
    await verifyTasks(model);
    model.close();
  } else if (step === 'restore' || step === 'corrupt' || step === 'restore-default') {
    // 什么都不做：只验证启动时读取持久化文件后的状态。
    if (step === 'restore-default') {
      // 首次启动：主进程补绑的默认项目必须经过 preload 桥反映到渲染层。
      const settings = await invoke('getSettings');
      assert(settings.projects.length > 0, '首次启动绑定了默认项目');
      await expectProjects(settings.projects.map(item => item.dir));
    } else await expectProjects(payload.expected);
  } else if (step === 'bind') {
    await expectProjects(payload.expected);
    // selections 里的每一项都要真实触发一次选择框；已绑定目录的重复选择也算一次。
    assert.equal(selections.length, payload.selections.length, '测试传入的选择列表必须完整');
    for (const [index, dir] of payload.selections.entries()) {
      const count = (await invoke('getSettings')).projects.map(item => item.dir);
      const calls = dialogCalls;
      await until('choose project through the sidebar', () => click('选择项目目录'));
      await until(`directory chooser opened for ${dir}`, () => dialogCalls > calls);
      // 渲染层在 run() 期间禁用「选择项目目录」，重新可用即表示这次选择已处理完。
      await until('directory chooser enabled again', () => script("document.querySelector('.project-add')?.disabled === false"));
      await delay(100);
      const after = (await invoke('getSettings')).projects.map(item => item.dir);
      if (count.includes(await realpath(dir))) {
        assert.deepEqual(after, count, `重复选择已绑定的目录不新增条目：${dir}`);
      } else {
        assert.equal(after.length, count.length + 1, `新目录只新增一个条目：${dir}`);
      }
    }
    // 渲染层总是切换到本次选择的项目（即使它早已绑定），按真实路径找到它的位置。
    const last = payload.selections.at(-1);
    const settings = await expectProjects(payload.after, payload.after.indexOf(await realpath(last)));
    void settings;
    if (last) {
      // 新绑定的项目（符号链接已解析为真实目录）成为当前项目。
      assert.equal(await script(`document.querySelector('.brand span').textContent`), last);
      assert.equal(await script(`document.querySelector('.projects button[aria-pressed="true"]').title`), last);
    }
  } else if (step === 'unbind') {
    await expectProjects(payload.expected);
    assert(payload.expected.length > 0, '解绑前必须有已绑定项目');
    await script(`document.querySelector('.project-button[aria-pressed=true]').dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))`);
    await until('remove current project through its menu', () => click('移除项目', '.sidebar-menu button'));
    await until('confirm removing current project', () => click('移除项目', 'dialog[open] button'));
    const remaining = await until('project removed from sidebar', async () => {
      const current = (await invoke('getSettings')).projects;
      return current.length === payload.expected.length - 1 ? current : undefined;
    });
    await delay(150);
    const after = await expectProjects(remaining.map(item => item.dir));
    assert(!after.projects.some(item => item.dir === payload.expected[0]), '解绑的项目不再出现在设置里');
    assert.equal(await readFile(join(root, 'userData', 'projects.json'), 'utf8').then(text => JSON.parse(text).projects.includes(payload.expected[0])), false, '解绑后不再落盘');
  } else {
    throw new Error(`未知步骤：${step}`);
  }
  if (process.env.XINGZHOU_TEST_HIDDEN === '1') assert.equal(window.isVisible(), false);
  console.log(`Verified project-persistence ${step}`);
  app.quit();
}

main().catch(error => { console.error(error); app.exit(1); });
