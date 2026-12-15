import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { hiddenWindowEnv, visibleUi } from './visible-ui-guard.mjs';

const run = promisify(execFile);
const fixture = fileURLToPath(new URL('./fixture.cjs', import.meta.url));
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

function isolatedEnv(root) {
  const env = { ...process.env, HOME: root, CFFIXED_USER_HOME: root, TMPDIR: root, TEMP: root, TMP: root };
  for (const name of Object.keys(env)) {
    if (name.startsWith('XINGZHOU_') || name === 'ELECTRON_RUN_AS_NODE') delete env[name];
  }
  return env;
}

for (const scenario of ['engine', 'demo', 'sidebar', 'commands', 'commands-custom', 'commands-invalid']) {
  test(`Electron main → preload → renderer: ${scenario} [${visibleUi ? 'visible' : 'hidden'} window]`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'xingzhou-electron-'));
    try {
      const env = { ...isolatedEnv(root), ...hiddenWindowEnv };
      const { stdout } = await run(electron, [fixture, scenario, root], { cwd: root, env, timeout: 45_000 });
      assert(stdout.includes(`Verified Electron ${scenario}`));
    } catch (error) {
      throw new Error(error.message);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('Electron model settings lifecycle [hidden window]', { skip: !['darwin', 'win32'].includes(process.platform) }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'xingzhou-model-settings-'));
  const modelFixture = fileURLToPath(new URL('./model-settings-fixture.cjs', import.meta.url));
  const seen = [];
  let heldResponse;
  const keys = { first: 'fixture-first-private', second: 'fixture-second-private' };
  const server = createServer(async (request, response) => {
    if (request.url === '/release') {
      if (!heldResponse) {
        response.writeHead(409).end();
        return;
      }
      const tool = { index: 0, id: 'echoed-path', function: {
        name: 'read_file', arguments: JSON.stringify({ path: keys.first }),
      } };
      const chunk = { choices: [{ delta: { tool_calls: [tool] }, finish_reason: 'tool_calls' }] };
      heldResponse.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      heldResponse = undefined;
      response.writeHead(204).end();
      return;
    }
    if (request.method === 'GET' && request.url?.endsWith('/models')) {
      const endpoint = request.url.split('/')[1];
      const key = keys[endpoint];
      if (!key || request.headers.authorization !== `Bearer ${key}`) {
        response.writeHead(401, { 'content-type': 'text/plain' }).end(request.headers.authorization ?? 'missing');
        return;
      }
      const catalog = endpoint === 'first'
        ? [{ id: 'fixture-z' }, { id: 'fixture-a' }, { id: key }]
        : [{ id: 'fixture-b' }];
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ object: 'list', data: catalog }));
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    const { model, messages } = JSON.parse(body);
    const prompt = messages.find(message => message.role === 'user').content;
    const endpoint = request.url.split('/')[1];
    const key = keys[endpoint];
    seen.push({ endpoint, prompt, model, valid: !!key && request.headers.authorization === `Bearer ${key}` });
    if (prompt === 'unknown-model-404') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: `The model '${model}' does not exist for key ${key}` } }));
      return;
    }
    if (prompt === 'rejected-by-provider' || !key) {
      response.writeHead(401).end(request.headers.authorization);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (content, finish_reason = null) => response.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason }] })}\n\n`);
    if (prompt === 'hold-first' && !messages.some(message => message.role === 'tool')) {
      heldResponse = response;
      send('holding request open');
      return;
    }
    send(`echo: ${key.slice(0, 13)}`);
    send(key.slice(13), 'stop');
    response.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const env = { ...isolatedEnv(root), XINGZHOU_TEST_HIDDEN: '1' };
    for (const phase of ['configure', 'restore', 'cleared']) {
      const { stderr, stdout } = await run(electron, [modelFixture, phase, root, origin], { cwd: root, env, timeout: 45_000 });
      for (const key of [...Object.values(keys), 'fixture-env-private']) {
        assert.equal((stderr + stdout).includes(key), false, 'console output contained a plaintext credential');
      }
      assert(stdout.includes(`Verified model settings ${phase}`));
    }
    assert.deepEqual(seen, [
      { endpoint: 'first', prompt: 'hold-first', model: 'fixture-a', valid: true },
      { endpoint: 'first', prompt: 'hold-first', model: 'fixture-a', valid: true },
      { endpoint: 'first', prompt: 'queued-first', model: 'fixture-a', valid: true },
      { endpoint: 'second', prompt: 'uses-second', model: 'fixture-b', valid: true },
      { endpoint: 'second', prompt: 'rejected-by-provider', model: 'fixture-b', valid: true },
      { endpoint: 'second', prompt: 'unknown-model-404', model: 'fixture-b', valid: true },
      { endpoint: 'second', prompt: 'restored-second', model: 'fixture-b', valid: true },
    ]);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
