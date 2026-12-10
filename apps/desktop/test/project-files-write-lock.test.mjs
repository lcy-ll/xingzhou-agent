import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { buildDesktopMain } from './project-files-harness.mjs';

const { createEngineTasks, createProjectFiles } = await buildDesktopMain();
const path = 'draft.txt';
const seed = 'original\n';
const text = 'draft\n';

function gate() {
  const entered = Promise.withResolvers();
  const released = Promise.withResolvers();
  return {
    entered: entered.promise,
    release: released.resolve,
    async pause() {
      entered.resolve();
      await released.promise;
    },
  };
}

function hookFs(t, name, hook) {
  const original = fs[name];
  const mock = t.mock.method(fs, name, (...args) => hook(original, ...args));
  syncBuiltinESMExports();
  return () => {
    mock.mock.restore();
    syncBuiltinESMExports();
  };
}

async function withProjects(t, run) {
  const root = await fs.mkdtemp(join(tmpdir(), 'xingzhou-file-write-lock-'));
  const real = createEngineTasks({
    XINGZHOU_MODEL_NAME: 'local-test',
    XINGZHOU_MODEL_API_KEY: 'unused',
    XINGZHOU_MODEL_BASE_URL: 'http://127.0.0.1:1/v1',
    XINGZHOU_DESKTOP_CONCURRENCY: '1',
  });
  const files = createProjectFiles(real);
  const requests = new Map();
  const saveIds = [];
  function reached(prompt) {
    if (!requests.has(prompt)) requests.set(prompt, Promise.withResolvers());
    return requests.get(prompt);
  }
  // 使用真实调度器和引擎，直接接管 fetch，模型请求全程留在进程内。
  t.mock.method(globalThis, 'fetch', async (url, { body, signal }) => {
    assert.equal(url, 'http://127.0.0.1:1/v1/chat/completions');
    const prompt = JSON.parse(body).messages.find(message => message.role === 'user').content;
    reached(prompt).resolve();
    await new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  try {
    const dirs = [];
    for (const relative of ['parent', 'parent/child', 'parent/child-extra']) {
      const dir = join(root, relative);
      await fs.mkdir(dir);
      await fs.writeFile(join(dir, path), seed);
      dirs.push((await real.addProject(dir)).dir);
    }
    const [parent, child, sibling] = dirs;
    await run({
      real, files, parent, child, sibling,
      async draft(projectDir) {
        const { hash: baseHash } = await files.readFile({ projectDir, path });
        return { projectDir, path, text, baseHash };
      },
      async save(request) {
        const { saveId } = await files.saveFile(request);
        saveIds.push(saveId);
        return { projectDir: request.projectDir, saveId };
      },
      async start(projectDir, prompt) {
        return (await real.operations.startTask({ projectDir, prompt })).task;
      },
      atModel: prompt => reached(prompt).promise,
      async cancel(task) {
        await real.operations.cancelTask({ taskId: task.id });
        const signal = AbortSignal.timeout(3000);
        while (task.status === 'running') await delay(1, undefined, { signal });
        assert.equal(task.status, 'cancelled');
      },
    });
  } finally {
    await real.shutdown();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
    await Promise.all(saveIds.map(id => fs.rm(join(tmpdir(), 'xingzhou', 'manual', id), { recursive: true, force: true })));
  }
}

test('运行中的父子任务双向阻止手动保存与撤销，浏览和预览仍可用', async t => {
  await withProjects(t, async ({ files, parent, child, draft, save, start, atModel, cancel }) => {
    for (const [writing, running] of [[parent, child], [child, parent]]) {
      const record = await save(await draft(writing));
      const retry = { ...await draft(writing), text: 'new draft\n' };
      const task = await start(running, writing);
      await atModel(writing);

      assert.equal((await files.listFiles({ projectDir: writing })).entries.some(entry => entry.path === path), true);
      assert.equal((await files.readFile(retry)).text, text);
      assert.equal((await files.previewSave(retry)).kind, 'ready');
      assert.equal((await files.previewFileUndo(record)).kind, 'ready');
      await assert.rejects(files.saveFile(retry), /父子目录正在运行任务或写入文件/);
      await assert.rejects(files.undoFileSave(record), /父子目录正在运行任务或写入文件/);
      assert.equal(await fs.readFile(join(writing, path), 'utf8'), text);

      await cancel(task);
      // 取消结算后，重用被拒绝时的草稿与指纹。
      assert.equal((await files.undoFileSave(await save(retry))).undone, true);
      assert.equal((await files.undoFileSave(record)).undone, true);
      assert.equal(await fs.readFile(join(writing, path), 'utf8'), seed);
    }
  });
});

test('手动保存先于目录身份复核占用，到磁盘写入结算后才放行重叠任务', async t => {
  await withProjects(t, async ({ parent, child, sibling, draft, save, start, atModel, cancel }) => {
    const request = await draft(child);
    const identity = gate();
    const settlement = gate();
    const target = join(child, path);
    let renamed = false;
    const restoreStat = hookFs(t, 'stat', async (stat, file, options) => {
      if (file === child && options?.bigint) await identity.pause();
      return stat(file, options);
    });
    const restoreRename = hookFs(t, 'rename', async (rename, from, to) => {
      await rename(from, to);
      if (to === target) renamed = true;
    });
    const restoreRead = hookFs(t, 'readFile', async (readFile, file, ...args) => {
      if (renamed && file === target) await settlement.pause();
      return readFile(file, ...args);
    });
    const pending = save(request);
    try {
      await identity.entered;
      const parallel = await start(sibling, 'sibling during save');
      assert.equal(parallel.status, 'running', '手动写入不占 Agent 并发名额');
      await atModel(parallel.prompt);
      await cancel(parallel);
      const next = await start(parent, 'parent after settlement');
      assert.equal(next.status, 'queued');
      identity.release();
      await settlement.entered;
      assert.equal(next.status, 'queued');
      settlement.release();
      await pending;
      await atModel(next.prompt);
      assert.equal(await fs.readFile(target, 'utf8'), text);
      await cancel(next);
    } finally {
      identity.release();
      settlement.release();
      await pending.catch(() => {});
      restoreRead();
      restoreRename();
      restoreStat();
    }
  });
});

test('较早排队的父目录任务阻止后到的兄弟目录人工写入，取消排队后可继续保存', async t => {
  await withProjects(t, async ({ files, child, parent, sibling, draft, save, start, atModel, cancel }) => {
    const record = await save(await draft(sibling));
    const retry = { ...await draft(sibling), text: 'another draft\n' };
    const held = await start(child, 'hold child');
    await atModel(held.prompt);
    const queued = await start(parent, 'older parent');
    assert.equal(queued.status, 'queued');

    await assert.rejects(files.saveFile(retry), /已有任务排队/);
    await assert.rejects(files.undoFileSave(record), /已有任务排队/);
    assert.equal(await fs.readFile(join(sibling, path), 'utf8'), text);

    await cancel(queued);
    assert.equal(queued.status, 'cancelled');
    assert.equal((await files.undoFileSave(await save(retry))).undone, true);
    assert.equal((await files.undoFileSave(record)).undone, true);
    assert.equal(held.status, 'running');
  });
});

test('指纹冲突、保护拒绝和原子写入失败保留原字节并推进队列', async t => {
  await withProjects(t, async ({ files, parent, child, draft, save, start, atModel, cancel }) => {
    const target = join(child, path);
    const protectedPath = join(child, '.git', 'config');
    await fs.mkdir(join(child, '.git'));
    await fs.writeFile(protectedPath, 'protected\n');
    const retry = await draft(child);

    for (const [request, error] of [
      [{ ...retry, baseHash: 'stale' }, /在打开之后被其他程序改过/],
      [{ ...retry, path: '.git/config' }, /受保护目录/],
      [retry, /保存失败.*injected rename failure/],
    ]) {
      const identity = gate();
      const restoreStat = hookFs(t, 'stat', async (stat, file, options) => {
        if (file === child && options?.bigint) await identity.pause();
        return stat(file, options);
      });
      const restoreRename = hookFs(t, 'rename', (rename, from, to) => {
        if (to === target) throw new Error('injected rename failure');
        return rename(from, to);
      });
      const rejected = assert.rejects(files.saveFile(request), error);
      try {
        await identity.entered;
        const next = await start(parent, error.source);
        assert.equal(next.status, 'queued');
        identity.release();
        await rejected;
        await atModel(next.prompt);
        assert.equal(await fs.readFile(target, 'utf8'), seed);
        assert.equal(await fs.readFile(protectedPath, 'utf8'), 'protected\n');
        assert.equal((await fs.readdir(child)).some(file => file.startsWith('.xingzhou-write-')), false);
        await cancel(next);
      } finally {
        identity.release();
        await rejected.catch(() => {});
        restoreRename();
        restoreStat();
      }
    }

    // 同一份草稿可以成功重试。外部修改后的撤销冲突和写失败都不能冒充恢复成功。
    const failedUndo = await save(retry);
    const restoreRename = hookFs(t, 'rename', (rename, from, to) => {
      if (to === target) throw new Error('injected undo failure');
      return rename(from, to);
    });
    try {
      assert.equal((await files.undoFileSave(failedUndo)).undone, false);
    } finally {
      restoreRename();
    }
    assert.equal((await files.undoFileSave(failedUndo)).undone, false);
    assert.equal(await fs.readFile(target, 'utf8'), text);

    const conflict = await save({ ...await draft(child), text: 'second save\n' });
    const outside = Buffer.from([0xef, 0xbb, 0xbf, 0x78, 0x0d, 0x0a]);
    await fs.writeFile(target, outside);
    assert.equal((await files.undoFileSave(conflict)).undone, false);
    assert.deepEqual(await fs.readFile(target), outside);

    const after = await start(parent, 'after failed undos');
    assert.equal(after.status, 'running');
    await atModel(after.prompt);
  });
});

test('退出等待刚登记的手动撤销结算，取消运行中和排队任务且拒绝新写入', async t => {
  await withProjects(t, async ({ real, files, parent, child, sibling, draft, save, start, atModel, cancel }) => {
    const record = await save(await draft(child));
    const retry = await draft(child);
    const active = await start(sibling, 'active during shutdown');
    await atModel(active.prompt);
    const writing = gate();
    const restoreRename = hookFs(t, 'rename', async (rename, from, to) => {
      if (to === join(child, path)) await writing.pause();
      await rename(from, to);
    });
    const pending = files.undoFileSave(record);
    const next = start(parent, 'queued during shutdown');
    let closed = false;
    const shutdown = real.shutdown().then(() => { closed = true; });
    try {
      await writing.entered;
      const queued = await next;
      const { events } = await real.operations.getEvents({ taskId: queued.id, afterSeq: 0 });
      assert.deepEqual(events.filter(event => event.type === 'status').map(event => event.data.status), ['queued', 'cancelled']);
      await cancel(active);
      assert.equal(closed, false);
      assert.equal(await fs.readFile(join(child, path), 'utf8'), text);
      await assert.rejects(files.saveFile(retry), /正在退出/);
      await assert.rejects(files.undoFileSave(record), /正在退出/);
      writing.release();
      assert.equal((await pending).undone, true);
      await shutdown;
      assert.equal(active.status, 'cancelled');
      assert.equal(await fs.readFile(join(child, path), 'utf8'), seed);
    } finally {
      writing.release();
      await Promise.allSettled([pending, shutdown]);
      restoreRename();
    }
  });
});
