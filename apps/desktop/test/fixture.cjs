const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { chmod, mkdir, writeFile, readFile, realpath, rename, symlink } = require('node:fs/promises');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, clipboard, dialog, shell } = require('electron');

const [scenario, root] = process.argv.slice(-2);
const key = 'desktop-fixture-token';
const seen = [];
const selections = [];
const seed = 'export const seed = 0;\n';
const changed = 'export const seed = 42;\n';
let server;
let window;
let copied;
let finishMetadataReply;
const webQueries = [];
const webSourceUrl = 'https://www.typescriptlang.org/docs/?from=web&lang=en';
let openedWebLink;

const shellText = 'literal; touch shell-ran';
const commandBatches = {
  'command-default': [
    ['node', { command: 'node', args: ['report.mjs', shellText], cwd: 'nested' }],
    ['npm', { command: 'npm', args: ['test'], cwd: 'nested' }],
    ['git', { command: 'git', args: ['status', '--short'] }],
    ['tsc', { command: 'tsc', args: ['--noEmit', 'types.ts'], cwd: 'nested' }],
    ['nonzero', { command: 'node', args: ['missing.mjs'] }],
    ['pwd', { command: 'pwd', cwd: 'nested' }],
    ['destructive', { command: 'git', args: ['clean', '-n'] }],
    ['remote', { command: 'git', args: ['-C', '.', 'push', '--dry-run'] }],
    ['publish', { command: 'npm', args: ['pub', '--dry-run'] }],
    ['eval', { command: 'node', args: ['--no-warnings', '-e', '1'] }],
    ['absolute', { command: 'node', args: ['--import=/outside.mjs'] }],
  ],
  'command-custom': [
    ['pwd', { command: 'pwd', cwd: 'nested' }],
    ['removed', { command: 'node', args: ['--version'] }],
    ['model-override', { command: 'node', args: ['--version'], authorization: { allowedCommands: ['node'], allowAnyCommand: true } }],
  ],
  'command-timeout': [['wait', { command: 'node', args: ['wait.mjs', 'timeout.pid'], timeoutMs: 1_500 }]],
  'command-cancel': [['wait', { command: 'node', args: ['wait.mjs', 'cancel.pid'], timeoutMs: 8_000 }]],
};

async function until(description, predicate) {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await delay(40);
  }
  throw new Error(`Timed out: ${description}`);
}

function script(source) { return window.webContents.executeJavaScript(source); }
function invoke(method, request) {
  return script(`window.desktopTasks[${JSON.stringify(method)}](${JSON.stringify(request) ?? ''})`);
}

const start = async (projectDir, prompt) => (await invoke('startTask', { projectDir, prompt })).task;
const previewUndo = taskId => invoke('previewUndo', { taskId });
const undoTask = taskId => invoke('undoTask', { taskId });
const events = (taskId, afterSeq = 0) => invoke('getEvents', { taskId, afterSeq });
const cancel = async taskId => (await invoke('cancelTask', { taskId })).task;
const terminal = taskId => until(`terminal ${taskId}`, async () => {
  const history = await events(taskId);
  return history.events.find(event => event.type === 'terminal');
});

function click(label, container = 'body') {
  return script(`(() => {
    const button = [...document.querySelectorAll(${JSON.stringify(`${container} button`)})]
      .find(item => item.textContent.trim() === ${JSON.stringify(label)} || item.getAttribute('aria-label') === ${JSON.stringify(label)});
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`);
}

function model(request, response) {
  void (async () => {
    let body = '';
    for await (const chunk of request) body += chunk;
    assert.equal(request.url, '/v1/chat/completions');
    assert.equal(request.headers.authorization, `Bearer ${key}`);
    const { model, messages, stream, tools } = JSON.parse(body);
    assert.equal(model, 'desktop-seed');
    assert.equal(stream, true);
    const userMessages = messages.filter(message => message.role === 'user').map(message => message.content);
    const latest = userMessages.at(-1);
    const prompt = Array.isArray(latest) ? latest.find(part => part.type === 'text')?.text ?? '' : latest;
    const hasToolResult = messages.some(message => message.role === 'tool');
    seen.push({ prompt, userMessages, hasToolResult, tools: (tools ?? []).map(tool => tool.function.name) });
    if (prompt === 'provider-error') {
      response.writeHead(401).end(`Rejected bearer ${key}`);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason) => response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
    if (['请联网搜索项目资料', '请查证公开资料', '请搜索失败测试'].includes(prompt)) {
      const failed = prompt === '请搜索失败测试';
      if (hasToolResult) {
        const observation = JSON.parse(messages.findLast(message => message.role === 'tool').content);
        assert.equal(messages.findLast(message => message.role === 'assistant').reasoning_content, '搜索资料');
        if (failed) {
          assert.match(observation.error, /HTTP 503/);
          send({ content: `回复 ${prompt}，搜索服务暂不可用。` }, 'stop');
        } else {
          const results = observation.output ?? observation.result;
          assert.deepEqual(results.sources, [
            { title: 'TypeScript & 文档', url: webSourceUrl, snippet: '官方开发指南' },
          ]);
          send({ content: `回复 ${prompt}，见 [TypeScript 文档](${webSourceUrl})。` }, 'stop');
        }
      } else {
        assert((tools ?? []).some(tool => tool.function.name === 'web_search'));
        send({ reasoning_content: '搜索资料', tool_calls: [
          { index: 0, id: 'web_call', function: { name: 'web_search', arguments: '{"query":' } },
        ] });
        send({ tool_calls: [{ index: 0, function: { arguments: `${JSON.stringify(failed ? '失败测试' : 'TypeScript & 文档')}` + '}' } }] }, 'tool_calls');
      }
      response.end('data: [DONE]\n\n');
      return;
    }
    if (Array.isArray(latest)) {
      send({ content: prompt ? `看到了项目图片。\n${'这里是较长的图片说明。\n'.repeat(44)}` : '看到了没有文字说明的图片。' }, 'stop');
      response.end('data: [DONE]\n\n');
      return;
    }
    if (['sidebar-start', 'sidebar-second-project', '你好，请介绍一下行舟'].includes(prompt)) {
      assert.match(messages[0].content, /只有用户明确要求使用某个姓名或昵称时才用该称呼/);
    }
    if (prompt === '你好，请介绍一下行舟') {
      assert.deepEqual(messages.filter(message => message.role === 'assistant').map(message => message.content),
        ['你好！有什么可以帮你？', 'Hello! How can I help?']);
      send({ content: `回复 ${prompt}` }, 'stop');
      response.end('data: [DONE]\n\n');
      return;
    }
    if (prompt === 'sidebar-start') {
      send({ content: '回复 sidebar-start<ds_' });
      send({ content: 'safety>[判定]内部分类' });
      finishMetadataReply = () => {
        for (const content of ['</ds_', 'safety>S', 'a', 'fe']) send({ content });
        send({}, 'stop');
        response.write('data: {"usage":{"prompt_tokens":17,"completion_tokens":12}}\n\n');
        response.end('data: [DONE]\n\n');
      };
      return;
    }
    if (prompt === 'sidebar-second-project') {
      send({ content: '回复 sidebar-second-project<ds_safety>[分类]其他</ds_safety>Safe' });
      send({ content: ' handling 是普通正文。' }, 'stop');
      response.end('data: [DONE]\n\n');
      return;
    }
    if (prompt === 'sidebar-followup') {
      assert.deepEqual(messages.filter(message => message.role === 'assistant').map(message => message.content), ['回复 sidebar-start']);
    }
    if (prompt.startsWith('sidebar-') && (!prompt.startsWith('sidebar-edit-') || hasToolResult)) {
      send({ content: `回复 ${prompt}` }, 'stop');
      response.end('data: [DONE]\n\n');
      return;
    }
    if (prompt === 'stop-running' && hasToolResult) {
      send({ content: '已落盘，等待取消。' }, null);
      return;
    }
    if (prompt.startsWith('hold-')) {
      send({ content: '保持任务运行。' }, null);
      return;
    }
    if (prompt === 'followup-extra') {
      send({ content: '收到追问，已基于上下文完成补充。' }, 'stop');
      response.end('data: [DONE]\n\n');
      return;
    }
    if (prompt === 'steer-start') {
      send({ tool_calls: [
        { index: 0, id: 'steer-in-flight', function: { name: 'run_command', arguments: JSON.stringify({ command: 'node', args: ['pause-steer.mjs'] }) } },
        { index: 1, id: 'steer-stale', function: { name: 'create_file', arguments: JSON.stringify({ path: 'stale.txt', content: '不应写入' }) } },
      ] }, 'tool_calls');
      response.end('data: [DONE]\n\n');
      return;
    }
    if (prompt === 'steer-final' && !messages.some(message => message.tool_call_id === 'steer-new')) {
      assert(messages.some(message => message.tool_call_id === 'steer-in-flight'), 'next model request sees the completed tool result');
      assert(messages.every(message => !message.tool_calls?.some(call => call.id === 'steer-stale')), 'unstarted calls do not enter context');
      send({ tool_calls: [
        { index: 0, id: 'steer-new', function: { name: 'create_file', arguments: JSON.stringify({ path: 'steered.txt', content: '已按补充指令执行' }) } },
      ] }, 'tool_calls');
      response.end('data: [DONE]\n\n');
      return;
    }
    if (hasToolResult || prompt.startsWith('next-')) {
      send({ content: '确定性模型已完成。' }, 'stop');
    } else if (Object.hasOwn(commandBatches, prompt)) {
      send({ tool_calls: commandBatches[prompt].map(([id, args], index) => ({
        index, id, function: { name: 'run_command', arguments: JSON.stringify(args) },
      })) }, 'tool_calls');
    } else {
      const paths = prompt === 'partial-undo' ? ['target.mjs', 'secondary.mjs'] : ['target.mjs'];
      send({ tool_calls: paths.map((path, index) => ({ index, id: `edit-${index}`, function: { name: 'edit_file', arguments: JSON.stringify({
        path, oldString: seed.trim(), newString: prompt === 'invalid-js' ? 'export const seed = ;' : changed.trim(),
      }) } })) }, 'tool_calls');
    }
    response.end('data: [DONE]\n\n');
  })().catch(error => {
    console.error(error);
    response.destroy();
    app.exit(1);
  });
}

