const path = require('node:path');
const resolvePackage = (id) =>
  require.resolve(id, { paths: process.env.PATH.split(':').map((x) => path.dirname(x)) });
const { JSDOM } = require(resolvePackage('jsdom'));

const fs = require('fs');
const assert = require('node:assert/strict');
// 通过临时 jsdom 运行，不依赖原生窗口或真实账号。
const root = path.resolve(__dirname, '../../../..');
const front = path.join(root, 'native/desktop-wails/frontend');
const esbuild = require(path.join(front, 'node_modules', 'esbuild'));
const { window: w } = new JSDOM('<div id="root"></div>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
  runScripts: 'outside-only',
});
const bus = {},
  p = { id: 'p', name: 'foo', path: '/fixture' };
const chat = { id: 'a', projectId: 'p', createdAt: '2026-01-01', title: 'test' };
const messages = Array.from({ length: 100 }, (_, i) => ({
  id: 'm' + i,
  role: i % 2 ? 'assistant' : 'user',
  text: 'msg' + i,
  createdAt: '2026-01-01',
  images: [],
}));
const reply = (x) => ({ result: JSON.stringify(x) });
const fixtures = {
  'chat.list': { items: [chat] },
  'chat.get': chat,
  'chat.messages': { items: messages },
  'project.list': [p],
  'project.paths': ['test/main.ts', 'src/main.go'],
};
w.go = {
  main: {
    App: {
      EngineHello: async () =>
        reply({
          mode: 'core',
          capabilities: { chatSend: true, chats: true, projects: true, persistence: true },
          limits: {},
        }),
      EngineCall: async (name) => reply(fixtures[name]),
      LoadUiPrefs: async () => ({}),
      CloseQuick: async () => {},
    },
  },
};
w.runtime = {
  EventsOn: (name, handler) => {
    bus[name] = handler;
    return () => delete bus[name];
  },
};
w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
w.ResizeObserver = w.IntersectionObserver = class {
  observe() {}
  disconnect() {}
  unobserve() {}
};
w.TextEncoder = TextEncoder;
w.TextDecoder = TextDecoder;
// 占位行不进入视口，统计固定挂载的最近消息。
w.HTMLElement.prototype.scrollTo = function () {};
w.HTMLElement.prototype.scrollIntoView = function () {};
w.HTMLCanvasElement.prototype.getContext = () => null;
w.renders = { Composer: 0, Sidebar: 0 };
const wait = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));
async function test() {
  // 只在测试构建中插入渲染计数。
  const out = await esbuild.build({
    entryPoints: [path.join(front, 'src/main.tsx')],
    jsx: 'automatic',
    bundle: true,
    write: false,
    outdir: 'out',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      {
        name: 'measure',
        setup(build) {
          build.onLoad({ filter: /\/(Composer|Sidebar)\.tsx$/ }, ({ path: f }) => {
            let name = path.basename(f, '.tsx');
            let code = fs
              .readFileSync(f, 'utf8')
              .replace(
                new RegExp('(function ' + name + '(View)?\\([\\s\\S]*?\\)\\s*\\{)'),
                '$1 window.renders.' + name + '++;',
              );
            return { contents: code, loader: 'tsx' };
          });
        },
      },
    ],
  });
  w.eval(out.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(350);
  const q = (sel) => w.document.querySelector(sel);
  const area = q('textarea.composer-textarea');
  assert(area, w.document.body.textContent.slice(0, 200));
  console.log('mounted', w.document.querySelectorAll('.msg-row:not(:empty)').length, w.renders);
  assert(w.document.body.textContent.includes('msg99'));
  assert(w.renders.Composer > 0 && w.renders.Sidebar > 0);
  w.renders = { Composer: 0, Sidebar: 0 };
  for (let i = 1; i <= 8; i++) {
    bus['engine:event'](
      JSON.stringify({ taskId: 't', seq: i, type: 'message.delta', data: { messageId: 'm99', text: '+' } }),
    );
    await wait(65);
  }
  console.log('during stream', w.renders);
  assert(w.document.body.textContent.includes('msg99++++++++'));
  assert.equal(w.document.querySelectorAll('.msg-row:not(:empty)').length, 16);
  assert.equal(w.renders.Composer, 0);
  assert.equal(w.renders.Sidebar, 0);
  const type = async (text) => {
    area.focus();
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(area, text);
    area.dispatchEvent(new w.Event('input', { bubbles: true }));
    await wait();
  };
  const key = async (key) => {
    area.dispatchEvent(new w.KeyboardEvent('keydown', { bubbles: true, key, cancelable: true }));
    await wait();
  };
  await type('@mgo');
  assert(q('[role=option]')?.textContent.includes('main.go'));
  await key('Enter');
  assert(w.document.body.textContent.includes('main.go') && area.value === '');
  await type('/pla');
  await key('Tab');
  assert(area.value.includes('实施方案'));
  bus['desktop:quick']();
  await wait();
  const quick = q('.quick-card textarea');
  assert(quick);
  const paste = new w.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', {
    value: {
      files: [
        {
          type: 'image/png',
          name: 'capture.png',
          arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer,
        },
      ],
    },
  });
  quick.dispatchEvent(paste);
  await wait();
  assert(q('.quick-card img'));
  console.log('completion + quick paste OK');
}
test()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(String(e).slice(0, 360), e.stack?.split('\n').slice(1, 3));
    process.exit(1);
  });
