const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, readFile, realpath } = require('node:fs/promises');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, dialog } = require('electron');

// argv: electron <fixture> <step> <root> <payload JSON>
const [step, root, payloadText] = process.argv.slice(-3);
const payload = JSON.parse(payloadText);
const selections = [...(payload.selections ?? [])];
let window;
let dialogCalls = 0;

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

async function click(label) {
  return script(`(() => {
    const node = [...document.querySelectorAll('.projects button')]
      .find(item => item.textContent.trim() === ${JSON.stringify(label)});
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
    const labels = [...document.querySelectorAll('.projects button[title]:not(.unbind)')].map(item => item.textContent.trim());
    const names = ${JSON.stringify(settings.projects.map(item => item.name))};
    return JSON.stringify(labels) === JSON.stringify(names)
      && document.querySelector('.brand span').textContent === ${JSON.stringify(expected[activeIndex] ?? '尚未选择真实目录')};
  })()`));
  const pressed = await script(`[...document.querySelectorAll('.projects button[title]:not(.unbind)')].map(item => item.getAttribute('aria-pressed'))`);
  assert.deepEqual(pressed, expected.map((_, index) => index === activeIndex ? 'true' : 'false'), '当前项目与预期一致');
  assert.equal(await script(`!!document.querySelector('.projects .unbind')`), expected.length > 0, '有项目才有解绑按钮');
  assert.equal(await script('typeof window.require'), 'undefined');
  return settings;
}

async function main() {
  for (const name of ['userData', 'sessionData', 'logs', 'crashDumps']) {
    await mkdir(join(root, name), { recursive: true });
    app.setPath(name, join(root, name));
  }
  app.commandLine.appendSwitch('use-mock-keychain');
  const hiddenWindow = process.env.XINGZHOU_TEST_HIDDEN;
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('XINGZHOU_') || name === 'ELECTRON_RUN_AS_NODE') delete process.env[name];
  }
  // 隐藏窗口开关不属于被测配置，清理环境后单独恢复。
  if (hiddenWindow) process.env.XINGZHOU_TEST_HIDDEN = hiddenWindow;
  // 每弹一次选择框都记数：用来确认渲染层确实发起了这次选择（包括重复选择已绑定的目录）。
  dialog.showOpenDialog = async () => { dialogCalls += 1; return { canceled: !selections.length, filePaths: selections.splice(0, 1) }; };
  const created = once(app, 'browser-window-created');
  require('../dist/main.cjs');
  [, window] = await created;
  if (process.env.XINGZHOU_TEST_HIDDEN === '1' && window.isVisible()) {
    window.hide();
    throw new Error('隐藏窗口模式失效：测试窗口被显示出来。');
  }
  await until('isolated renderer bridge', () => script('Boolean(window.desktopTasks)'));
  await until('settings loaded', () => invoke('getSettings'));

  if (step === 'restore' || step === 'corrupt' || step === 'restore-default') {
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
      await until('choose project through the sidebar', () => click('＋ 选择项目目录'));
      await until(`directory chooser opened for ${dir}`, () => dialogCalls > calls);
      // 渲染层在 run() 期间禁用「选择项目目录」，重新可用即表示这次选择已处理完。
      await until('directory chooser enabled again', () => script(`[...document.querySelectorAll('.projects button')]
        .find(item => item.textContent.trim() === '＋ 选择项目目录')?.disabled === false`));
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
    await until('unbind current project through the sidebar', () => click('解绑当前项目'));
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
  console.log(`Verified project-persistence ${step}`);
  app.quit();
}

main().catch(error => { console.error(error); app.exit(1); });
