const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, readFile, writeFile, realpath } = require('node:fs/promises');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, dialog, ipcMain } = require('electron');

// 文件编辑器未保存草稿：离开或重置编辑器的入口都要先问「放弃修改 / 继续编辑」。
// 真实链路（main → preload → renderer），隐藏窗口，不读写被测目录以外的任何项目。
const root = process.argv.slice(-1)[0];
const original = 'export const note = 1;\n';
const edited = 'export const note = 2;\n';
let window;

async function until(description, predicate) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await delay(40);
  }
  const state = window ? await script(`JSON.stringify({ brand: document.querySelector('.brand span')?.textContent, files: !!document.querySelector('.files-area'),
    prompt: document.querySelector('.sidebar > .files-discard')?.textContent ?? null, body: document.body.innerText.slice(0, 300) })`).catch(error => String(error)) : 'no window';
  throw new Error(`Timed out: ${description} :: ${state}`);
}

function script(source) { return window.webContents.executeJavaScript(source); }
function invoke(method, request) {
  return script(`window.desktopTasks[${JSON.stringify(method)}](${JSON.stringify(request) ?? ''})`);
}
const text = (selector, label) => script(`(() => {
  const node = [...document.querySelectorAll(${JSON.stringify(selector)})]
    .find(item => item.textContent.trim() === ${JSON.stringify(label)} || item.getAttribute('aria-label') === ${JSON.stringify(label)});
  if (!node || node.disabled) return false;
  node.click();
  return true;
})()`);
const clickButton = (label, selector) => until(`click ${label}`, () => text(selector, label));
/** 侧栏底部三个视图按钮：1 对话、2 看板、3 文件（看板按钮的文字里带任务数）。 */
const clickView = index => until(`switch to view ${index}`, () => script(
  `(() => { const button = document.querySelectorAll('.views button')[${index - 1}]; if (!button || button.disabled) return false; button.click(); return true; })()`));
const discardBar = () => until('discard prompt shown in sidebar', () => script(
  `document.querySelector('.sidebar > .files-discard')?.textContent.includes('未保存的修改') === true`));
const barGone = () => until('discard prompt closed', () => script(`!document.querySelector('.sidebar > .files-discard')`));
const inFiles = () => script(`!!document.querySelector('.files-pane') && !document.querySelector('.files-layout.single')`);
const draft = () => script(`document.querySelector('.files-area')?.value ?? null`);

