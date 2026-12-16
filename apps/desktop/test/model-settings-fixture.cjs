const assert = require('node:assert/strict');
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { mkdir, readFile, writeFile, realpath } = require('node:fs/promises');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, safeStorage, ipcMain } = require('electron');

const [phase, root, origin] = process.argv.slice(-3);
const secrets = ['fixture-first-private', 'fixture-second-private', 'fixture-env-private'];
const [keyA, keyB, envKey] = secrets;
let window;
let available = true;

function checkNoKeys(value) {
  for (const key of secrets) assert.equal(String(value).includes(key), false, 'plaintext credential was exposed');
}

async function until(description, read) {
  for (let i = 0; i < 250; i++) {
    const value = await read();
    if (value) return value;
    await delay(40);
  }
  throw new Error(`Timed out: ${description}`);
}

const script = source => window.webContents.executeJavaScript(source);
const invoke = (method, request) => script(`window.desktopTasks[${JSON.stringify(method)}](${JSON.stringify(request) ?? ''})`);
async function click(selector) {
  await until(selector, () => script(`(() => {
    const target = document.querySelector(${JSON.stringify(selector)});
    if (!target || target.disabled) return false;
    target.click();
    return true;
  })()`));
}

async function main() {
  // Replace the Electron storage boundary with test-only encryption before loading main.
  // No calls into the machine's Keychain or DPAPI, including the availability probe.
  app.commandLine.appendSwitch('use-mock-keychain');
  const cryptoKey = Buffer.alloc(32, 42);
  safeStorage.isAsyncEncryptionAvailable = async () => available;
  safeStorage.encryptStringAsync = async key => {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', cryptoKey, nonce);
    const data = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), data]);
  };
  safeStorage.decryptStringAsync = async data => {
    const decipher = createDecipheriv('aes-256-gcm', cryptoKey, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    return { result: Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString(), shouldReEncrypt: false };
  };

  for (const name of ['userData', 'sessionData', 'logs', 'crashDumps']) {
    await mkdir(join(root, name), { recursive: true });
    app.setPath(name, join(root, name));
  }
  const projectDir = await realpath(root);
  const dataDir = app.getPath('userData');
  const settingsFile = join(dataDir, 'model-settings.json');
  await writeFile(join(dataDir, 'projects.json'), JSON.stringify({ version: 1, projects: [projectDir] }));
  if (phase !== 'configure') Object.assign(process.env, {
    XINGZHOU_MODEL_NAME: 'environment-model',
    XINGZHOU_MODEL_API_KEY: envKey,
    XINGZHOU_MODEL_BASE_URL: origin + '/env',
  });
  const created = once(app, 'browser-window-created');
  require('../dist/main.cjs');
  [, window] = await created;
  if (window.isVisible()) {
    window.hide();
    throw new Error('Model settings test started a visible window');
  }
  await until('bridge', () => script('Boolean(window.desktopTasks)'));

  const settings = async () => {
    const result = await invoke('getSettings');
    checkNoKeys(JSON.stringify(result));
    assert.equal(Object.hasOwn(result.model, 'apiKey'), false);
    return result;
  };
  const start = async prompt => (await invoke('startTask', { projectDir, prompt })).task;
  const history = taskId => invoke('getEvents', { taskId, afterSeq: 0 });
  const finish = async (taskId, expected = 'completed') => {
    const { events } = await until('terminal event', async () => {
      const result = await history(taskId);
      return result.events.some(event => event.type === 'terminal') && result;
    });
    assert.equal(events.at(-1).data.status, expected);
    checkNoKeys(JSON.stringify(events));
    return events;
  };
  const save = request => invoke('saveModelSettings', request);
  const configA = { name: 'fixture-a', baseUrl: origin + '/first', apiKey: keyA };
  const configB = { name: 'fixture-b', baseUrl: origin + '/second', apiKey: keyB };

  if (phase === 'configure') {
    assert.equal((await settings()).model.source, 'none');
    await assert.rejects(start('never-send'), /模型连接/);
    const handler = ipcMain._invokeHandlers.get('desktop:save-model-settings');
    assert.throws(() => handler({ sender: window.webContents, senderFrame: {} }, configA), /请求来源无效/);
    const listHandler = ipcMain._invokeHandlers.get('desktop:list-models');
    assert.throws(() => listHandler({ sender: window.webContents, senderFrame: {} }, { baseUrl: configA.baseUrl }), /请求来源无效/);
    const selectHandler = ipcMain._invokeHandlers.get('desktop:select-model');
    assert.throws(() => selectHandler({ sender: window.webContents, senderFrame: {} }, { name: 'fixture-z' }), /请求来源无效/);
    const revealHandler = ipcMain._invokeHandlers.get('desktop:reveal-model-provider-key');
    assert.throws(() => revealHandler({ sender: window.webContents, senderFrame: {} }, { id: 'default' }), /请求来源无效/);
    const testConnHandler = ipcMain._invokeHandlers.get('desktop:test-model-connection');
    assert.throws(() => testConnHandler({ sender: window.webContents, senderFrame: {} }, { baseUrl: configA.baseUrl }), /请求来源无效/);
    await assert.rejects(invoke('selectModel', { name: 'fixture-z' }), /模型连接/);
    await assert.rejects(invoke('listModels', { baseUrl: 'file:///tmp/model' }), /Base URL/);
    await assert.rejects(invoke('listModels', { baseUrl: configA.baseUrl, apiKey: keyB }), /HTTP 401/);

    const rejectSave = (request, message) => assert.rejects(save(request), error => {
      checkNoKeys(error.message);
      return message.test(error.message);
    });
    await rejectSave({ ...configA, name: ' ' }, /模型名称/);
    await rejectSave({ ...configA, apiKey: '' }, /API Key/);
    await rejectSave({ ...configA, apiKey: keyA + '\n' }, /API Key/);
    await rejectSave({ ...configA, apiKey: keyA.repeat(310) }, /API Key/);
    await rejectSave({ ...configA, baseUrl: 'file:///tmp/model' }, /Base URL/);
    await rejectSave({ ...configA, baseUrl: `https://host/v1?token=${keyA}` }, /Base URL/);
    await rejectSave({ ...configA, name: keyA }, /不能包含 API Key/);
    await rejectSave({ ...configA, extra: keyA }, /格式无效/);
    available = false;
    await rejectSave(configA, /系统加密不可用/);
    await assert.rejects(readFile(settingsFile), { code: 'ENOENT' });
    assert.equal((await settings()).model.source, 'none');
    available = true;

    await click('.settings-button');
    await until('settings dialog open', () => script('Boolean(document.querySelector(".settings-dialog[open]"))'));
    // 验证「常规」页字号设置实时生效并写入 localStorage
    await click('.settings-nav-item:nth-of-type(1)');
    await until('general panel shown', () => script('Boolean(document.querySelector(\'[aria-label="界面字号"]\'))'));
    await click('[aria-label="界面字号"] button:nth-of-type(3)');
    assert.equal(await script('getComputedStyle(document.documentElement).getPropertyValue("--ui-font-size").trim()'), '14px');

    // 切回「模型」页，点击「＋ 添加模型提供商」配置自定义提供商并拉取模型列表
    await click('.settings-nav-item:nth-of-type(2)');
    await click('.provider-add-button');
    await script(`(() => {
      const setField = (selector, value) => {
        const input = document.querySelector(selector);
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setValue.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setField('.model-dialog input[name="providerLabel"]', '本机');
      setField('.model-dialog input[name="baseUrl"]', ${JSON.stringify(configA.baseUrl)});
      setField('.model-dialog input[name="apiKey"]', ${JSON.stringify(keyA)});
    })()`);
    await click('.test-connection-button');
    await until('connection test succeeds', () => script('document.querySelector(".model-dialog [role=status]")?.textContent.includes("连接成功")'));
    await click('.fetch-models-button');
    await until('fetched model options rendered', () => script('document.querySelectorAll(".model-option").length === 2'));
    assert.deepEqual(
      await script('[...document.querySelectorAll(".model-option span")].map(node => node.textContent)'),
      ['fixture-a', 'fixture-z'],
    );
    await click('.model-option');
    assert.equal(await script('document.querySelector(\'.model-dialog input[name="modelName"]\').value'), configA.name);
    // 展开 fixture-a 的参数卡片，设置上下文窗口、最大输出与推理等级并保存
    await click('[aria-label="配置 fixture-a 参数"]');
    await until('model card expanded', () => script('Boolean(document.querySelector(".model-card-body"))'));
    await script(`(() => {
      const inputs = [...document.querySelectorAll('.model-card-body .model-card-grid input')];
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      // inputs: [0]=ID, [1]=显示名称, [2]=上下文窗口, [3]=最大输出 token 数
      setValue.call(inputs[2], '1M');
      inputs[2].dispatchEvent(new Event('input', { bubbles: true }));
      setValue.call(inputs[3], '128K');
      inputs[3].dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await click('[aria-label="启用 fixture-a 推理等级"]');
    await until('reasoning editor visible', () => script('Boolean(document.querySelector(".model-reasoning-editor"))'));
    await click('.model-dialog .primary');
    await until('settings dialog closed after save', () => script('!document.querySelector(".settings-dialog[open]")'));
    await until('composer enabled', () => script('!document.querySelector("#prompt").disabled'));
    assert.deepEqual((await settings()).model, { source: 'application', name: configA.name, baseUrl: configA.baseUrl, hasApiKey: true });
    const savedProvider = (await settings()).providers[0];
    assert.equal((await settings()).providers.length, 1);
    assert.equal(savedProvider.label, '本机');
    assert.deepEqual(savedProvider.models.map(item => item.id), ['fixture-a', 'fixture-z']);
    assert.equal(savedProvider.models[0].contextWindow, 1_000_000);
    assert.equal(savedProvider.models[0].maxOutputTokens, 128_000);
    assert.equal(savedProvider.models[0].reasoningEnabled, true);
    assert.deepEqual(await invoke('listModels', { baseUrl: configA.baseUrl }), { models: ['fixture-a', 'fixture-z'] });
    await until('composer model switcher shows active model', () => script('document.querySelector(".model-switcher-name")?.textContent === "fixture-a"'));
    await click('.model-switcher-trigger');
    await until('composer switcher lists models and reasoning chips', () => script(
      'document.querySelectorAll(".model-switcher-option").length === 2 && document.querySelectorAll(".model-switcher-reasoning button").length === 5',
    ));
    await click('.model-switcher-reasoning button:nth-of-type(3)');
    await until('reasoning effort updated to medium', () => script('document.querySelector(".model-switcher-effort")?.textContent === "medium"'));
    assert.equal((await settings()).providers[0].models[0].reasoningEffort, 'medium');
    await click('.model-switcher-option:nth-of-type(2)');
    await until('composer switcher closed and updated to fixture-z', () => script(
      '!document.querySelector(".model-switcher-popover") && document.querySelector(".model-switcher-name")?.textContent === "fixture-z"',
    ));
    // 直接从输入框底部的独立推理等级按钮为 fixture-z 选择「极致」(xhigh)，无需先去设置里开开关
    await click('.reasoning-switcher-trigger');
    await until('reasoning popover open', () => script('document.querySelectorAll(".reasoning-switcher-popover .model-switcher-option").length === 5'));
    await click('.reasoning-switcher-popover .model-switcher-option:nth-of-type(5)');
    await until('fixture-z reasoning effort updated to 极致', () => script(
      '!document.querySelector(".reasoning-switcher-popover") && document.querySelector(".model-switcher-effort")?.textContent === "极致"',
    ));
    assert.equal((await settings()).providers[0].models[1].reasoningEnabled, true);
    assert.equal((await settings()).providers[0].models[1].reasoningEffort, 'xhigh');
    assert.equal((await settings()).model.name, 'fixture-z');
    assert.equal(JSON.parse(await readFile(settingsFile, 'utf8')).connection.name, 'fixture-z');
    await click('.model-switcher-trigger');
    await click('.model-switcher-option:nth-of-type(1)');
    await until('composer switcher updated back to fixture-a', () => script('document.querySelector(".model-switcher-name")?.textContent === "fixture-a"'));

    // 重新打开「设置 → 模型 → 编辑」，验证已保存 API Key 默认掩码展示、点眼睛可显示明文、再点隐藏、测试连接可用
    await click('.settings-button');
    await until('settings dialog reopened', () => script('Boolean(document.querySelector(".settings-dialog[open]"))'));
    await click('.settings-nav-item:nth-of-type(2)');
    await click('.provider-card-actions .ghost');
    await until('edit provider form shown with masked key', () => script(
      'document.querySelector(\'.model-dialog input[name="apiKey"]\')?.type === "password" && document.querySelector(\'.model-dialog input[name="apiKey"]\')?.value.length > 0',
    ));
    await click('.api-key-toggle');
    await until('api key revealed as plaintext', () => script(
      `document.querySelector('.model-dialog input[name="apiKey"]')?.type === 'text' && document.querySelector('.model-dialog input[name="apiKey"]')?.value === ${JSON.stringify(keyA)}`,
    ));
    await click('.api-key-toggle');
    await until('api key hidden again', () => script(
      `document.querySelector('.model-dialog input[name="apiKey"]')?.type === 'password' && document.querySelector('.model-dialog input[name="apiKey"]')?.value !== ${JSON.stringify(keyA)}`,
    ));
    await click('.test-connection-button');
    await until('saved provider test connection succeeds', () => script('document.querySelector(".model-dialog [role=status]")?.textContent.includes("连接成功")'));
    // 点击「＋ 添加模型」时自动拉取并展示远端模型列表供直接点选
    await click('.model-name-actions button:nth-of-type(2)');
    await until('new model card shows remote model picker choices', () => script(
      'document.querySelectorAll(".model-id-choice").length === 2',
    ));
    await click('.model-id-choice');
    await until('remote model choice filled into new card and closed picker', () => script(
      '!document.querySelector(".model-id-picker") && document.querySelector(".model-card.expanded .model-id-input-wrap input")?.value === "fixture-a"',
    ));
    await click('.settings-close');
    await until('settings dialog closed after reveal check', () => script('!document.querySelector(".settings-dialog[open]")'));

    // 添加第二个自定义提供商，并从底部模型选择器一键切换提供商后再删除验证
    const secondAdded = await invoke('saveModelProvider', {
      label: '崇澈', name: configB.name, baseUrl: configB.baseUrl, apiKey: keyB, activate: false,
    });
    assert.equal(secondAdded.providers.length, 2);
    assert.equal(secondAdded.model.name, configA.name);
    const secondProviderId = secondAdded.providers.find(item => item.label === '崇澈').id;
    const activated = await invoke('activateModelProvider', { id: secondProviderId });
    assert.equal(activated.model.name, configB.name);
    await invoke('deleteModelProvider', { id: secondProviderId });
    assert.equal((await settings()).model.name, configA.name);
    assert.equal((await settings()).providers.length, 1);
    available = false;
    await rejectSave(configB, /系统加密不可用/);
    assert.equal((await settings()).model.name, configA.name);
    available = true;

    const held = await start('hold-first');
    await until('first endpoint streaming', async () => (await history(held.id)).events.some(event => event.type === 'text_delta'));
    const queued = await start('queued-first');
    assert.equal(queued.status, 'queued');
    const updated = await save(configB);
    checkNoKeys(JSON.stringify(updated));
    assert.equal(updated.model.name, configB.name);
    const next = await start('uses-second');
    assert.equal((await fetch(origin + '/release')).status, 204);
    const heldEvents = await finish(held.id);
    assert(heldEvents.some(event => event.type === 'tool_started'));
    await finish(queued.id);
    const events = await finish(next.id);
    assert.match(events.filter(event => event.type === 'text_delta').map(event => event.data.text).join(''), /已隐藏/);
    const failure = await finish((await start('rejected-by-provider')).id, 'failed');
    assert.match(failure.at(-1).data.error, /HTTP 401/);
    const notFound = await finish((await start('unknown-model-404')).id, 'failed');
    assert.match(notFound.at(-1).data.error, /HTTP 404.*does not exist.*已隐藏/);
    const file = await readFile(settingsFile, 'utf8');
    checkNoKeys(file);
    assert.equal(typeof JSON.parse(file).connection.ciphertext, 'string');
  } else if (phase === 'restore') {
    assert.deepEqual((await settings()).model, {
      source: 'application', name: configB.name, baseUrl: configB.baseUrl, hasApiKey: true,
    });
    const withDefault = await save({ name: configB.name, baseUrl: '' });
    assert.equal(withDefault.model.baseUrl, 'https://api.openai.com/v1');
    await save({ name: configB.name, baseUrl: configB.baseUrl });
    await finish((await start('restored-second')).id);
    available = false;
    assert.equal(await script('getComputedStyle(document.documentElement).getPropertyValue("--ui-font-size").trim()'), '14px');
    await click('.settings-button');
    await click('.settings-nav-item:nth-of-type(2)');
    await click('.model-dialog .model-clear');
    await click('.model-dialog .model-clear');
    await until('cleared state', () => script('document.querySelector(".model-dialog").textContent.includes("已清除模型配置")'));
    assert.equal((await settings()).model.hasApiKey, false);
    assert.deepEqual(JSON.parse(await readFile(settingsFile, 'utf8')), { version: 1, connection: null });
    await assert.rejects(start('never-send'), /模型连接/);
  } else {
    assert.equal((await settings()).model.source, 'application');
    assert.equal((await settings()).model.hasApiKey, false);
    await assert.rejects(start('never-send'), /模型连接/);
    await click('.brand-name');
    await click('[role=menuitemradio]:last-of-type');
    await until('demo composer enabled', () => script('!document.querySelector("#prompt").disabled'));
    const demo = await invoke('startTask', { projectDir: '/demo/xingzhou-agent', prompt: 'demo after clear' });
    assert.match(demo.task.id, /^XZ-/);
  }

  checkNoKeys(await script('document.body.innerText + JSON.stringify(localStorage) + JSON.stringify(sessionStorage)'));
  for (const suffix of ['', '-wal', '-shm']) {
    const data = await readFile(join(dataDir, 'tasks.sqlite' + suffix)).catch(error => {
      if (error.code === 'ENOENT' && suffix) return '';
      throw error;
    });
    checkNoKeys(data);
  }
  assert.equal(window.isVisible(), false);
  console.log(`Verified model settings ${phase}`);
  app.quit();
}

main().catch(error => { console.error(error); app.exit(1); });
