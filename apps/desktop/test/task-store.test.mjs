import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { buildDesktopMain } from './project-files-harness.mjs';

const { createEngineTasks } = await buildDesktopMain();
const fixtureKey = 'local-task-store-key';

async function until(read) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await read();
    if (result) return result;
    await delay(20);
  }
  assert.fail('等待任务状态超时');
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'xingzhou-task-store-')));
  const userData = join(root, 'userData');
  await mkdir(userData);
  const dirs = ['a', 'b'].map(name => join(root, name));
  for (const dir of dirs) await mkdir(dir);
  const projectsFile = join(userData, 'projects.json');
  const tasksFile = join(userData, 'tasks.sqlite');
  await writeFile(projectsFile, JSON.stringify({ version: 1, projects: dirs }));
  const sends = new Map();
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { messages } = JSON.parse(body);
    const userMessages = messages.filter(message => message.role === 'user').map(message => message.content);
    const prompt = userMessages.at(-1);
    requests.push({ prompt, messages });
    if (prompt === 'fail') {
      response.writeHead(400).end(`fixture rejected ${fixtureKey}`);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
    const send = (content, finish_reason = null) => response.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason }] })}\n\n`,
    );
    if (prompt === 'hold') {
      sends.set(prompt, send);
      return;
    }
    if ((prompt === 'edit' || prompt === 'edit-followup') && !messages.some(message => message.role === 'tool')) {
      const args = prompt === 'edit'
        ? { path: 'target.txt', oldString: 'before', newString: 'after' }
        : { path: 'target.txt', oldString: 'after', newString: 'after-2' };
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [
        { index: 0, id: prompt, function: { name: 'edit_file', arguments: JSON.stringify(args) } },
      ] }, finish_reason: 'tool_calls' }] })}\n\n`);
      response.end('data: [DONE]\n\n');
      return;
    }
    send(prompt === 'edit-followup' ? 'followup done' : 'done', 'stop');
    response.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  let real;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await real?.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  return {
    dirs, sends, requests, tasksFile, userData,
    async start(env = {}) {
      real = createEngineTasks({
        XINGZHOU_MODEL_NAME: 'local-task-store',
        XINGZHOU_MODEL_API_KEY: fixtureKey,
        XINGZHOU_MODEL_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
        XINGZHOU_DESKTOP_TASK_HISTORY_LIMIT: '3',
        XINGZHOU_DESKTOP_TASK_EVENT_LIMIT: '3',
        ...env,
      }, { projectsFile, tasksFile });
      await real.loadTasks();
      await real.loadProjects();
      return real;
    },
  };
}

const eventsFor = (tasks, taskId, afterSeq = 0, limit) => tasks.getEvents({ taskId, afterSeq, limit });
const startTask = async (tasks, projectDir, prompt) => (await tasks.startTask({ projectDir, prompt })).task.id;
const terminal = (tasks, id) => until(async () => (await eventsFor(tasks, id)).events.find(event => event.type === 'terminal'));