async function setDraft(value) {
  await script(`(() => {
    const input = document.querySelector('.files-area');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until('editor reports unsaved changes', () => script(
    `document.querySelector('.files-editor-head p')?.textContent.includes('有未保存的修改') === true`));
  await until('app learns about the draft', () => delay(60).then(() => true));
}

/** 从对话视图回到文件视图并打开 target.mjs。 */
async function openEditor() {
  if (!(await inFiles())) {
    await clickView(3);
    await until('files view', inFiles);
  }
  await clickButton('target.mjs', '.files-tree button');
  await until('editor shows the file on disk', async () => (await draft()) !== null && (await draft()) !== '');
}

async function main() {
  for (const name of ['userData', 'sessionData', 'logs', 'crashDumps']) {
    await mkdir(join(root, name));
    app.setPath(name, join(root, name));
  }
  app.commandLine.appendSwitch('use-mock-keychain');
  for (const name of ['project-a', 'project-b']) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, 'target.mjs'), original);
  }
  const a = await realpath(join(root, 'project-a'));
  const b = await realpath(join(root, 'project-b'));
  await writeFile(join(root, 'userData', 'projects.json'), `${JSON.stringify({ version: 1, projects: [a, b] })}\n`);
  // 任何意外的系统选择框都直接当作失败：本用例不需要选择目录。
  let selection = null;
  dialog.showOpenDialog = async () => {
    if (!selection) throw new Error('unexpected directory chooser');
    return { canceled: false, filePaths: [selection] };
  };

  const created = once(app, 'browser-window-created');
  require('../dist/main.cjs');
  [, window] = await created;
  assert.equal(process.env.XINGZHOU_TEST_HIDDEN, '1', 'must run with XINGZHOU_TEST_HIDDEN=1');
  assert.equal(window.isVisible(), false, 'test window stays hidden');
  await until('isolated renderer bridge', () => script('Boolean(window.desktopTasks)'));
  await until('project A active', () => script(`document.querySelector('.brand span')?.textContent === ${JSON.stringify(a)}`));
  await script(`document.querySelector('[aria-label="视图"] button:nth-child(1)').click()`);

  // 没有草稿：离开不打扰。
  await openEditor();
  assert.equal(await draft(), original);
  await clickView(2);
  await until('board without prompt', () => script(`!!document.querySelector('.board') && !document.querySelector('.files-discard')`));

  // 1. 切换视图：继续编辑留在原地，放弃修改才离开，且回来后草稿确实没了。
  await openEditor();
  await setDraft(edited);
  await clickView(2);
  await discardBar();
  assert(await inFiles(), 'view must not change before the user decides');
  await clickButton('继续编辑', '.sidebar > .files-discard button');
  await barGone();
  assert.equal(await draft(), edited, '继续编辑 keeps the draft');
  assert(await inFiles());
  await clickView(1);
  await discardBar();
  await clickButton('放弃修改', '.sidebar > .files-discard button');
  await until('chat view after discarding', () => script(`!!document.querySelector('#prompt') && !document.querySelector('.files-area')`));
  await openEditor();
  assert.equal(await draft(), original, 'discarded draft does not come back');
  await barGone();

  // 2. 侧栏「新聊天」。
  await setDraft(edited);
  await clickButton('新聊天', '.nav-primary button');
  await discardBar();
  await clickButton('继续编辑', '.sidebar > .files-discard button');
  await barGone();
  assert.equal(await draft(), edited);
  await clickButton('新聊天', '.nav-primary button');
  await discardBar();
  await clickButton('放弃修改', '.sidebar > .files-discard button');
  await until('chat view after discarding from new chat', () => script(
    `!!document.querySelector('#prompt') && !document.querySelector('.files-area')`));

  // 3. 切换项目。
  await openEditor();
  await setDraft(edited);
  await clickButton('project-b', '.projects button');
  await discardBar();
  await clickButton('继续编辑', '.sidebar > .files-discard button');
  await barGone();
  assert.equal(await script(`document.querySelector('.brand span').textContent`), a, 'project unchanged');
  await clickButton('project-b', '.projects button');
  await discardBar();
  await clickButton('放弃修改', '.sidebar > .files-discard button');
  await until('project B active', () => script(`document.querySelector('.brand span')?.textContent === ${JSON.stringify(b)}`));
  await clickButton('project-a', '.projects button');
  await until('project A active again', () => script(`document.querySelector('.brand span')?.textContent === ${JSON.stringify(a)}`));

  // 4. 真实 / 演示模式。
  await openEditor();
  await setDraft(edited);
  const chooseMode = async label => {
    await until('brand menu', () => script(`(() => { const b = document.querySelector('.brand-name'); if (document.querySelector('.brand-menu') && !document.querySelector('.brand-menu').hidden) return true; b.click(); return false; })()`));
    await clickButton(label, '.brand-menu button');
  };
  await chooseMode('演示模式');
  await discardBar();
  await clickButton('继续编辑', '.sidebar > .files-discard button');
  await barGone();
  assert.equal(await script(`document.querySelector('.brand-menu [role="menuitemradio"]').getAttribute('aria-checked')`), 'true', 'still real mode');
  assert.equal(await draft(), edited);
  await chooseMode('演示模式');
  await discardBar();
  await clickButton('放弃修改', '.sidebar > .files-discard button');
  await until('demo mode active', () => script(`document.querySelector('.brand-menu [role="menuitemradio"]:nth-child(2)').getAttribute('aria-checked') === 'true'`));
  assert(await script(`!!document.querySelector('.files-layout.single')`), 'demo has no real editor');
  await script(`document.querySelector('.brand-name').focus(); document.querySelector('.brand-name').blur()`);
  await chooseMode('真实执行');
  await until('back to real mode', () => script(`document.querySelector('.brand span')?.textContent === ${JSON.stringify(a)} && !document.querySelector('.files-discard')`));

  // 5. 在项目右键菜单中解除绑定。
  await openEditor();
  await setDraft(edited);
  const removeProject = async () => {
    await script(`document.querySelector('.project-button[aria-pressed=true]').dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))`);
    await clickButton('移除项目', '.sidebar-menu button');
  };
  await removeProject();
  await discardBar();
  await clickButton('继续编辑', '.sidebar > .files-discard button');
  await barGone();
  assert.equal((await invoke('getSettings')).projects.length, 2, 'project still bound');
  assert.equal(await draft(), edited);
  await removeProject();
  await discardBar();
  await clickButton('放弃修改', '.sidebar > .files-discard button');
  await clickButton('移除项目', 'dialog[open] button');
  await until('project A unbound', async () => (await invoke('getSettings')).projects.length === 1);
  await until('project B becomes current after unbinding', () => script(`document.querySelector('.brand span')?.textContent === ${JSON.stringify(b)}`));
  assert(!(await invoke('getSettings')).projects.some(item => item.dir === a));
  // 6. 项目标题旁的加号只选出候选目录，确认放弃草稿后才绑定并落盘。
  await openEditor();
  await setDraft(edited);
  selection = a;
  const bound = async () => (await invoke('getSettings')).projects.map(item => item.dir);
  const chooser = () => clickButton('选择项目目录', '.projects button');
  const chooserReady = () => until('directory chooser enabled again', () => script("document.querySelector('.project-add')?.disabled === false"));
  await chooser(); await chooserReady();
  await discardBar();
  await clickButton('继续编辑', '.sidebar > .files-discard button');
  await barGone();
  assert.deepEqual(await bound(), [b], '继续编辑 must not bind the chosen directory');
  assert.equal(JSON.parse(await readFile(join(root, 'userData', 'projects.json'), 'utf8')).projects.length, 1, 'and must not persist it');
  assert.equal(await draft(), edited);
  assert.equal(await script(`document.querySelector('.brand span').textContent`), b);
  await chooser(); await chooserReady();
  await discardBar();
  await clickButton('放弃修改', '.sidebar > .files-discard button');
  await until('chosen directory is bound and current', async () => JSON.stringify(await bound()) === JSON.stringify([b, a])
    && await script(`document.querySelector('.brand span')?.textContent === ${JSON.stringify(a)}`));
  assert.equal(JSON.parse(await readFile(join(root, 'userData', 'projects.json'), 'utf8')).projects.length, 2);
  assert.equal(await script(`document.querySelector('.projects button[aria-pressed="true"]').textContent.trim()`), 'project-a');
  // 令牌不能伪造：渲染层拿不出路径，随便一个令牌绑定不了任何目录。
  await assert.rejects(invoke('addProject', { token: 'not-a-real-token' }), /失效/);
  await assert.rejects(invoke('addProject', { path: root }), /失效/);
  assert.deepEqual(await bound(), [b, a], 'forged tokens bind nothing');

  // 没有草稿时照旧直接绑定并切换，并且要等绑定完成才放开侧栏入口。
  selection = b;
  // 把绑定通道包一层闸门：进入后先不放行，用来观察绑定进行中侧栏的状态。
  const channel = 'desktop:add-project';
  const handlers = ipcMain._invokeHandlers;
  let release;
  let entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const addHandler = handlers.get(channel);
  handlers.set(channel, async (event, request) => { entered(); await gate; return addHandler(event, request); });
  await chooser();
  await started;
  await until('sidebar entries stay disabled while binding', () => script(`(() => {
    const menu = [...document.querySelectorAll('.brand-menu button')];
    const nav = [...document.querySelectorAll('.nav-primary button, .projects button, .recent .task-list button')];
    return menu.length + nav.length >= 7 && [...menu, ...nav].every(item => item.disabled);
  })()`));
  assert.equal(await script(`document.querySelector('.brand-name').getAttribute('aria-expanded')`), 'false');
  release();
  handlers.set(channel, addHandler);
  await until('already bound directory becomes current without a prompt', () => script(
    `document.querySelector('.brand span')?.textContent === ${JSON.stringify(b)} && !document.querySelector('.files-discard')`));
  assert.equal(await readFile(join(a, 'target.mjs'), 'utf8'), original, 'nothing was written to disk');
  assert.equal(window.isVisible(), false, 'test window still hidden at the end');
  console.log('Verified file-draft guard');
  app.quit();
}

main().catch(error => { console.error(error); app.exit(1); });