async function verifyEngine() {
  const a = await realpath(join(root, 'project-a'));
  const b = await realpath(join(root, 'project-b'));
  const settings = await invoke('getSettings');
  assert.equal(settings.concurrency, 2);
  assert.equal(settings.modelIssue, null);
  assert.deepEqual(settings.projects, []);
  assert.equal(await script('typeof window.require'), 'undefined');
  await assert.rejects(invoke('startTask', { projectDir: a, prompt: 'unauthorized-directory' }), /选择项目目录/);

  await until('native chooser button', () => click('选择项目目录', '.projects'));
  await until('real project shown in sidebar', () => script(`document.querySelector('.brand span').textContent === ${JSON.stringify(a)}`));
  assert.equal((await invoke('chooseProject')).dir, a, 'symlink resolves to the selected project');
  await until('choose second project through the sidebar', () => click('选择项目目录', '.projects'));
  await until('second project shown in sidebar', () => script(`document.querySelector('.brand span').textContent === ${JSON.stringify(b)}`));
  assert.equal((await invoke('getSettings')).projects.length, 2);
  await until('switch to project A', () => click('project-a', '.projects'));

  await script(`(() => {
    const input = document.querySelector('#prompt');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'stop-running');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until('submit through the composer', () => click('发送', '.composer'));
  const first = await until('first task submitted', async () => (await invoke('listTasks', { projectDir: a })).tasks[0]);
  assert.equal(first.prompt, 'stop-running');
  await until('first task edited and streaming', () => seen.some(item => item.prompt === first.prompt && item.hasToolResult));
  const cursor = await events(first.id);
  assert.equal(cursor.events[0].data.status, 'queued');
  assert(cursor.events.some(event => event.type === 'file_changed'));
  assert.deepEqual((await events(first.id, cursor.nextSeq)).events.filter(event => event.seq <= cursor.nextSeq), []);
  assert.equal(await readFile(join(a, 'target.mjs'), 'utf8'), changed);

  const next = await start(a, 'next-in-a');
  const obsolete = await start(a, 'stop-queued');
  const parallel = await start(b, 'parallel-b');
  assert.equal(next.status, 'queued');
  assert.equal(obsolete.status, 'queued');
  assert.equal(parallel.status, 'running');
  assert.equal((await cancel(obsolete.id)).status, 'cancelled');
  assert.equal((await terminal(obsolete.id)).data.status, 'cancelled');
  assert.equal((await terminal(parallel.id)).data.status, 'completed');
  assert(!seen.some(item => item.prompt === next.prompt || item.prompt === obsolete.prompt));
  assert.equal((await invoke('listTasks', { projectDir: a })).tasks.length, 3);
  assert.equal(await readFile(join(b, 'target.mjs'), 'utf8'), changed);
  const diff = (await invoke('getDiff', { taskId: parallel.id })).files;
  assert.equal(diff[0].path, 'target.mjs');
  assert.match(diff[0].diff, /\+export const seed = 42;/);
  const check = (await events(parallel.id)).events.find(event => event.type === 'check_result');
  assert.equal(check.data.passed, true);
  assert.match(check.data.name, /语法检查/);

  await cancel(first.id);
  assert.equal((await terminal(first.id)).data.status, 'cancelled');
  assert.equal((await terminal(next.id)).data.status, 'completed');
  const remaining = await events(first.id, cursor.nextSeq);
  assert(remaining.events.every(event => event.seq > cursor.nextSeq));
  const history = (await events(first.id)).events;
  assert.deepEqual(history.map(event => event.seq), history.map((_, i) => i + 1));
  assert.equal(history.filter(event => event.type === 'terminal').length, 1);
  assert.equal((await invoke('getDiff', { taskId: first.id })).files.length, 1);
  assert(!seen.some(item => item.prompt === obsolete.prompt));

  assert.match((await previewUndo(next.id)).reason, /没有可撤销/);
  assert.equal((await previewUndo(first.id)).kind, 'ready', 'cancelled tasks can retain edits');
  const held = await start(b, 'hold-for-undo');
  await until('same-project task holds its directory', () => seen.some(item => item.prompt === held.prompt));
  const supplement = await invoke('replyToTask', { taskId: held.id, message: '等待工具结束' });
  assert.equal(supplement.task.pendingInstructions[0].text, '等待工具结束');
  assert.match((await previewUndo(parallel.id)).reason, /正在运行任务/);
  assert.deepEqual(await undoTask(parallel.id), { taskId: parallel.id, undone: false });
  assert.equal(await readFile(join(b, 'target.mjs'), 'utf8'), changed);
  await cancel(held.id);
  assert.equal((await terminal(held.id)).data.status, 'cancelled');

  // 已结束任务支持同对话多轮追问，保留上一轮上下文并写入 user_message 事件
  const beforeFollowUp = (await events(next.id)).nextSeq;
  const resumed = (await invoke('replyToTask', { taskId: next.id, message: 'followup-extra' })).task;
  assert.equal(resumed.id, next.id);
  const followUpTerminal = await until('follow-up terminal', async () => {
    const page = await events(next.id, beforeFollowUp);
    return page.events.find(event => event.type === 'terminal');
  });
  assert.equal(followUpTerminal.data.status, 'completed');
  const followUpTurn = seen.find(item => item.prompt === 'followup-extra');
  assert.deepEqual(followUpTurn?.userMessages, ['next-in-a', 'followup-extra']);
  const fullFollowUpEvents = (await events(next.id)).events;
  assert(fullFollowUpEvents.some(event => event.type === 'user_message' && event.data.text === 'followup-extra'));

  assert.equal(await script("document.querySelector('.views')"), null, 'board and files view switcher is removed');
  await until('cross-project recent list shows the completed project B task', () => click('parallel-b', '.recent'));
  await until('recent item opens project B chat with changed-file references', () => script(`
    document.querySelector('.brand span').textContent === ${JSON.stringify(b)} && Boolean(document.querySelector('.file-reference'))
  `));
  await until('outputs summarize saved changes and checks with review closed', () => script(`(() => {
    const outputs = document.querySelector('.file-references');
    return Boolean(outputs?.querySelector('.file-reference')) && outputs.textContent.includes('1 项检查通过')
      && document.querySelector('.review').hidden && !document.querySelector('.task-result');
  })()`));
  await until('open project B diff from its file reference', () => click('target.mjs', '.file-references'));
  await until('project B diff is visible', () => script("document.querySelector('.review:not([hidden]) .diff figcaption')?.textContent === 'target.mjs'"));
  await script("document.querySelector('.check-reference').click()");
  await until('real check renders', () => script("document.querySelector('.checks')?.textContent.includes('语法检查')"));

  await until('open real undo preview', () => click('撤销改动', '.review'));
  await until('real preview shows the reverse diff', () => script(`(() => {
    const diff = document.querySelector('dialog[open] .diff')?.textContent;
    return diff?.includes('-export const seed = 42;') && diff.includes('+export const seed = 0;');
  })()`));
  assert.equal(await readFile(join(b, 'target.mjs'), 'utf8'), changed, 'task undo preview is read-only');
  await until('dismiss task undo preview', () => click('关闭', 'dialog'));
  assert.equal(await readFile(join(b, 'target.mjs'), 'utf8'), changed);
  await until('reopen real undo preview', () => click('撤销改动', '.review'));
  await until('confirm is available', () => script("!!document.querySelector('dialog[open] .primary:not(:disabled)')"));
  const [duplicate, duringUndo] = await script(`(() => {
    document.querySelector('dialog[open] .primary').click();
    return Promise.all([
      window.desktopTasks.undoTask({ taskId: ${JSON.stringify(parallel.id)} }),
      window.desktopTasks.startTask({ projectDir: ${JSON.stringify(b)}, prompt: 'next-after-undo' }),
    ]);
  })()`);
  assert.deepEqual(duplicate, { taskId: parallel.id, undone: false });
  assert.equal(duringUndo.task.status, 'queued', 'same-project starts wait for undo to release the directory');
  await until('successful undo is shown', () => script("document.querySelector('.review [role=status]')?.textContent.includes('已撤销')"));
  assert.equal(await readFile(join(b, 'target.mjs'), 'utf8'), seed);
  assert.deepEqual((await invoke('getDiff', { taskId: parallel.id })).files, []);
  assert.equal((await terminal(duringUndo.task.id)).data.status, 'completed');
  await until('review shows zero changes', () => script("document.querySelector('.tabs button')?.textContent === '改动0'"));
  assert.equal(await script("document.querySelectorAll('.file-reference').length"), 0);
  assert.deepEqual(await undoTask(parallel.id), { taskId: parallel.id, undone: false });
  assert.match((await previewUndo(parallel.id)).reason, /已撤销/);

  const invalid = await start(b, 'invalid-js');
  const rejected = await start(b, 'provider-error');
  assert.equal((await terminal(invalid.id)).data.status, 'failed');
  assert.equal((await events(invalid.id)).events.find(event => event.type === 'check_result').data.passed, false);
  const failure = (await terminal(rejected.id)).data;
  assert.equal(failure.status, 'failed');
  assert.match(failure.error, /HTTP 401/);
  assert(!JSON.stringify(await events(rejected.id)).includes(key));

  await until('recent list opens the failed task with edits', () => click('invalid-js', '.recent'));
  await until('failed outputs show check failure and retained edits', () => script(`(() => {
    const outputs = document.querySelector('.file-references');
    return document.querySelector('.task-head-bar .status.failed') && outputs?.querySelector('.check-reference.failed')
      && outputs.textContent.includes('1 项检查失败') && outputs.querySelectorAll('.file-reference').length === 1;
  })()`));
  await until('open the failed task undo preview', () => click('撤销改动', '.review'));
  await until('failed task edits are undoable', () => script("!!document.querySelector('dialog[open] .primary:not(:disabled)')"));
  const manual = Buffer.from('export const seed = 19; // 手改\r\n');
  await writeFile(join(b, 'target.mjs'), manual);
  await until('confirm the now-stale preview', () => click('确认撤销', 'dialog'));
  await until('refreshed conflict shows the path, reason, and disabled confirm', () => script(`(() => {
    const dialog = document.querySelector('dialog[open]');
    const conflict = dialog?.querySelector('.conflicts li')?.textContent;
    return conflict?.includes('target.mjs') && conflict.includes('手动修改')
      && dialog.querySelector('.primary').disabled && dialog.querySelector('[role=alert]')?.textContent.includes('撤销未全部完成');
  })()`));
  assert.deepEqual(await readFile(join(b, 'target.mjs')), manual);
  assert.equal((await previewUndo(invalid.id)).kind, 'conflict');
  assert.deepEqual(await undoTask(invalid.id), { taskId: invalid.id, undone: false });
  await until('dismiss task conflict', () => click('关闭', 'dialog'));
  const moved = join(root, 'moved-b');
  await rename(b, moved);
  assert.match((await previewUndo(invalid.id)).reason, /目录不存在/);
  assert.deepEqual(await undoTask(invalid.id), { taskId: invalid.id, undone: false });
  await mkdir(b);
  await writeFile(join(b, 'target.mjs'), 'export const seed = ;\n');
  assert.match((await previewUndo(invalid.id)).reason, /目录已更换/);
  assert.deepEqual(await undoTask(invalid.id), { taskId: invalid.id, undone: false });
  assert.equal(await readFile(join(b, 'target.mjs'), 'utf8'), 'export const seed = ;\n');
  assert.deepEqual(await readFile(join(moved, 'target.mjs')), manual);
  await rename(b, join(root, 'replacement-b'));
  await rename(moved, b);

  // Root can write through read-only mode bits. Exercise a real write failure as a normal user.
  if (process.getuid?.() !== 0) {
    const secondary = join(b, 'secondary.mjs');
    await writeFile(join(b, 'target.mjs'), seed);
    await writeFile(secondary, seed);
    const partial = await start(b, 'partial-undo');
    assert.equal((await terminal(partial.id)).data.status, 'completed');
    await chmod(secondary, 0o444);
    try {
      assert.equal((await previewUndo(partial.id)).kind, 'ready', 'preview does not attempt a write');
      assert.deepEqual(await undoTask(partial.id), { taskId: partial.id, undone: false });
      assert.equal(await readFile(join(b, 'target.mjs'), 'utf8'), seed);
      assert.equal(await readFile(secondary, 'utf8'), changed);
      const outcome = await previewUndo(partial.id);
      assert.equal(outcome.kind, 'conflict');
      assert.deepEqual(outcome.conflicts.map(item => item.path), ['secondary.mjs']);
      assert.match(outcome.conflicts[0].reason, /恢复失败/);
      assert.deepEqual((await invoke('getDiff', { taskId: partial.id })).files.map(file => file.path), ['secondary.mjs']);
    } finally {
      await chmod(secondary, 0o644);
    }
    assert.deepEqual(await undoTask(partial.id), { taskId: partial.id, undone: false });
  }

  // ---------- 项目绑定与文件 IPC 校验 ----------
  await assert.rejects(invoke('listFiles', { projectDir: join(root, 'unbound'), dir: '.' }), /绑定/);
  await assert.rejects(invoke('readFile', { projectDir: a, path: '../project-b/target.mjs' }));

  const listed = await invoke('listFiles', { projectDir: a, dir: '.' });
  assert(listed.entries.some(item => item.name === 'target.mjs'));
  const opened = await invoke('readFile', { projectDir: a, path: 'target.mjs' });
  assert(opened.text.includes('seed = 42'));

  const edited = `${changed}export const added = true;\n`;
  const savePreview = await invoke('previewSave', { projectDir: a, path: 'target.mjs', text: edited, baseHash: opened.hash });
  assert.equal(savePreview.kind, 'ready');
  assert(savePreview.files[0]?.diff.includes('+export const added = true;'));
  assert.equal(await readFile(join(a, 'target.mjs'), 'utf8'), changed, 'preview must not write anything');
  const saved = await invoke('saveFile', { projectDir: a, path: 'target.mjs', text: edited, baseHash: opened.hash });
  assert.equal(await readFile(join(a, 'target.mjs'), 'utf8'), edited);

  const undoPreview = await invoke('previewFileUndo', { projectDir: a, saveId: saved.saveId });
  assert.equal(undoPreview.kind, 'ready');
  assert(undoPreview.files[0]?.diff.includes('-export const added = true;'));
  const undoneFile = await invoke('undoFileSave', { projectDir: a, saveId: saved.saveId });
  assert.equal(undoneFile.undone, true);
  assert.equal(await readFile(join(a, 'target.mjs'), 'utf8'), changed);

  const afterUndo = await invoke('readFile', { projectDir: a, path: 'target.mjs' });
  const second = `${changed}export const second = 1;\n`;
  const savedSecond = await invoke('saveFile', { projectDir: a, path: 'target.mjs', text: second, baseHash: afterUndo.hash });
  assert.equal(await readFile(join(a, 'target.mjs'), 'utf8'), second);

  const outside = 'export const seed = 99;\n';
  await writeFile(join(a, 'target.mjs'), outside);
  const conflictedUndo = await invoke('previewFileUndo', { projectDir: a, saveId: savedSecond.saveId });
  assert.equal(conflictedUndo.kind, 'conflict');
  assert.equal(await readFile(join(a, 'target.mjs'), 'utf8'), outside);

  const conflictedSave = await invoke('previewSave', {
    projectDir: a, path: 'target.mjs', text: `${outside}export const third = 1;\n`, baseHash: savedSecond.hash,
  });
  assert.equal(conflictedSave.kind, 'conflict');
  assert.equal(await readFile(join(a, 'target.mjs'), 'utf8'), outside);

  // ---------- 上下文用量弹窗与档位切换 ----------
  await until('context usage ring opens popover', () => script(`(() => {
    if (document.querySelector('.context-usage-popover')) return true;
    const trigger = document.querySelector('.context-usage-trigger');
    if (trigger) trigger.click();
    return false;
  })()`));
  await until('context usage displays real breakdown and preset', () => script(`(() => {
    const text = document.querySelector('.context-usage-popover')?.textContent ?? '';
    return text.includes('上下文用量') && text.includes('系统提示词') && text.includes('内置工具定义')
      && text.includes('对话消息') && text.includes('112 KB 上下文 · 默认');
  })()`));
  await until('switch context budget preset to extended', () => script(`(() => {
    if (document.querySelector('.context-usage-preset-title')?.textContent === '256 KB 上下文 · 扩展') return true;
    const buttons = document.querySelectorAll('.context-preset-track button');
    if (buttons.length === 3) buttons[2].click();
    return false;
  })()`));
  await until('close context usage popover', () => click('关闭上下文用量', '.context-usage-popover'));
  await until('context usage popover closed', () => script("!document.querySelector('.context-usage-popover')"));

  const stored = JSON.parse(await readFile(join(root, 'userData', 'projects.json'), 'utf8'));
  assert.deepEqual(stored.projects.slice().sort(), [a, b].sort(), 'bound projects persist');
  const unbound = await invoke('removeProject', { dir: b });
  assert.deepEqual(unbound.projects.map(item => item.dir), [a]);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'userData', 'projects.json'), 'utf8')).projects, [a]);
  await assert.rejects(invoke('listFiles', { projectDir: b, dir: '.' }), /绑定/);
  assert.match((await previewUndo(invalid.id)).reason, /已解绑/);
  assert.deepEqual(await undoTask(invalid.id), { taskId: invalid.id, undone: false });
}

async function verifyNestedScheduling() {
  const parent = join(await realpath(root), 'project-parent');
  const child = join(parent, '..child');
  const sibling = join(parent, '..child-extra');
  const prefixSibling = join(parent, '..', 'project-parent-extra');
  const dirs = [parent, child, sibling, prefixSibling];
  for (const dir of dirs) {
    await mkdir(dir);
    await writeFile(join(dir, 'target.mjs'), seed);
    selections.push(dir);
    const { token } = await invoke('chooseProject');
    assert.equal((await invoke('addProject', { token })).dir, dir);
  }
  const { projects } = await invoke('getSettings');
  assert(dirs.every(dir => projects.some(project => project.dir === dir)), 'parent and children can all be bound');

  const waitForModel = task => until(`SSE request for ${task.prompt}`, () => seen.some(item => item.prompt === task.prompt));
  const assertQueued = async task => {
    const { events: history } = await events(task.id);
    assert.deepEqual(history.map(event => event.data.status), ['queued'], task.prompt);
    assert(!seen.some(item => item.prompt === task.prompt), task.prompt);
  };

  const parentFirst = await start(parent, 'hold-parent-first');
  await waitForModel(parentFirst);
  const childNext = await start(child, 'next-nested-child');
  const prefixParallel = await start(prefixSibling, 'next-prefix-sibling');
  assert.equal(prefixParallel.status, 'running', 'a shared name prefix does not overlap the running parent');
  assert.equal((await terminal(prefixParallel.id)).data.status, 'completed');
  await assertQueued(childNext);
  await cancel(parentFirst.id);
  assert.equal((await terminal(parentFirst.id)).data.status, 'cancelled');
  assert.equal((await terminal(childNext.id)).data.status, 'completed');

  const childFirst = await start(child, 'hold-child-first');
  await waitForModel(childFirst);
  const siblingEdit = await start(sibling, 'edit-nested-sibling');
  assert.equal(siblingEdit.status, 'running', 'siblings with a shared name prefix can run together');
  assert.equal((await terminal(siblingEdit.id)).data.status, 'completed');
  const parentNext = await start(parent, 'hold-nested-parent-next');
  const youngerSibling = await start(sibling, 'next-nested-sibling');
  await assertQueued(parentNext);
  await assertQueued(youngerSibling);
  assert.deepEqual(await undoTask(siblingEdit.id), { taskId: siblingEdit.id, undone: false },
    'a later undo cannot overtake the queued parent');
  assert.equal(await readFile(join(sibling, 'target.mjs'), 'utf8'), changed);
  await cancel(childFirst.id);
  assert.equal((await terminal(childFirst.id)).data.status, 'cancelled');
  await waitForModel(parentNext);
  await assertQueued(youngerSibling);
  await cancel(parentNext.id);
  assert.equal((await terminal(parentNext.id)).data.status, 'cancelled');
  assert.equal((await terminal(youngerSibling.id)).data.status, 'completed');

  for (const [editedDir, overlappingDir, direction] of [[parent, child, 'parent'], [child, parent, 'child']]) {
    const edit = await start(editedDir, `edit-nested-${direction}`);
    assert.equal((await terminal(edit.id)).data.status, 'completed');
    const held = await start(overlappingDir, `hold-nested-undo-${direction}`);
    await waitForModel(held);
    assert.equal((await previewUndo(edit.id)).kind, 'ready', 'nested tasks do not block read-only preview');
    assert.deepEqual(await undoTask(edit.id), { taskId: edit.id, undone: false });
    assert.equal(await readFile(join(editedDir, 'target.mjs'), 'utf8'), changed);
    await cancel(held.id);
    assert.equal((await terminal(held.id)).data.status, 'cancelled');

    const [undo, duringUndo] = await script(`Promise.all([
      window.desktopTasks.undoTask({ taskId: ${JSON.stringify(edit.id)} }),
      window.desktopTasks.startTask({ projectDir: ${JSON.stringify(overlappingDir)}, prompt: 'next-after-nested-undo-${direction}' }),
    ])`);
    assert.deepEqual(undo, { taskId: edit.id, undone: true });
    assert.equal(duringUndo.task.status, 'queued', `overlapping task waits for ${direction} undo`);
    assert.equal(await readFile(join(editedDir, 'target.mjs'), 'utf8'), seed);
    assert.equal((await terminal(duringUndo.task.id)).data.status, 'completed');
  }
}

async function verifyComposerMenu() {
  const projectDir = join(await realpath(root), 'project-a');
  const source = join(projectDir, 'target.mjs');
  const before = await readFile(source, 'utf8');
  await mkdir(join(projectDir, 'notes'));
  await until('select project for attachments', () => click('project-a', '.projects'));
  await until('start a new chat for the attachment menu', () => click('新聊天', '.nav-primary'));
  await until('show add menu', () => click('＋', '.composer-tools'));
  await until('open project file picker', () => click('文件和文件夹引用项目路径', '.composer-add-options'));
  await until('file and directory are available to add', () => script(`(() => {
    const file = document.querySelector('[aria-label="选择 target.mjs"]');
    const dir = document.querySelector('[aria-label="选择 notes"]');
    if (!file || !dir) return false;
    file.click();
    dir.click();
    return true;
  })()`));
  await until('confirm task references', () => click('确认引用', '.reference-picker'));
  await until('reopen add menu', () => click('＋', '.composer-tools'));
  await until('open task goal', () => click('任务目标随指令发送', '.composer-add-options'));
  await script(`(() => {
    const input = document.querySelector('.goal-dialog input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '检查测试覆盖');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until('save task goal', () => click('保存目标', '.goal-dialog'));
  await until('open add menu for plan mode', () => click('＋', '.composer-tools'));
  await until('enable read-only plan mode', () => click('计划模式只读分析项目', '.composer-add-options'));
  await until('references, goal and plan are visible on the draft', () => script(`(() => {
    const tags = document.querySelector('.composer-context')?.textContent;
    return tags?.includes('target.mjs') && tags.includes('notes/') && tags.includes('检查测试覆盖') && tags.includes('计划模式');
  })()`));
  await script(`(() => {
    const input = document.querySelector('#prompt');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'plan-add-menu');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until('submit read-only task with context', () => click('发送', '.composer'));

  const planned = await until('plan record', async () =>
    (await invoke('listTasks', { projectDir })).tasks.find(task => task.prompt.startsWith('plan-add-menu')));
  assert.equal((await terminal(planned.id)).data.status, 'completed');
  const request = seen.find(item => item.prompt.startsWith('plan-add-menu'));
  assert.match(request.prompt, /任务目标：检查测试覆盖/);
  assert.match(request.prompt, /文件 "target\.mjs"/);
  assert.match(request.prompt, /文件夹 "notes"/);
  assert.deepEqual(request.tools.sort(), ['list_dir', 'read_lines', 'search', 'web_search']);
  const { events: history } = await events(planned.id);
  assert(history.some(event => event.type === 'tool_result' && event.data.error?.includes('未知工具：edit_file')));
  assert(!history.some(event => event.type === 'file_changed' || event.type === 'check_result'));
  assert.equal(await readFile(source, 'utf8'), before);

  await until('same conversation keeps the goal and plan but clears one-time references', () => script(`(() => {
    const tags = document.querySelector('.composer-context')?.textContent;
    return tags?.includes('检查测试覆盖') && tags.includes('计划模式') && !tags.includes('notes/') && !tags.includes('target.mjs');
  })()`));
  await until('completed plan can be followed up', () => script("document.querySelector('#prompt')?.disabled === false"));
  await script(`(() => {
    const input = document.querySelector('#prompt');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'plan-add-followup');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until('continue the same plan conversation', () => click('发送', '.composer'));
  const continuation = await until('follow-up terminal in the same task', async () =>
    (await events(planned.id, history.at(-1).seq)).events.find(event => event.type === 'terminal'));
  assert.equal(continuation.data.status, 'completed');
  const nextRequest = seen.find(item => item.prompt.startsWith('plan-add-followup'));
  assert.match(nextRequest.prompt, /任务目标：检查测试覆盖/);
  assert.doesNotMatch(nextRequest.prompt, /target\.mjs|notes/);
  assert.deepEqual(nextRequest.tools.sort(), ['list_dir', 'read_lines', 'search', 'web_search']);
  assert.equal(await readFile(source, 'utf8'), before);
}

async function verifyRuntimeSteering() {
  const projectDir = join(await realpath(root), 'project-a');
  const release = join(projectDir, 'steer-release');
  await writeFile(join(projectDir, 'pause-steer.mjs'), [
    "import { existsSync, writeFileSync } from 'node:fs';",
    "import { setTimeout as delay } from 'node:timers/promises';",
    "writeFileSync('steer-started', 'started');",
    "while (!existsSync('steer-release')) await delay(20);",
  ].join('\n'));
  const task = await start(projectDir, 'steer-start');
  try {
    await until('tool is actually running', () => readFile(join(projectDir, 'steer-started'), 'utf8').catch(() => ''));
    await until('open the running task', () => click('steer-start', '.task-list'));
    const send = async text => {
      await until('running task still accepts typing', () => script("document.querySelector('#prompt')?.disabled === false"));
      await script(`(() => {
        const input = document.querySelector('#prompt');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(text)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await until('queue instruction from the composer', () => click('发送', '.composer'));
      await until('composer is ready for another instruction', () => script(
        "document.activeElement?.id === 'prompt' && !document.activeElement.disabled && !document.activeElement.value",
      ));
    };
    await send('steer-edit');
    await send('steer-remove');
    await until('instructions sit immediately above the enabled composer', () => script(`(() => {
      const queue = document.querySelector('.pending-instructions');
      const composer = document.querySelector('.composer');
      return queue?.querySelectorAll('.pending-instruction').length === 2 && queue.nextElementSibling === composer
        && !composer.querySelector('#prompt').disabled;
    })()`));
    await script("document.querySelector('.pending-instruction button').click()");
    await script(`(() => {
      const input = document.querySelector('.pending-editor textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'steer-final');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await until('save the edited instruction', () => click('保存', '.pending-editor'));
    await until('edited message is still queued', () => script("document.querySelector('.pending-instruction')?.textContent.includes('steer-final')"));
    await script("document.querySelectorAll('.pending-instruction')[1].querySelectorAll('button')[1].click()");
    await until('removed message is gone from the queue', () => script("document.querySelectorAll('.pending-instruction').length === 1"));
    assert(!seen.some(request => request.prompt === 'steer-final'), 'instruction waits for the current tool');
  } finally {
    await writeFile(release, 'release');
  }
  assert.equal((await terminal(task.id)).data.status, 'completed');
  await assert.rejects(readFile(join(projectDir, 'stale.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(join(projectDir, 'steered.txt'), 'utf8'), '已按补充指令执行');
  const request = seen.find(item => item.prompt === 'steer-final');
  assert.deepEqual(request?.userMessages, ['steer-start', 'steer-final']);
  await until('applied instruction moves from the queue into this conversation', () => script(`
    !document.querySelector('.pending-instructions') &&
    [...document.querySelectorAll('.thread .bubble.user')].some(message => message.textContent === 'steer-final')
  `));
}

async function verifyCommands() {
  const projectDir = await realpath(join(root, 'project-a'));
  await until('bind the command project', () => click('选择项目目录', '.projects'));
  await until('bound project shown', () => script(`document.querySelector('.brand span').textContent === ${JSON.stringify(projectDir)}`));

  const settings = await invoke('getSettings');
  assert.equal(settings.modelIssue, null);
  if (scenario === 'commands-invalid') {
    assert.equal(settings.allowAnyCommand, false);
    assert.deepEqual(settings.allowedCommands, []);
    assert.match(settings.commandIssue, /XINGZHOU_DESKTOP_ALLOWED_COMMANDS.*修正后重启/);
    await until('actionable command configuration error', () => script(
      "document.querySelector('.composer-foot').textContent.includes('XINGZHOU_DESKTOP_ALLOWED_COMMANDS')",
    ));
    assert.equal(await script("document.querySelector('.composer .primary').disabled"), true);
    await assert.rejects(invoke('startTask', { projectDir, prompt: 'command-default' }), /修正后重启/);
    assert.deepEqual(seen, []);
    return;
  }

  const custom = scenario === 'commands-custom';
  const allowed = custom ? ['pwd', 'npm'] : [];
  assert.equal(settings.allowAnyCommand, !custom);
  assert.deepEqual(settings.allowedCommands, allowed);
  assert.equal(settings.commandIssue, null);
  const commandHint = custom ? '授权命令 pwd、npm' : '可运行本机命令';
  await until('command authorization rendered', () => script(`document.querySelector('.composer-foot').textContent.includes(${JSON.stringify(commandHint)})`));

  async function results(taskId, status = 'completed') {
    assert.equal((await terminal(taskId)).data.status, status);
    const history = (await events(taskId)).events;
    assert(!JSON.stringify(history).includes(key));
    return Object.fromEntries(history.filter(event => event.type === 'tool_result')
      .map(({ data }) => [data.toolCallId, data]));
  }

  if (custom) {
    const { task } = await invoke('startTask', {
      projectDir, prompt: 'command-custom', authorization: { allowedCommands: ['node'], allowAnyCommand: true },
    });
    const result = await results(task.id);
    assert.equal(result.pwd.output.exitCode, 0);
    assert.equal(result.pwd.output.stdout.trim(), join(projectDir, 'nested'));
    assert.match(result.removed.error, /node 不在授权列表/);
    assert.match(result['model-override'].error, /参数校验失败/);
    return;
  }

  await script(`(() => {
    const input = document.querySelector('#prompt');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'command-default');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until('send command task through the composer', () => click('发送', '.composer'));
  const task = await until('command task submitted', async () => (await invoke('listTasks', { projectDir })).tasks[0]);
  const result = await results(task.id);
  for (const name of ['node', 'npm', 'git', 'tsc', 'pwd']) assert.equal(result[name].output.exitCode, 0);
  assert.equal(result.node.output.cwd, 'nested');
  assert.match(result.node.output.stdout, /literal; touch shell-ran/);
  assert.match(result.node.output.stdout, /model key present: false/);
  assert.equal(result.node.output.truncated, true);
  assert(Buffer.byteLength(result.node.output.stdout) <= 64 * 1024);
  await assert.rejects(readFile(join(projectDir, 'nested', 'shell-ran')), { code: 'ENOENT' });
  assert.match(result.npm.output.stdout, /fixture npm test/);
  assert.match(result.git.output.stdout, /nested/);
  assert.equal(result.nonzero.output.exitCode, 1);
  assert.match(result.nonzero.output.stderr, /Cannot find module/);
  assert.equal(result.pwd.output.stdout.trim(), join(projectDir, 'nested'));
  for (const id of ['destructive', 'remote', 'publish', 'eval']) assert.match(result[id].error, /命中禁止规则/);
  assert.match(result.absolute.error, /绝对路径/);

  await until('open command task log', () => script(`(() => {
    const button = [...document.querySelectorAll('.tabs button')].find(item => item.textContent.startsWith('日志'));
    button?.click();
    return !!button;
  })()`));
  await until('command output, status, truncation and rejection visible', () => script(`(() => {
    const log = document.querySelector('.log')?.textContent ?? '';
    return ['fixture node output', 'fixture npm test', '退出码 0', '退出码 1', 'Cannot find module', '命令输出已截断', '命中禁止规则']
      .every(text => log.includes(text));
  })()`));

  const timedOut = await start(projectDir, 'command-timeout');
  const timeoutResult = (await results(timedOut.id)).wait.output;
  assert.equal(timeoutResult.timedOut, true);
  assert.match(timeoutResult.summary, /超时终止/);
  assert.equal(timeoutResult.killedGroup, process.platform !== 'win32');
  const timeoutPid = Number(await readFile(join(projectDir, 'timeout.pid'), 'utf8'));
  assert.throws(() => process.kill(timeoutPid, 0), { code: 'ESRCH' });

  const stopped = await start(projectDir, 'command-cancel');
  const cancelPid = await until('command process started', async () =>
    Number(await readFile(join(projectDir, 'cancel.pid'), 'utf8').catch(() => '')),
  );
  await cancel(stopped.id);
  const cancelResult = (await results(stopped.id, 'cancelled')).wait.output;
  assert.equal(cancelResult.cancelled, true);
  assert.equal(cancelResult.killedGroup, process.platform !== 'win32');
  assert.throws(() => process.kill(cancelPid, 0), { code: 'ESRCH' });
}

async function verifyDemo() {
  const settings = await invoke('getSettings');
  assert.equal(settings.concurrency, 3);
  assert.match(settings.modelIssue, /模型连接/);
  await until('configuration notice rendered', () => script("document.querySelector('.composer-foot').textContent.includes('模型连接')"));
  assert.equal(await script("document.querySelector('.composer .primary').disabled"), true);
  await assert.rejects(invoke('startTask', { projectDir: root, prompt: 'unconfigured' }), /模型连接/);
  await until('demo mode button', () => click('演示模式'));
  await until('sample conversation opens with outputs only and review hidden', () => script(`
    document.querySelector('.task-head-bar')?.textContent.includes('模拟结果') &&
    document.querySelector('.review')?.hidden && !document.querySelector('.task-result') &&
    document.querySelectorAll('.file-reference').length === 2 &&
    document.querySelector('.check-reference')?.textContent.includes('2 项检查通过')
  `));
  const secondPath = await script("document.querySelectorAll('.file-reference')[1].title");
  await script("document.querySelectorAll('.file-reference')[1].click()");
  await until('file reference opens its own diff', () => script(`
    document.querySelector('.review:not([hidden]) .diff figcaption')?.textContent === ${JSON.stringify(secondPath)}
  `));
  await script("document.querySelector('.review .tabs button:nth-child(3)').click()");
  await until('review log tab displays retained events', () => script("Boolean(document.querySelector('.review:not([hidden]) .log li'))"));
  await script("document.querySelectorAll('.file-reference')[1].click()");
  await until('file reference restores its own diff tab', () => script(`
    document.querySelector('.review:not([hidden]) .diff figcaption')?.textContent === ${JSON.stringify(secondPath)}
  `));
  if (process.env.XINGZHOU_TEST_HIDDEN === '1') {
    window.setSize(980, 650);
    await until('compact review keeps the composer visible', () => script(`(() => {
      const send = document.querySelector('.send-task').getBoundingClientRect();
      const review = document.querySelector('.review').getBoundingClientRect();
      return innerWidth <= 1080 && send.width > 0 && send.right < review.left && send.bottom <= innerHeight;
    })()`));
  }
  await script("document.querySelector('[aria-label=\"关闭代码审查\"]').click()");
  await until('closing review gives the conversation its space back', () => script("document.querySelector('.review')?.hidden"));
  await until('sidebar opens code review', () => click('代码审查', '.nav-primary'));
  await until('sidebar review retains the selected file', () => script(`
    document.querySelector('.review:not([hidden]) .diff figcaption')?.textContent === ${JSON.stringify(secondPath)}
  `));
  await until('demo undo preview', () => click('撤销改动'));
  await until('demo undo conflict renders', () => script("document.querySelector('dialog[open] .conflicts')?.textContent.includes('冲突')"));
  await until('close simulated undo preview', () => click('关闭', 'dialog'));
  await until('open stopped example', () => click('梳理失败任务的日志字段', '.task-list'));
  await until('stopped task with no outputs hides empty result card', () => script(`
    Boolean(document.querySelector('.task-head-bar .status.cancelled')) &&
    !document.querySelector('.task-result') &&
    !document.querySelector('.file-references')
  `));
}

async function verifySidebar() {
  const menuItem = label => until(`choose ${label}`, () => script(`(() => {
    const button = [...document.querySelectorAll('.sidebar-menu button')].find(item => item.firstChild.textContent === ${JSON.stringify(label)});
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`));
  const rightClick = (selector, title) => until(`open menu for ${title}`, () => script(`(() => {
    const row = [...document.querySelectorAll(${JSON.stringify(selector)})].find(item => item.textContent.trim() === ${JSON.stringify(title)});
    if (!row) return false;
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 160, clientY: 360, button: 2 }));
    return true;
  })()`));
  const fill = (selector, text) => script(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const send = async text => {
    await until('chat composer enabled', () => script("document.querySelector('#prompt')?.disabled === false"));
    await fill('#prompt', text);
    await until('submit chat message', () => click('发送', '.composer'));
    await until('streamed chat reply', () => script(`document.querySelector('.thread')?.textContent.includes(${JSON.stringify(`回复 ${text}`)})`));
  };
  const newChat = () => until('open new chat', () => click('新聊天', '.nav-primary'));
  const openProjectPicker = () => until('open chat project picker', () => script(`(() => {
    const button = document.querySelector('.chat-project-trigger');
    if (!button || button.disabled) return false;
    if (button.getAttribute('aria-expanded') === 'false') button.click();
    return true;
  })()`));
  const expectChatProject = name => until(`chat project is ${name}`, () => script(
    `document.querySelector('.chat-project-trigger span')?.textContent === ${JSON.stringify(name)}`,
  ));

  assert.deepEqual((await invoke('getSettings')).projects, []);
  assert.deepEqual(await script("[...document.querySelectorAll('.nav-primary button')].map(button => button.textContent.trim())"),
    ['新聊天', '代码审查']);
  await newChat();
  await expectChatProject('选择项目');
  await send('sidebar-start');
  const { tasks } = await invoke('listTasks', {});
  const chat = tasks.find(task => task.kind === 'chat');
  assert(chat);
  assert.equal(await script("document.querySelector('.thread .bubble.assistant')?.textContent"), '回复 sidebar-start');
  assert.equal((await events(chat.id)).events.filter(event => event.type === 'text_delta').map(event => event.data.text).join(''), '回复 sidebar-start');
  finishMetadataReply();
  await terminal(chat.id);
  await until('token accounting is available outside tool steps', async () =>
    (await events(chat.id)).events.some(event => event.type === 'usage'));
  assert.equal(await script("document.querySelector('.thread .steps')"), null);
  const { events: transcript } = await invoke('getTranscript', { taskId: chat.id, afterSeq: 0 });
  assert.equal(transcript.filter(event => event.type === 'text_delta').map(event => event.data.text).join(''), '回复 sidebar-start');
  await send('sidebar-followup');
  assert.equal(chat.projectDir, '');
  assert.deepEqual(seen.filter(request => request.prompt.startsWith('sidebar-')).map(request => request.tools), [['web_search'], ['web_search']]);
  assert.deepEqual(seen.at(-1).userMessages, ['sidebar-start', 'sidebar-followup']);
  assert.equal(await script("document.querySelector('.center [aria-label=\"打开项目文件\"]')"), null);
  assert.deepEqual(await script("[...document.querySelectorAll('.sidebar h2')].map(heading => heading.textContent)"), ['项目', '最近']);
  assert.equal(await script("document.querySelector('.recent button[aria-pressed=true]')?.textContent"), 'sidebar-start');

  const rows = '.task-list button';
  await rightClick(rows, 'sidebar-start');
  await menuItem('重命名');
  await until('rename dialog', () => script("Boolean(document.querySelector('dialog[open] input'))"));
  await fill('dialog input', '聊天回归');
  await until('save renamed chat', () => click('保存', 'dialog'));
  await rightClick(rows, '聊天回归');
  await menuItem('置顶');
  await rightClick(rows, '聊天回归');
  await menuItem('标记为未读');
  await until('unread shown in sidebar', () => script("document.querySelector('.task-list .unread-dot') !== null"));
  await rightClick(rows, '聊天回归');
  await menuItem('移至分区');
  await menuItem('新建分区…');
  await until('section editor', () => script("Boolean(document.querySelector('dialog[open] input'))"));
  await fill('dialog input', '研发笔记');
  await until('save sidebar section', () => click('保存', 'dialog'));
  await until('chat is in its section', () => script("document.querySelector('.sidebar-section')?.textContent.includes('聊天回归')"));

  await rightClick(rows, '聊天回归');
  const newWindow = once(app, 'browser-window-created');
  await menuItem('在新窗口中打开');
  const [, secondary] = await newWindow;
  if (process.env.XINGZHOU_TEST_HIDDEN === '1') assert.equal(secondary.isVisible(), false);
  await until('secondary window opens the same conversation', () => secondary.webContents.executeJavaScript(
    "document.querySelector('.task-heading h1')?.textContent === '聊天回归' && document.querySelector('.thread')?.textContent.includes('回复 sidebar-followup')",
  ).catch(() => false));
  secondary.close();

  await rightClick(rows, '聊天回归');
  await menuItem('复制');
  await menuItem('复制聊天记录');
  await until('copy contains the whole conversation', () => copied?.includes('回复 sidebar-followup'));
  assert.doesNotMatch(copied, /ds_safety|内部分类|Safe/);

  await rightClick(rows, '聊天回归');
  await menuItem('分享…');
  const exported = await until('Markdown exported from the menu', () => readFile(join(root, 'exported-chat.md'), 'utf8').catch(() => ''));
  assert.match(exported, /回复 sidebar-followup/);
  await rightClick(rows, '聊天回归');
  await menuItem('创建聊天分支');
  await until('fork has its own title and transcript', () => script(`
    document.querySelector('.task-heading h1')?.textContent === '聊天回归（分支）' && document.querySelector('.thread')?.textContent.includes('回复 sidebar-followup')
  `));
  const branch = (await invoke('listTasks', {})).tasks.find(task => task.kind === 'chat' && task.id !== chat.id);
  assert(branch);
  await rightClick(rows, '聊天回归（分支）');
  await menuItem('归档');
  await until('archived area available', () => script("Boolean(document.querySelector('.archived-chats summary'))"));
  await script("document.querySelector('.archived-chats summary').click()");
  await rightClick('.archived-chats button', '聊天回归（分支）');
  await menuItem('永久删除');
  await until('confirm deleting only the fork', () => click('永久删除', 'dialog'));
  await until('fork is deleted', async () => !(await invoke('listTasks', {})).tasks.some(task => task.id === branch.id));
  assert((await invoke('listTasks', {})).tasks.some(task => task.id === chat.id));

  await until('bind a project for the project menu', () => click('选择项目目录', '.projects'));
  await rightClick('.project-group > button', 'project-a');
  await menuItem('编辑');
  await until('project editor', () => script("Boolean(document.querySelector('dialog[open] input'))"));
  await fill('dialog input', '演示项目');
  await until('save project name', () => click('保存', 'dialog'));
  const projectDir = await realpath(join(root, 'project-a'));
  const projectTask = await start(projectDir, 'sidebar-project');
  await terminal(projectTask.id);
  for (let index = 1; index <= 4; index++) {
    const task = await start(projectDir, `sidebar-project-${index}`);
    await terminal(task.id);
  }
  await until('project preview and recent history are both visible', () => script(`
    document.querySelectorAll('.project-conversations .task-list button').length === 4 &&
    [...document.querySelectorAll('.recent .task-list button')].some(button =>
      button.textContent === 'sidebar-project' &&
      button.querySelector('.task-time')?.dataset.time === '刚刚' &&
      button.querySelector('.task-time')?.title.startsWith('上次聊天：'))
  `));
  await until('open full project history', () => click('查看全部 5 个会话', '.projects'));
  await until('full project history includes its earliest task', () => script(`
    document.querySelectorAll('.project-conversations .task-list button').length === 5 &&
    [...document.querySelectorAll('.project-conversations .task-list button')].some(button => button.textContent === 'sidebar-project')
  `));

  assert.equal((await invoke('chooseProject')).dir, projectDir, 'the next choice is the alias of project A');
  const secondProjectDir = await realpath(join(root, 'project-b'));
  await newChat();
  await expectChatProject('演示项目');
  await fill('#prompt', 'sidebar-second-project');
  await openProjectPicker();
  await until('bind the second project from the chat picker', () => click('选择项目文件夹…', '.chat-project-options'));
  await until('second project becomes active', () => script(`document.querySelector('.brand span').textContent === ${JSON.stringify(secondProjectDir)}`));
  await expectChatProject('project-b');
  await openProjectPicker();
  await fill('[aria-label="搜索项目"]', '演示');
  assert.deepEqual(await script("[...document.querySelectorAll('.chat-project-list button')].map(button => button.textContent.trim())"), ['演示项目']);
  await until('select an existing project from search', () => click('演示项目', '.chat-project-options'));
  await expectChatProject('演示项目');
  await openProjectPicker();
  await until('switch back to the second project', () => click('project-b', '.chat-project-options'));
  await expectChatProject('project-b');
  assert.equal(await script("document.querySelector('#prompt').value"), 'sidebar-second-project');
  await until('send the existing draft to the selected project', () => click('发送', '.composer'));
  const second = await until('project chat is saved in the selected folder', async () =>
    (await invoke('listTasks', {})).tasks.find(task => task.prompt === 'sidebar-second-project'));
  assert.equal(second.projectDir, secondProjectDir);
  assert.equal((await terminal(second.id)).data.status, 'completed');
  await until('ordinary prose after a metadata block remains visible', () => script(
    "document.querySelector('.thread .bubble.assistant')?.textContent === '回复 sidebar-second-projectSafe handling 是普通正文。'",
  ));
  await until('two projects can remain expanded', () => script("document.querySelectorAll('.project-toggle[aria-expanded=true]').length === 2"));
  await until('collapse the other project without changing active context', () => click('收起演示项目的会话', '.projects'));
  await until('recent still exposes the collapsed project conversation', () => script(`
    document.querySelectorAll('.project-toggle[aria-expanded=false]').length === 1 &&
    document.querySelector('.brand span').textContent === ${JSON.stringify(secondProjectDir)} &&
    [...document.querySelectorAll('.recent button')].some(button => button.textContent === 'sidebar-project')
  `));
  await until('open the collapsed project conversation from recent', () => click('sidebar-project', '.recent'));
  await until('recent restores the conversation and its project', () => script(`
    document.querySelector('.task-heading h1')?.textContent === 'sidebar-project' &&
    document.querySelector('.project-toggle[aria-label="收起演示项目的会话"][aria-expanded=true]') !== null &&
    document.querySelectorAll('.side-scroll .task-list button[aria-pressed=true]').length === 1
  `));
  await rightClick('.project-group > button', '演示项目');
  const revealLabel = process.platform === 'darwin' ? '在 Finder 中显示' : '在文件管理器中显示';
  await menuItem(revealLabel);
  await until('validated project directory revealed', () => readFile(join(root, 'revealed'), 'utf8').catch(() => ''));
  await rightClick('.project-group > button', '演示项目');
  await menuItem('归档聊天');
  const archived = await until('project conversations archived', async () => {
    const { layout } = await invoke('getSidebar');
    return layout.conversations[projectTask.id]?.archived && layout;
  });
  assert.equal(archived.conversations[chat.id].pinned, true);
  assert.equal(archived.sections[0].name, '研发笔记');
  await rightClick('.project-group > button', '演示项目');
  await menuItem('移除项目');
  await until('confirm removing the binding', () => click('移除项目', 'dialog'));
  await until('only the removed project is unbound', async () => {
    const { projects } = await invoke('getSettings');
    return projects.length === 1 && projects[0].dir === secondProjectDir;
  });
  assert.equal(await readFile(join(projectDir, 'target.mjs'), 'utf8'), seed);
  await until('removal dialog has closed and the remaining project is active', () => script(`
    !document.querySelector('.sidebar-dialog[open]') &&
    document.querySelector('.project-button[aria-pressed=true]')?.title === ${JSON.stringify(secondProjectDir)}
  `));

  await newChat();
  await expectChatProject('project-b');
  await openProjectPicker();
  await until('clear the selected project', () => click('不在项目中工作', '.chat-project-options'));
  await expectChatProject('选择项目');
  assert.equal(await script("document.querySelector('.project-button[aria-pressed=true]')"), null);
  await send('sidebar-without-project');
  const continuingChat = (await invoke('listTasks', {})).tasks.find(task => task.prompt === 'sidebar-without-project');
  assert.equal(continuingChat?.projectDir, '');
  assert.deepEqual(seen.find(request => request.prompt === 'sidebar-without-project').tools, ['web_search']);

  const chooseChatProject = async (option, label = option) => {
    await openProjectPicker();
    await until(`choose chat project option ${option}`, () => click(option, '.chat-project-options'));
    await expectChatProject(label);
  };
  await fill('#prompt', 'sidebar-edit-b');
  await chooseChatProject('project-b');
  assert.equal(await script("document.querySelector('#prompt').value"), 'sidebar-edit-b');
  assert.equal((await invoke('listTasks', { projectDir: secondProjectDir })).tasks.find(task => task.id === continuingChat.id)?.id, continuingChat.id);
  await send('sidebar-edit-b');
  assert(seen.find(request => request.prompt === 'sidebar-edit-b').tools.includes('edit_file'));
  assert.deepEqual(seen.find(request => request.prompt === 'sidebar-edit-b').userMessages, ['sidebar-without-project', 'sidebar-edit-b']);
  assert.equal(await readFile(join(secondProjectDir, 'target.mjs'), 'utf8'), changed);
  const readyB = await until('project B changes can be undone', async () => {
    const result = await previewUndo(continuingChat.id);
    return result.kind === 'ready' && result;
  });

  await chooseChatProject('不在项目中工作', '选择项目');
  assert.deepEqual((await invoke('getDiff', { taskId: continuingChat.id })).files, []);
  await assert.rejects(invoke('replyToTask', {
    taskId: continuingChat.id, message: 'stale project reply', expectedProjectDir: secondProjectDir,
  }), /会话的项目已切换/);
  await send('sidebar-detached');
  assert.deepEqual(seen.find(request => request.prompt === 'sidebar-detached').tools, ['web_search']);

  selections.push(projectDir);
  await chooseChatProject('选择项目文件夹…', '演示项目');
  assert.deepEqual((await invoke('getDiff', { taskId: continuingChat.id })).files, []);
  await send('sidebar-edit-a');
  assert.equal(await readFile(join(projectDir, 'target.mjs'), 'utf8'), changed);
  await until('project A changes can be undone', async () => (await previewUndo(continuingChat.id)).kind === 'ready');
  assert.deepEqual(await invoke('undoTask', { taskId: continuingChat.id, expectedResultRevision: readyB.resultRevision }),
    { taskId: continuingChat.id, undone: false }, 'a preview from project B cannot undo changes in project A');

  await chooseChatProject('project-b');
  assert(await until('project B results are restored', async () => (await previewUndo(continuingChat.id)).kind === 'ready'));
  assert.equal((await undoTask(continuingChat.id)).undone, true);
  assert.equal(await readFile(join(secondProjectDir, 'target.mjs'), 'utf8'), seed);
  assert.equal(await readFile(join(projectDir, 'target.mjs'), 'utf8'), changed);
  assert((await invoke('getTranscript', { taskId: continuingChat.id, afterSeq: 0 })).events
    .some(event => event.type === 'user_message' && event.data.text === 'sidebar-detached'));

  const sendGreeting = async (prompt, reply) => {
    await until('greeting composer enabled', () => script("document.querySelector('#prompt')?.disabled === false"));
    await fill('#prompt', prompt);
    await until('submit a greeting', () => click('发送', '.composer'));
    await until('greeting uses the fixed reply', () => script(
      `[...document.querySelectorAll('.thread .bubble.assistant')].at(-1)?.textContent === ${JSON.stringify(reply)}`,
    ));
  };
  const requestsBeforeGreetings = seen.length;
  await newChat();
  await expectChatProject('project-b');
  await sendGreeting('你好！', '你好！有什么可以帮你？');
  assert.equal(await script("document.querySelector('.thread .task-result')"), null);
  await chooseChatProject('不在项目中工作', '选择项目');
  await newChat();
  await sendGreeting('你好', '你好！有什么可以帮你？');
  await sendGreeting('Hello!', 'Hello! How can I help?');
  assert.equal(seen.length, requestsBeforeGreetings, 'greetings never reach the remote model');
  await send('你好，请介绍一下行舟');
  assert.equal(seen.at(-1).prompt, '你好，请介绍一下行舟');

  const pasteImage = () => script(`(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const context = canvas.getContext('2d');
    context.fillStyle = '#329cff';
    context.fillRect(0, 0, 32, 32);
    const image = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([image], 'screenshot.png', { type: 'image/png' }));
    document.querySelector('#prompt').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: clipboard }));
    return canvas.toDataURL('image/png');
  })()`);
  await newChat();
  await expectChatProject('选择项目');
  const screenshot = await pasteImage();
  await until('pasted image is previewed', () => script("document.querySelector('.draft-image img')?.naturalWidth === 32"));
  await until('remove the pasted image', () => click('移除图片 1', '.draft-images'));
  assert.equal(await script("document.querySelector('.draft-image')"), null);
  await pasteImage();
  await until('send the pasted image without text', () => click('发送', '.composer'));
  await until('image-only message and reply are visible', () => script(`
    document.querySelector('.conversation-images img')?.naturalWidth === 32 &&
    document.querySelector('.thread .bubble.assistant')?.textContent === '看到了没有文字说明的图片。'
  `));
  const imageRequest = seen.at(-1);
  assert.deepEqual(imageRequest.userMessages.at(-1), [{ type: 'image_url', image_url: { url: screenshot } }]);
  assert.deepEqual(imageRequest.tools, ['web_search']);
  const { tasks: imageTasks } = await invoke('listTasks', {});
  const imageChat = imageTasks.find(task => task.promptImageIds?.length);
  assert(!JSON.stringify(imageChat).includes(screenshot), 'task list must only return image references');
  const { task: imageFork } = await invoke('forkConversation', { taskId: imageChat.id });
  assert.deepEqual(await invoke('getChatImages', { taskId: imageFork.id, ids: imageFork.promptImageIds }),
    { [imageFork.promptImageIds[0]]: screenshot });

  await newChat();
  await chooseChatProject('project-b');
  await fill('#prompt', '请说明这张图片');
  await pasteImage();
  await until('send text and image to project chat', () => click('发送', '.composer'));
  await until('project image response arrives', () => script("document.querySelector('.thread .bubble.assistant')?.textContent.startsWith('看到了项目图片。')"));
  const projectImageRequest = seen.at(-1);
  assert.deepEqual(projectImageRequest.userMessages.at(-1), [
    { type: 'text', text: '请说明这张图片' },
    { type: 'image_url', image_url: { url: screenshot } },
  ]);
  assert(projectImageRequest.tools.includes('read_lines'));
  await send('sidebar-image-followup');
  assert.deepEqual(seen.at(-1).userMessages[0], projectImageRequest.userMessages[0], 'the next turn can still see the picture');

  await until('outline is present and previews a turn', () => script(`(() => {
    const marker = document.querySelector('.turn-markers button');
    if (!marker) return false;
    marker.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    return document.querySelector('.turn-preview')?.textContent.includes('看到了项目图片。');
  })()`));
  await until('jump to the first message', () => click('跳到第 1 条消息：请说明这张图片', '.turn-markers'));
  await until('the conversation scrolls to the earlier message', () => script(`
    document.querySelector('.thread').scrollTop < 40 &&
    document.querySelector('.turn-markers button')?.getAttribute('aria-current') === 'location'
  `));

  await newChat();
  await expectChatProject('project-b');
  await send('请联网搜索项目资料');
  assert(seen.find(request => request.prompt === '请联网搜索项目资料').tools.includes('read_lines'));
  await until('project search shows a clickable source', () => script(`
    document.querySelector('.web-sources a')?.href === ${JSON.stringify(webSourceUrl)}
  `));
  await script("document.querySelector('.web-sources a').click()");
  await until('the source is opened in the system browser', () => openedWebLink === webSourceUrl);
  await assert.rejects(invoke('openWebLink', { url: 'file:///private/example' }), /有效的网页链接/);

  await newChat();
  await chooseChatProject('不在项目中工作', '选择项目');
  await send('请查证公开资料');
  assert.deepEqual(seen.find(request => request.prompt === '请查证公开资料').tools, ['web_search']);
  const chatSearch = (await invoke('listTasks', {})).tasks.find(task => task.prompt === '请查证公开资料');
  const searchTranscript = (await invoke('getTranscript', { taskId: chatSearch.id, afterSeq: 0 })).events;
  assert(searchTranscript.some(event => event.type === 'tool_result' && event.data.output.sources[0].url === webSourceUrl));
  await send('请搜索失败测试');
  assert.deepEqual(webQueries, ['TypeScript & 文档', 'TypeScript & 文档', '失败测试']);
}

async function main() {
  for (const name of ['userData', 'sessionData', 'logs', 'crashDumps']) {
    await mkdir(join(root, name));
    app.setPath(name, join(root, name));
  }
  app.commandLine.appendSwitch('use-mock-keychain');
  // 显式写入空的绑定配置：既不恢复其他运行留下的项目，也不触发首次启动的默认项目绑定。
  await writeFile(join(root, 'userData', 'projects.json'), `${JSON.stringify({ version: 1, projects: [] })}\n`);
  const commands = scenario.startsWith('commands');
  if (scenario === 'engine' || scenario === 'sidebar' || commands) {
    for (const name of ['project-a', 'project-b']) {
      const dir = join(root, name);
      await mkdir(dir);
      await writeFile(join(dir, 'target.mjs'), seed);
    }
    const alias = join(root, 'alias-a');
    await symlink(join(root, 'project-a'), alias, process.platform === 'win32' ? 'junction' : 'dir');
    selections.push(join(root, 'project-a'), alias, join(root, 'project-b'));
    dialog.showOpenDialog = async () => ({ canceled: !selections.length, filePaths: selections.splice(0, 1) });
    if (scenario === 'sidebar') {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: join(root, 'exported-chat.md') });
      shell.openPath = async path => { await writeFile(join(root, 'revealed'), path); return ''; };
      clipboard.writeText = text => { copied = text; };
      shell.openExternal = async url => { openedWebLink = url; };
      const fetch = globalThis.fetch;
      globalThis.fetch = (request, options) => {
        const url = new URL(String(request));
        if (url.origin !== 'https://www.bing.com') return fetch(request, options);
        const query = url.searchParams.get('q');
        webQueries.push(query);
        assert.equal(url.pathname, '/search');
        assert.equal(url.searchParams.get('format'), 'rss');
        assert.equal(options.credentials, 'omit');
        if (query === '失败测试') return Promise.resolve(new Response('unavailable', { status: 503 }));
        const rss = `<rss version="2.0"><channel>
          <item><title>TypeScript &amp; 文档</title><link>${webSourceUrl.replace('&', '&amp;')}</link>
          <description><![CDATA[<b>官方</b>开发指南]]></description></item>
          <item><title>无效链接</title><link>javascript:void(0)</link></item>
        </channel></rss>`;
        return Promise.resolve(new Response(rss, { headers: { 'content-type': 'application/rss+xml' } }));
      };
    }
    server = createServer(model).listen(0, '127.0.0.1');
    await once(server, 'listening');
    Object.assign(process.env, {
      XINGZHOU_MODEL_NAME: 'desktop-seed',
      XINGZHOU_MODEL_API_KEY: key,
      XINGZHOU_MODEL_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      XINGZHOU_DESKTOP_CONCURRENCY: '2',
    });
    if (commands) {
      const project = join(root, 'project-a');
      const nested = join(project, 'nested');
      await mkdir(nested);
      execFileSync('git', ['init', '--quiet', project]);
      await writeFile(join(nested, 'types.ts'), 'const count: number = 1;\n');
      await writeFile(join(nested, 'report.mjs'), [
        "console.log('fixture node output', process.argv[2]);",
        "console.log('model key present:', 'XINGZHOU_MODEL_API_KEY' in process.env);",
        "console.log('x'.repeat(80 * 1024));",
      ].join('\n'));
      await writeFile(join(nested, 'package.json'), JSON.stringify({
        private: true, scripts: { test: 'node report-npm.mjs' },
      }));
      await writeFile(join(nested, 'report-npm.mjs'), "console.log('fixture npm test');\n");
      await writeFile(join(project, 'wait.mjs'), [
        "import { writeFileSync } from 'node:fs';",
        "writeFileSync(process.argv[2], String(process.pid));",
        'setInterval(() => {}, 1000);',
      ].join('\n'));
      if (scenario === 'commands-custom') process.env.XINGZHOU_DESKTOP_ALLOWED_COMMANDS = ' pwd, npm,pwd ';
      if (scenario === 'commands-invalid') process.env.XINGZHOU_DESKTOP_ALLOWED_COMMANDS = 'node,/usr/bin/git';
    } else {
      process.env.XINGZHOU_DESKTOP_CHECK_JS = 'target.mjs';
    }
  }
  const created = once(app, 'browser-window-created');
  require('../dist/main.cjs');
  assert.equal(process.env.XINGZHOU_MODEL_API_KEY, undefined);
  [, window] = await created;
  if (process.env.XINGZHOU_TEST_HIDDEN === '1' && window.isVisible()) {
    window.hide();
    throw new Error('隐藏窗口模式失效：测试窗口被显示出来。');
  }
  await until('isolated renderer bridge', () => script('Boolean(window.desktopTasks)'));
  if (scenario === 'engine') {
    await verifyEngine();
    await verifyNestedScheduling();
    await verifyComposerMenu();
    await verifyRuntimeSteering();
  } else if (scenario === 'sidebar') {
    await verifySidebar();
  } else if (commands) {
    await verifyCommands();
  } else {
    await verifyDemo();
  }
  server?.closeAllConnections();
  server?.close();
  console.log(`Verified Electron ${scenario}`);
  app.quit();
}

main().catch(error => { console.error(error); app.exit(1); });