test('无项目也能聊天，归档分区和会话上下文在重启后恢复', async t => {
  const { dirs, start, requests } = await fixture(t);
  let real = await start({ XINGZHOU_DESKTOP_ALLOWED_COMMANDS: '/invalid/path' });
  for (const dir of dirs) await real.removeProject(dir);
  const { task } = await real.operations.startChat({ prompt: '无项目的聊天目标' });
  assert.equal((await terminal(real.operations, task.id)).data.status, 'completed');
  const target = { kind: 'conversation', id: task.id };
  await real.updateSidebarItem({ ...target, changes: { name: '聊天名称', pinned: true, unread: true, archived: true } });
  const layout = await real.createSidebarSection({ ...target, name: '研究' });
  await real.shutdown();

  real = await start({ XINGZHOU_DESKTOP_ALLOWED_COMMANDS: '/invalid/path' });
  assert.deepEqual(await real.getSidebar(), { projects: [], layout });
  const baseline = await real.operations.getTranscript({ taskId: task.id, afterSeq: 0 });
  assert.match(real.conversationMarkdown(task.id), /无项目的聊天目标\n\n## 助手\n\ndone/);
  await real.updateSidebarItem({ ...target, changes: { archived: false } });
  await real.operations.replyToTask({ taskId: task.id, message: '重启后继续' });
  await until(async () => (await eventsFor(real.operations, task.id, baseline.nextSeq)).events.some(event => event.type === 'terminal'));
  const request = requests.find(item => item.prompt === '重启后继续');
  assert.deepEqual(request.messages.slice(1), [
    { role: 'user', content: '无项目的聊天目标' },
    { role: 'assistant', content: 'done' },
    { role: 'user', content: '重启后继续' },
  ]);
  const { task: branch } = await real.forkConversation({ taskId: task.id });
  assert.notEqual(branch.id, task.id);
  assert.match(real.conversationMarkdown(branch.id), /重启后继续/);
  await real.deleteConversation({ taskId: branch.id });
  await assert.rejects(real.operations.getTranscript({ taskId: branch.id, afterSeq: 0 }), /任务不存在/);
  assert.match(real.conversationMarkdown(task.id), /重启后继续/);
});

test('活动任务保留，SQLite 裁剪终态历史及事件，重启保留绝对游标和失败/取消状态', async t => {
  const { dirs: [a, b], sends, tasksFile, start } = await fixture(t);
  const real = await start();
  const tasks = real.operations;
  const held = await startTask(tasks, a, 'hold');
  const queued = await startTask(tasks, a, 'queued');
  const send = await until(() => sends.get('hold'));
  for (let i = 0; i < 6; i++) send(String(i));
  const first = await until(async () => {
    const page = await eventsFor(tasks, held, 0, 1);
    return page.firstAvailableSeq === 6 && page;
  });
  assert.deepEqual(first.events.map(event => event.seq), [6]);
  assert.equal(first.nextSeq, 6);
  assert.equal(first.hasMore, true);
  const next = await eventsFor(tasks, held, first.nextSeq);
  assert.deepEqual(next.events.map(event => event.seq), [7, 8]);
  assert.equal(next.hasMore, false);

  const expired = await startTask(tasks, b, 'complete old');
  assert.equal((await terminal(tasks, expired)).data.status, 'completed');
  const older = await startTask(tasks, b, 'complete middle');
  assert.equal((await terminal(tasks, older)).data.status, 'completed');
  const failed = await startTask(tasks, b, 'fail');
  const failure = await terminal(tasks, failed);
  assert.equal(failure.data.status, 'failed');
  assert.match(failure.data.error, /HTTP 400/);
  assert.doesNotMatch(failure.data.error, /fixture rejected/);
  const complete = await startTask(tasks, b, 'complete new');
  assert.equal((await terminal(tasks, complete)).data.status, 'completed');
  assert.deepEqual((await tasks.listTasks({})).tasks.map(task => task.id), [complete, failed, older, queued, held]);
  await assert.rejects(eventsFor(tasks, expired), /历史保留范围/);

  const db = new DatabaseSync(tasksFile, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 5);
    assert.equal(db.prepare('SELECT count(*) AS n FROM task_events WHERE task_id = ?').get(expired).n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM task_transcript WHERE task_id = ?').get(expired).n, 0);
    assert.deepEqual(db.prepare('SELECT seq FROM task_events WHERE task_id = ? ORDER BY seq').all(held)
      .map(({ seq }) => seq), [6, 7, 8]);
  } finally {
    db.close();
  }

  assert.equal((await tasks.cancelTask({ taskId: queued })).task.status, 'cancelled');
  await tasks.cancelTask({ taskId: held });
  await until(async () => (await tasks.listTasks({})).tasks.length === 3);
  const cancelled = await startTask(tasks, a, 'hold');
  await until(() => sends.get('hold') !== send);
  await tasks.cancelTask({ taskId: cancelled });
  assert.equal((await terminal(tasks, cancelled)).data.status, 'cancelled');
  const saved = await eventsFor(tasks, cancelled);
  await real.shutdown();

  const reopened = await start({ XINGZHOU_DESKTOP_TASK_EVENT_LIMIT: '1' });
  const restored = reopened.operations;
  const retained = (await restored.listTasks({})).tasks;
  assert.deepEqual(retained.map(task => [task.id, task.status]), [
    [cancelled, 'cancelled'], [complete, 'completed'], [failed, 'failed'],
  ]);
  assert.deepEqual((await eventsFor(restored, failed)).events, [failure]);
  const page = await eventsFor(restored, cancelled, saved.nextSeq - 1);
  assert.deepEqual(page.events, [saved.events.at(-1)]);
  assert.equal(page.nextSeq, saved.nextSeq);
  assert.equal(page.firstAvailableSeq, saved.nextSeq);
  assert.equal((await eventsFor(restored, cancelled, saved.nextSeq)).events.length, 0);
  const trimmed = new DatabaseSync(tasksFile, { readOnly: true });
  try {
    assert.equal(trimmed.prepare('SELECT count(*) AS n FROM task_events').get().n, 3);
  } finally {
    trimmed.close();
  }
  await reopened.shutdown();
  const reduced = (await start({ XINGZHOU_DESKTOP_TASK_HISTORY_LIMIT: '1' })).operations;
  assert.deepEqual((await reduced.listTasks({})).tasks.map(task => task.id), [cancelled]);
  const pruned = new DatabaseSync(tasksFile, { readOnly: true });
  try {
    assert.deepEqual(pruned.prepare('SELECT DISTINCT task_id FROM task_events').all().map(row => row.task_id), [cancelled]);
  } finally {
    pruned.close();
  }
});

test('旧库迁移保留事件窗口内的聊天原文，并标记已裁剪的内容', async t => {
  const { dirs: [a], tasksFile, start } = await fixture(t);
  const real = await start();
  const id = await startTask(real.operations, a, '旧版保存的任务目标');
  await terminal(real.operations, id);
  await real.shutdown();

  const db = new DatabaseSync(tasksFile);
  try {
    db.exec('DROP TABLE task_transcript');
  } finally {
    db.close();
  }

  const restored = (await start()).operations;
  const page = await restored.getTranscript({ taskId: id, afterSeq: 0 });
  assert.equal(page.legacyTruncated, true);
  assert.deepEqual(page.events.map(event => event.type), ['text_delta', 'terminal']);
  assert.equal(page.events[0].data.text, 'done');
  assert.equal(page.legacySummary[0].content, '旧版保存的任务目标');
  assert.match(page.legacySummary[1].content, /done/);
});

test('结束事件写入失败时保留上一事务，并在重启后标为中断', async t => {
  const { dirs: [a], tasksFile, start } = await fixture(t);
  const real = await start();
  const db = new DatabaseSync(tasksFile);
  try {
    db.exec(`CREATE TRIGGER reject_terminal BEFORE INSERT ON task_events
      WHEN json_extract(new.event, '$.type') = 'terminal'
      BEGIN SELECT RAISE(ABORT, 'fixture terminal write failure'); END`);
    const id = await startTask(real.operations, a, 'complete');
    await until(async () => {
      try {
        await real.operations.listTasks({});
      } catch (error) {
        assert.match(error.message, /任务数据库不可用/);
        return true;
      }
    });
    await assert.rejects(real.operations.startTask({ projectDir: a, prompt: 'must not start' }), /任务数据库不可用/);
    const row = db.prepare('SELECT snapshot FROM tasks WHERE id = ?').get(id);
    const snapshot = JSON.parse(row.snapshot);
    const events = db.prepare('SELECT event FROM task_events WHERE task_id = ? ORDER BY seq').all(id).map(row => JSON.parse(row.event));
    assert.equal(snapshot.record.status, 'running');
    assert.equal(snapshot.lastSeq, events.at(-1).seq);
    assert(!events.some(event => event.type === 'terminal' || event.data.status === 'completed'));
    db.exec('DROP TRIGGER reject_terminal');
    await real.shutdown();

    const restored = (await start()).operations;
    assert.equal((await restored.listTasks({})).tasks[0].status, 'interrupted');
    const replay = await eventsFor(restored, id, snapshot.lastSeq);
    assert.deepEqual(replay.events.map(event => [event.seq, event.type]), [
      [snapshot.lastSeq + 1, 'status'], [snapshot.lastSeq + 2, 'terminal'],
    ]);
    assert.match(replay.events.at(-1).data.error, /已中断/);
  } finally {
    db.close();
  }
});

test('数据库损坏、版本不支持或打不开时明确失败并保留原文件', async t => {
  for (const kind of ['坏文件', '未知版本', '是目录']) {
    await t.test(kind, async context => {
      const { dirs: [a], tasksFile, start } = await fixture(context);
      if (kind === '是目录') {
        await mkdir(tasksFile);
        await writeFile(join(tasksFile, 'sentinel'), 'keep');
      } else if (kind === '未知版本') {
        const db = new DatabaseSync(tasksFile);
        db.exec('PRAGMA user_version = 99');
        db.close();
      } else {
        await writeFile(tasksFile, 'not SQLite');
      }
      const original = kind === '是目录' ? join(tasksFile, 'sentinel') : tasksFile;
      const bytes = await readFile(original);
      const real = await start();
      await assert.rejects(real.operations.listTasks({}), /任务数据库不可用/);
      await assert.rejects(real.operations.startTask({ projectDir: a, prompt: 'must not start' }), /任务数据库不可用/);
      assert.deepEqual(await readFile(original), bytes);
      assert.equal((await real.getSettings()).projects[0].dir, a);
    });
  }
});

test('重启后真实任务预览、手改冲突、撤销和重复撤销', async t => {
  const { dirs: [a], tasksFile, userData, start } = await fixture(t);
  let real = await start();
  const target = join(a, 'target.txt');
  await writeFile(target, 'before');
  const taskId = await startTask(real.operations, a, 'edit');
  assert.equal((await terminal(real.operations, taskId)).data.status, 'completed');
  await real.shutdown();

  const manifest = join(userData, 'task-journals', taskId, 'journal.json');
  const original = await readFile(manifest, 'utf8');
  real = await start();
  let tasks = real.operations;
  const request = { taskId };
  assert.equal((await tasks.previewUndo(request)).kind, 'ready');
  assert.equal(await readFile(manifest, 'utf8'), original);
  assert.equal(await readFile(target, 'utf8'), 'after');
  await writeFile(target, 'manual');
  assert.equal((await tasks.previewUndo(request)).kind, 'conflict');
  assert.equal((await tasks.undoTask(request)).undone, false);
  assert.equal(await readFile(target, 'utf8'), 'manual');
  await writeFile(target, 'after');
  assert.equal((await tasks.undoTask(request)).undone, true);
  assert.equal(await readFile(target, 'utf8'), 'before');
  assert.deepEqual((await tasks.getDiff(request)).files, []);
  await real.shutdown();

  real = await start();
  tasks = real.operations;
  assert.match((await tasks.previewUndo(request)).reason, /已撤销/);
  await writeFile(target, 'after');
  assert.equal((await tasks.undoTask(request)).undone, false);
  assert.equal(await readFile(target, 'utf8'), 'after');
  assert(!original.includes(fixtureKey));
  const secret = await readFile(join(userData, 'task-journal.key'));
  const database = await readFile(tasksFile);
  assert(!database.includes(fixtureKey));
  assert(!database.includes(secret));
  assert(!Buffer.from(original).includes(secret));
});

test('历史仍可读：旧任务无备份，持久任务拒绝换目录、解绑和备份路径替换', async t => {
  const { dirs: [a, b], tasksFile, userData, start } = await fixture(t);
  let real = await start();
  await writeFile(join(a, 'target.txt'), 'before');
  await writeFile(join(b, 'target.txt'), 'before');
  const legacy = await startTask(real.operations, a, 'edit');
  await terminal(real.operations, legacy);
  const taskId = await startTask(real.operations, b, 'edit');
  await terminal(real.operations, taskId);
  await real.shutdown();

  const db = new DatabaseSync(tasksFile);
  db.prepare("UPDATE tasks SET snapshot = json_set(json_remove(snapshot, '$.journalKey'), '$.backupDir', ?) WHERE id = ?")
    .run(join(userData, 'task-journals', taskId), legacy);
  db.close();
  real = await start();
  const tasks = real.operations;
  assert.equal((await tasks.getDiff({ taskId: legacy })).files.length, 1);
  assert.match((await tasks.previewUndo({ taskId: legacy })).reason, /没有持久备份/);
  assert.equal((await tasks.undoTask({ taskId: legacy })).undone, false);

  const request = { taskId };
  const root = join(userData, 'task-journals');
  await rename(root, root + '.moved');
  await symlink(root + '.moved', root, 'dir');
  assert.match((await tasks.previewUndo(request)).reason, /无法安全读取/);
  assert.equal((await tasks.undoTask(request)).undone, false);
  await rm(root);
  await rename(root + '.moved', root);

  const key = join(userData, 'task-journal.key');
  await rename(key, key + '.moved');
  await symlink(key + '.moved', key);
  assert.match((await tasks.previewUndo(request)).reason, /无法安全读取/);
  assert.equal((await tasks.undoTask(request)).undone, false);
  await rm(key);
  await rename(key + '.moved', key);

  await rename(b, b + '.old');
  await mkdir(b);
  await writeFile(join(b, 'target.txt'), 'after');
  assert.match((await tasks.previewUndo(request)).reason, /目录已更换/);
  assert.equal((await tasks.undoTask(request)).undone, false);
  assert.equal(await readFile(join(b, 'target.txt'), 'utf8'), 'after');
  await real.removeProject(b);
  assert.match((await tasks.previewUndo(request)).reason, /项目已解绑/);
});

test('裁剪仅回收成功删除的历史所拥有的目录，失败、旧记录和孤立目录均保留', async t => {
  const { dirs: [a, b], tasksFile, userData, start } = await fixture(t);
  let real = await start();
  await writeFile(join(a, 'target.txt'), 'before');
  await writeFile(join(b, 'target.txt'), 'before');
  const old = await startTask(real.operations, a, 'edit');
  await terminal(real.operations, old);
  const legacy = await startTask(real.operations, a, 'complete');
  await terminal(real.operations, legacy);
  const kept = await startTask(real.operations, b, 'edit');
  await terminal(real.operations, kept);
  await real.shutdown();

  const root = join(userData, 'task-journals');
  const oldDir = join(root, old);
  const keptDir = join(root, kept);
  const legacyDir = join(root, legacy);
  const stray = join(root, 'user-files');
  await mkdir(stray);
  await writeFile(join(stray, 'notes'), 'preserve');
  let db = new DatabaseSync(tasksFile);
  db.prepare("UPDATE tasks SET snapshot = json_set(json_remove(snapshot, '$.journalKey'), '$.backupDir', ?) WHERE id = ?")
    .run(keptDir, legacy);
  db.exec("CREATE TRIGGER fail_prune BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT, 'fixture prune failure'); END");
  db.close();

  real = await start({ XINGZHOU_DESKTOP_TASK_HISTORY_LIMIT: '1' });
  await assert.rejects(real.operations.listTasks({}), /任务数据库不可用/);
  await access(join(oldDir, 'journal.json'));
  await real.shutdown();
  db = new DatabaseSync(tasksFile);
  assert(db.prepare('SELECT id FROM tasks WHERE id = ?').get(old));
  db.exec('DROP TRIGGER fail_prune');
  db.close();

  real = await start({ XINGZHOU_DESKTOP_TASK_HISTORY_LIMIT: '1' });
  assert.deepEqual((await real.operations.listTasks({})).tasks.map(task => task.id), [kept]);
  await assert.rejects(access(oldDir), { code: 'ENOENT' });
  await access(join(keptDir, 'journal.json'));
  await access(join(legacyDir, 'journal.json'));
  assert.equal(await readFile(join(stray, 'notes'), 'utf8'), 'preserve');
  assert.equal((await real.operations.previewUndo({ taskId: kept })).kind, 'ready');
  db = new DatabaseSync(tasksFile, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT id FROM tasks WHERE id = ?').get(old), undefined);
  } finally {
    db.close();
  }
});

test('历史裁剪验证清单与目录完整归属后才删除文件', async t => {
  for (const scenario of ['同名规则的额外文件', '篡改清单', '备份被换成软链', '同名备份被替换', '同内容替换备份', '同内容替换清单', '校验密钥缺失']) {
    await t.test(scenario, async subtest => {
      const { dirs: [a], tasksFile, userData, start } = await fixture(subtest);
      let real = await start();
      await writeFile(join(a, 'target.txt'), 'before');
      const old = await startTask(real.operations, a, 'edit');
      await terminal(real.operations, old);
      const kept = await startTask(real.operations, a, 'complete');
      await terminal(real.operations, kept);
      await real.shutdown();

      const dir = join(userData, 'task-journals', old);
      const manifest = join(dir, 'journal.json');
      const parsed = JSON.parse(await readFile(manifest, 'utf8'));
      const backup = join(dir, parsed.entries[0].backupPath);
      const extra = join(dir, 'before-12345678-1234-1234-1234-123456789abc.txt');
      const outside = join(a, 'target.txt');
      if (scenario === '同名规则的额外文件') {
        assert.notEqual(extra, backup);
        await writeFile(extra, 'user file');
      } else if (scenario === '篡改清单') {
        parsed.entries[0].afterHash = '0'.repeat(64);
        await writeFile(manifest, JSON.stringify(parsed));
      } else if (scenario === '备份被换成软链') {
        await rm(backup);
        await symlink(outside, backup);
      } else if (scenario === '同名备份被替换') {
        await writeFile(backup, 'manual');
      } else if (scenario.startsWith('同内容替换')) {
        const file = scenario === '同内容替换备份' ? backup : manifest;
        await writeFile(file + '.new', await readFile(file));
        await rename(file + '.new', file);
      } else {
        await rm(join(userData, 'task-journal.key'));
      }
      const names = (await readdir(dir)).sort();
      const snapshot = async () => Promise.all(names.map(name => {
        const file = join(dir, name);
        return scenario === '备份被换成软链' && file === backup ? readlink(file) : readFile(file, 'utf8');
      }));
      const before = await snapshot();

      real = await start({ XINGZHOU_DESKTOP_TASK_HISTORY_LIMIT: '1' });
      assert.deepEqual((await real.operations.listTasks({})).tasks.map(task => task.id), [kept]);
      const db = new DatabaseSync(tasksFile, { readOnly: true });
      try {
        assert.equal(db.prepare('SELECT id FROM tasks WHERE id = ?').get(old), undefined);
      } finally {
        db.close();
      }
      assert.deepEqual((await readdir(dir)).sort(), names);
      assert.deepEqual(await snapshot(), before);
      assert.equal(await readFile(outside, 'utf8'), 'after');
    });
  }
});

test('重启后可对历史任务继续追问，并复用同一份改动记录一并撤销', async t => {
  const { dirs: [a], requests, start } = await fixture(t);
  await writeFile(join(a, 'target.txt'), 'before');

  let real = await start();
  const taskId = await startTask(real.operations, a, 'edit');
  await terminal(real.operations, taskId);
  assert.equal(await readFile(join(a, 'target.txt'), 'utf8'), 'after');
  const firstTurnSeq = (await real.operations.getEvents({ taskId, afterSeq: 0 })).nextSeq;
  await real.shutdown();

  real = await start();
  await real.operations.replyToTask({ taskId, message: 'edit-followup' });
  await until(async () => {
    const page = await real.operations.getEvents({ taskId, afterSeq: firstTurnSeq });
    return page.events.find(event => event.type === 'terminal');
  });
  assert.equal(await readFile(join(a, 'target.txt'), 'utf8'), 'after-2');

  const followUpRequest = requests.find(item => item.prompt === 'edit-followup');
  assert(followUpRequest);
  assert.deepEqual(
    followUpRequest.messages.filter(message => message.role === 'user').map(message => message.content),
    ['edit', 'edit-followup'],
  );
  assert(followUpRequest.messages.some(message => message.role === 'assistant' && message.content.includes('done')));

  const preview = await real.operations.previewUndo({ taskId });
  assert.equal(preview.kind, 'ready');
  assert.deepEqual(await real.operations.undoTask({ taskId }), { taskId, undone: true });
  assert.equal(await readFile(join(a, 'target.txt'), 'utf8'), 'before');
});

test('聊天正文独立于工具日志裁剪，待处理指令与对话均可跨重启恢复', async t => {
  const { dirs: [a], requests, sends, start } = await fixture(t);
  let real = await start({ XINGZHOU_DESKTOP_TASK_EVENT_LIMIT: '2' });
  const id = await startTask(real.operations, a, 'hold');
  const send = await until(() => sends.get('hold'));
  for (let i = 0; i < 6; i++) send(`正文-${i}。`);
  const archive = await until(async () => {
    const page = await real.operations.getTranscript({ taskId: id, afterSeq: 0, limit: 1 });
    const remaining = await real.operations.getTranscript({ taskId: id, afterSeq: page.nextSeq });
    return remaining.events.length === 5 ? { page, remaining } : false;
  });
  assert.equal(archive.page.hasMore, true);
  assert.equal(archive.page.events[0].data.text, '正文-0。');
  assert.equal(archive.remaining.events.at(-1).data.text, '正文-5。');
  assert.equal((await eventsFor(real.operations, id)).events.length, 2);
  const queued = await real.operations.replyToTask({ taskId: id, message: '停止后仍然保留' });
  const pending = queued.task.pendingInstructions[0];
  await real.operations.cancelTask({ taskId: id });
  await terminal(real.operations, id);
  await real.shutdown();

  real = await start({ XINGZHOU_DESKTOP_TASK_EVENT_LIMIT: '1' });
  const restored = (await real.operations.listTasks({})).tasks.find(task => task.id === id);
  assert.deepEqual(restored.pendingInstructions, [pending]);
  const transcript = await real.operations.getTranscript({ taskId: id, afterSeq: 0 });
  assert.deepEqual(transcript.events.filter(event => event.type === 'text_delta').map(event => event.data.text),
    Array.from({ length: 6 }, (_, i) => `正文-${i}。`));
  const after = transcript.nextSeq;
  await real.operations.replyToTask({ taskId: id, message: '现在继续' });
  await until(async () => (await eventsFor(real.operations, id, after)).events.find(event => event.type === 'terminal'));
  const next = requests.find(request => request.prompt === '现在继续');
  assert.deepEqual(next.messages.filter(message => message.role === 'user').map(message => message.content),
    ['hold', '停止后仍然保留', '现在继续']);
  assert(next.messages.some(message => message.role === 'assistant' && message.content.includes('正文-0。')));
});
