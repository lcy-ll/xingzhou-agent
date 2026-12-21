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
const botChats = [];
const botRequests = [];
const botsStore = [];
const botCreateRequests = [];
const botUpdateRequests = [];
const approvalResponses = [];
const botChatAdminRequests = [];
const renameRequests = [];
const reactRequests = [];
const teams = [];
const localCLIs = [];
const detectedCLI = { kind: 'codex', name: 'Codex CLI', executable: '/fixture/bin/codex' };
const customModel = { id: 'local:custom', name: '自定义模型', provider: 'lcy 本机', local: true };
const altNativeModel = { id: 'local:alt', name: '备用模型', provider: '云端服务', supportsImage: false };
const fixtures = {
  'chat.list': { items: [chat] },
  'chat.get': chat,
  'chat.messages': { items: messages },
  'project.list': [p],
  'project.paths': ['test/main.ts', 'src/main.go'],
  'model.list': [customModel],
  'model.settings.get': { modelId: customModel.id },
};
w.go = {
  main: {
    App: {
      EngineHello: async () =>
        reply({
          mode: 'core',
          engineVersion: '0.4.0-beta.1',
          capabilities: { chatSend: true, chats: true, projects: true, persistence: true, modelSettings: true, projectBots: true },
          limits: {},
        }),
      EngineCall: async (name, raw) => {
        const params = raw ? JSON.parse(raw) : {};
        if (name === 'cli.list') return reply({ engines: localCLIs, detected: [detectedCLI] });
        if (name === 'cli.save') {
          const engine = { ...params.engine, models: [{ id: 'real-a', name: 'Model A' }, { id: 'real-b', name: 'Model B' }] };
          assert.equal(params.projectId, 'p');
          assert.equal(engine.executable, detectedCLI.executable);
          localCLIs.push(engine);
          return reply(engine);
        }
        if (name === 'model.list') return reply([customModel, altNativeModel, ...localCLIs.flatMap((engine) => engine.models.map((model) => ({
          ...model, id: `cli:${engine.id}:${model.id}`, cliEngineId: engine.id, provider: engine.name, cliCanReview: true,
        })))]);
        if (name === 'bot.create') {
          botRequests.push(params);
          const bot = {
            ...chat, botModelId: params.modelId, title: params.name,
            projectId: params.projectId, id: 'bot' + botChats.length,
          };
          botChats.push(bot);
          return reply(bot);
        }
        if (name === 'agents.list') {
          const nativeCaps = { persistent: true, resume: true, planOnly: true, approvals: true, images: true, toolEvents: true, usage: true, steering: true };
          const oneShotCaps = { persistent: false, resume: false, planOnly: false, approvals: false, images: false, toolEvents: false, usage: false, steering: false };
          const cliCaps = { persistent: true, resume: true, planOnly: true, approvals: true, images: false, toolEvents: true, usage: false, steering: true };
          return reply([
            { id: 'native', kind: 'native', name: '行舟内置', available: true, models: [customModel, altNativeModel], capabilities: nativeCaps },
            { id: 'gemini-app', kind: 'gemini-app', name: 'Gemini.app', available: true,
              models: [{ id: 'gemini-app', name: 'Gemini.app', supportsImage: false, geminiDock: true }], capabilities: oneShotCaps },
            ...localCLIs.map((engine) => ({
              id: `cli:${engine.id}`, kind: engine.kind || 'codex', name: engine.name, available: true,
              models: engine.models.map((m) => ({ ...m, id: `cli:${engine.id}:${m.id}`, cliEngineId: engine.id })),
              capabilities: cliCaps,
            })),
          ]);
        }
        if (name === 'bots.list') return reply(botsStore);
        if (name === 'bots.chats.list') {
          const bot = botsStore.find((b) => b.id === params.botId);
          if (!bot) return reply([]);
          return reply([
            { id: bot.defaultChatId || 'dc', botId: bot.id, kind: 'main', sessionId: 's', title: '主对话', archived: false, level: 'read', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
            { id: `chat-${bot.id}`, botId: bot.id, kind: 'user', sessionId: 's', title: '第二个对话', archived: false, level: 'read', createdAt: '2026-01-02', updatedAt: '2026-01-02' },
          ]);
        }
        if (name === 'bots.chats.create') {
          return reply({ id: 'new-chat', botId: params.botId, kind: 'user', sessionId: 's', title: params.title, archived: false, level: 'read', createdAt: '2026-01-03', updatedAt: '2026-01-03' });
        }
        if (name === 'bots.create') {
          botCreateRequests.push(params);
          const created = {
            id: 'nb' + (botsStore.length + 1),
            handle: params.handle,
            name: params.name,
            description: '',
            avatar: params.avatar || { kind: 'preset', presetId: 'captain' },
            agentId: params.agentId || '',
            model: params.model || '',
            effort: params.effort || '',
            roleMd: params.roleMd || '',
            grants: params.grants || [],
            limits: { maxConcurrent: null, maxDaily: null, timeLimitMinutes: null, maxUnattendedRounds: null },
            chatLevel: params.chatLevel || 'read',
            collab: { acceptHandoffs: true, private: false, exceptions: [] },
            paused: false,
            mainSessionId: 'ms' + (botsStore.length + 1),
            defaultChatId: 'dc' + (botsStore.length + 1),
            showWorkInProjects: true,
            createdAt: '2026-01-01',
            updatedAt: '2026-01-01',
          };
          botsStore.push(created);
          return reply(created);
        }
        if (name === 'bots.update') {
          botUpdateRequests.push(params);
          const idx = botsStore.findIndex((b) => b.id === params.id);
          const updated = { ...(idx >= 0 ? botsStore[idx] : {}), ...params, id: params.id };
          if (idx >= 0) botsStore[idx] = updated;
          return reply(updated);
        }
        if (name === 'bot.approval.respond') {
          approvalResponses.push(params);
          return reply({ resolved: true, approvalId: params.approvalId, decision: params.decision });
        }
        if (name === 'bot.chat.history') {
          const entries = Array.isArray(w.__botHistoryEntries) ? w.__botHistoryEntries : [];
          return reply({ botId: params.botId, chatId: params.chatId, sessionId: 's', running: Boolean(w.__botRunning), entries });
        }
        if (name === 'bot.chat.cancel') {
          botRequests.push({ method: 'bot.chat.cancel', ...params });
          return reply({ botId: params.botId, chatId: params.chatId, cancelled: w.__botCancelResult !== false });
        }
        if (name === 'bot.chat.send') {
          botChatAdminRequests.push({ method: 'bot.chat.send', ...params });
          return reply({ botId: params.botId, chatId: params.chatId, sessionId: 's', userEntry: { sessionId: 's', seq: 50, kind: 'user', payload: { text: params.text }, createdAt: '2026-12-21T15:00:00Z' }, status: 'running' });
        }
        if (name === 'bots.chat.rename') {
          botChatAdminRequests.push({ method: 'bots.chat.rename', ...params });
          return reply({ id: params.chatId, botId: params.botId, kind: params.chatId === 'dc1' ? 'main' : 'user', sessionId: 's', title: params.title, archived: false, level: 'read', createdAt: '2026-01-02', updatedAt: '2026-01-04' });
        }
        if (name === 'bots.chat.archive') {
          botChatAdminRequests.push({ method: 'bots.chat.archive', ...params });
          return reply({ id: params.chatId, botId: params.botId, kind: 'user', sessionId: 's', title: '第二个对话', archived: Boolean(params.archived), level: 'read', createdAt: '2026-01-02', updatedAt: '2026-01-04' });
        }
        if (name === 'bots.chat.delete') {
          botChatAdminRequests.push({ method: 'bots.chat.delete', ...params });
          return reply({ deleted: true, chatId: params.chatId });
        }
        if (name === 'bots.chat.setModel') {
          botChatAdminRequests.push({ method: 'bots.chat.setModel', ...params });
          return reply({ id: params.chatId, botId: params.botId, kind: params.chatId === 'dc1' ? 'main' : 'user', sessionId: 's', title: params.chatId === 'dc1' ? '主对话' : '第二个对话', archived: false, level: 'read', model: params.modelId, createdAt: '2026-01-02', updatedAt: '2026-01-04' });
        }
        if (name === 'bots.files.list') {
          if (!params.dir) return reply([{ name: 'docs', kind: 'directory' }]);
          if (params.dir === 'docs') return reply([{ name: 'notes.md', kind: 'file' }]);
          return reply([]);
        }
        if (name === 'bots.files.read') {
          return reply({ path: params.path, content: `# 笔记\n${params.path}` });
        }
        if (name === 'bots.chats.list' || name === 'bots.work.list' || name === 'bots.memory.list') return reply([]);
        if (name === 'cli.remove') {
          const idx = localCLIs.findIndex((item) => item.id === params.id);
          if (idx >= 0) localCLIs.splice(idx, 1);
          return reply(localCLIs);
        }
        if (name === 'bot.setModel') {
          const target = botChats.find((bot) => bot.id === params.chatId);
          target.botModelId = params.modelId;
          botRequests.push({ method: 'bot.setModel', ...params });
          return reply(target);
        }
        if (name === 'chat.rename') {
          const target = botChats.find((bot) => bot.id === params.chatId);
          if (target) target.title = params.title;
          renameRequests.push(params);
          return reply(target);
        }
        if (name === 'chat.react') {
          reactRequests.push(params);
          const target = messages.find((msg) => msg.id === params.messageId);
          if (target) target.reaction = params.reaction || undefined;
          return reply(target);
        }
        if (name === 'bot.team.start') {
          botRequests.push(params);
          const isDeliberate = params.mode === 'deliberate';
          const team = {
            id: 'team-' + (teams.length + 1),
            projectId: params.projectId,
            goal: params.goal,
            leadId: params.leadId,
            helperIds: params.helperIds,
            mode: isDeliberate ? 'deliberate' : 'pipeline',
            status: isDeliberate ? 'deliberating' : 'investigating',
            usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, rounds: 2 },
            steps: isDeliberate
              ? [params.leadId, ...params.helperIds].map((id, idx) => ({
                  id: 'step-' + idx,
                  chatId: id,
                  name: botChats.find((bot) => bot.id === id).title,
                  role: 'deliberator',
                  status: 'completed',
                  excerpt: `${botChats.find((bot) => bot.id === id).title} 的独立评议观点`,
                  stance: idx === 0
                    ? { kind: 'propose', proposalId: 'P1', proposal: '采用方案一', summary: '稳妥' }
                    : { kind: 'propose', proposalId: 'P2', proposal: '采用方案二', summary: '激进' },
                  usage: { inputTokens: 500, outputTokens: 100, totalTokens: 600, rounds: 1 },
                }))
              : params.helperIds.map((id, idx) => ({
                  id: 'step-' + idx,
                  chatId: id,
                  name: botChats.find((bot) => bot.id === id).title,
                  role: 'investigator',
                  status: 'running',
                  excerpt: '正在并行调查代码入口',
                })),
          };
          teams.unshift(team);
          return reply(team);
        }
        if (name === 'bot.team.cancel') {
          const target = teams.find((item) => item.id === params.teamId);
          if (target) target.status = 'cancelled';
          return reply(target);
        }
        if (name === 'bot.team.rework') {
          const target = teams.find((item) => item.id === params.teamId);
          botRequests.push({ method: 'bot.team.rework', ...params });
          if (target) target.status = 'implementing';
          return reply(target);
        }
        if (name === 'bot.team.accept') {
          const target = teams.find((item) => item.id === params.teamId);
          botRequests.push({ method: 'bot.team.accept', ...params });
          if (target) target.status = 'completed';
          return reply(target);
        }
        if (name === 'bot.team.pause') {
          const target = teams.find((item) => item.id === params.teamId);
          botRequests.push({ method: 'bot.team.pause', ...params });
          if (target) target.paused = true;
          return reply(target);
        }
        if (name === 'bot.team.resume') {
          const target = teams.find((item) => item.id === params.teamId);
          botRequests.push({ method: 'bot.team.resume', ...params });
          if (target) {
            target.paused = false;
            if (target.status === 'paused') target.status = 'implementing';
          }
          return reply(target);
        }
        if (name === 'bot.team.note') {
          const target = teams.find((item) => item.id === params.teamId);
          botRequests.push({ method: 'bot.team.note', ...params });
          if (target) {
            target.notes = [...(target.notes || []), { id: 'note-' + (target.notes?.length || 0), text: params.text }];
          }
          return reply(target);
        }
        if (name === 'bot.team.list') return reply(teams);
        if (name === 'chat.get' && params.chatId !== chat.id) return reply(botChats.find((bot) => bot.id === params.chatId));
        if (name === 'project.listFiles') {
          if (params.dir === 'src') return reply([{ name: 'main.ts', kind: 'file' }]);
          return reply([
            { name: 'src', kind: 'directory' },
            { name: 'README.md', kind: 'file' },
          ]);
        }
        if (name === 'chat.artifacts') {
          return reply([
            {
              taskId: 'task_a',
              chatId: 'a',
              projectId: 'p',
              path: 'site/index.html',
              absolutePath: '/fixture/site/index.html',
              title: 'index.html',
              kind: 'web',
              change: 'created',
              added: 3,
              removed: 0,
              createdAt: '2026-12-18T10:00:00Z',
            },
            {
              taskId: 'task_a',
              chatId: 'a',
              projectId: 'p',
              path: 'notes.md',
              absolutePath: '/fixture/notes.md',
              title: 'notes.md',
              kind: 'doc',
              change: 'created',
              added: 1,
              removed: 0,
              createdAt: '2026-12-18T09:00:00Z',
            },
          ]);
        }
        if (name === 'computer.preview') return reply({ version: 0, changed: false });
        if (name === 'computer.permissions') return reply({ permissions: { supported: true, accessibility: true, screenRecording: true } });
        if (name === 'schedule.list') {
          return reply([
            { id: 'job_1', name: '每日巡检', projectId: 'p', time: '09:00', prompt: '巡检项目', enabled: true },
          ]);
        }
        if (name === 'schedule.save') return reply(params.jobs || []);
        if (name === 'context.insights') {
          return reply({ chatId: 'a', title: 'test', generatedAt: '2026-12-18T10:00:00Z', steps: [], totals: { tasks: 0, requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, peakContextTokens: 0, latestContextTokens: 0, toolCalls: 0, failedToolCalls: 0, commands: 0, failedCommands: 0, changedFiles: 0 }, tools: [], files: [], commands: [] });
        }
        return reply(fixtures[name]);
      },
      LoadUiPrefs: async () => ({}),
      CloseQuick: async () => {},
      ReadProjectText: async () => '<h1>preview artifact</h1>',
      Notify: async () => {},
      SetDockBadge: async () => {},
    },
  },
};
// Wails 允许同一事件注册多个监听器，测试桩按名称收集并在 bus 上统一分发，避免后注册覆盖先注册。
const busHandlers = {};
w.runtime = {
  EventsOn: (name, handler) => {
    const list = (busHandlers[name] = busHandlers[name] || []);
    list.push(handler);
    bus[name] = (...args) => {
      for (const fn of [...list]) fn(...args);
    };
    return () => {
      const idx = list.indexOf(handler);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) delete bus[name];
    };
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
w.HTMLDialogElement.prototype.showModal = function () {};
w.HTMLDialogElement.prototype.close = function () {};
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
  const bundle = out.outputFiles.find((f) => f.path.endsWith('.js')).text;
  w.eval(bundle);
  await wait(350);
  const q = (sel) => w.document.querySelector(sel);
  const area = q('textarea.composer-textarea');
  assert(area, w.document.body.textContent.slice(0, 200));
  console.log('mounted', w.document.querySelectorAll('.msg-row:not(:empty)').length, w.renders);
  assert(w.document.body.textContent.includes('msg99'));
  assert.equal(q('.beta-chip')?.textContent, 'Beta');
  assert(!Array.from(w.document.querySelectorAll('.nav-entry-btn')).some((b) => b.textContent.includes('代码审查')), '侧栏导航不应再出现代码审查入口');
  assert(q('button[title="切换右侧代码审查抽屉"]'), '顶栏的代码审查抽屉开关应继续保留');
  assert.equal(q('.header-project'), null, '顶栏不应再显示项目文件夹徽标');
  assert.equal(q('.composer-project-btn'), null, '输入区不应再显示项目文件夹切换按钮');
  assert(q('.beta-chip')?.getAttribute('title').includes('0.4.0-beta.1'));
  // 统一右侧工作台：初始隐藏，顶栏按钮打开后展示八类标签、文件树与产物预览。
  assert(q('.workbench.is-closed'), '初始应保留隐藏的工作台容器以便后续保持终端状态');
  q('button[title="切换右侧代码审查抽屉"]').click();
  await wait(180);
  assert(q('.workbench:not(.is-closed)'), '点击顶栏审查按钮应打开右侧工作台');
  const railLabels = Array.from(w.document.querySelectorAll('.workbench-tab-label')).map((el) => el.textContent);
  for (const label of ['改动', '文件', '产物', 'Git', '终端', '提问', '洞察', '画面']) {
    assert(railLabels.includes(label), `工作台应包含标签 ${label}，实际 ${railLabels.join('|')}`);
  }
  Array.from(w.document.querySelectorAll('.workbench-tab')).find((b) => b.textContent.includes('文件')).click();
  await wait(1200);
  assert(q('.file-tree-row .file-tree-name')?.textContent === 'src', '文件树应加载并展示项目根目录');
  assert(q('.workbench-panel-title')?.textContent.includes('foo'), '文件树标题应显示当前项目名');
  Array.from(w.document.querySelectorAll('.file-tree-row')).find((b) => b.textContent.includes('src')).click();
  await wait(150);
  assert(Array.from(w.document.querySelectorAll('.file-tree-row')).some((b) => b.textContent.includes('main.ts')), '展开目录后应懒加载子文件');
  Array.from(w.document.querySelectorAll('.workbench-tab')).find((b) => b.textContent.includes('产物')).click();
  await wait(1000);
  const artifactCards = w.document.querySelectorAll('.artifact-card');
  assert.equal(artifactCards.length, 2, '产物面板应列出网页与文档产物');
  const previewBtn = Array.from(artifactCards[0].querySelectorAll('button')).find((b) => b.textContent.includes('预览'));
  assert(previewBtn, '网页产物应提供内嵌预览按钮');
  previewBtn.click();
  await wait(400);
  assert(q('.artifact-preview iframe')?.getAttribute('srcdoc')?.includes('preview artifact'), '网页产物应通过沙箱 iframe 渲染');
  q('.workbench-rail-close').click();
  await wait(100);
  assert(q('.workbench.is-closed'), '关闭按钮应收起工作台');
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
  // 消息表情反馈：快捷表情条、更多表情面板与已选反馈胶囊
  const reactionRow = q('[data-message-id="m99"] .msg-reaction-row');
  assert(reactionRow, '完成的助手消息应显示表情反馈条');
  reactionRow.querySelector('.reaction-btn[aria-label="满意"]').click();
  await wait(120);
  assert.deepEqual(reactRequests[0], { chatId: 'a', messageId: 'm99', reaction: '👍' });
  assert(q('[data-message-id="m99"] .reaction-pill')?.textContent.includes('满意'));
  // 更多表情面板中选择「不认可」
  q('[data-message-id="m99"] .reaction-btn[aria-label="更多表情"]').click();
  await wait();
  assert(q('[data-message-id="m99"] .reaction-palette'), '点击加号应展开更多表情面板');
  Array.from(w.document.querySelectorAll('[data-message-id="m99"] .reaction-palette .reaction-btn'))
    .find((btn) => btn.title === '不认可').click();
  await wait(120);
  assert.deepEqual(reactRequests[1], { chatId: 'a', messageId: 'm99', reaction: '👎' });
  assert(q('[data-message-id="m99"] .reaction-pill')?.textContent.includes('不认可'));
  // 点击反馈胶囊移除反馈
  q('[data-message-id="m99"] .reaction-pill').click();
  await wait(120);
  assert.deepEqual(reactRequests[2], { chatId: 'a', messageId: 'm99', reaction: '' });
  assert.equal(q('[data-message-id="m99"] .reaction-pill'), null);
  console.log('message reactions OK');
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
  assert(area.placeholder.includes('/ 使用命令') && area.placeholder.includes('@ 查找文件'));
  await type('@mgo');
  assert(q('[role=option]')?.textContent.includes('main.go'));
  assert.equal(q('[role=option]')?.textContent.includes('src'), true);
  await key('Enter');
  assert(w.document.body.textContent.includes('main.go') && area.value === '');
  await type('请看@mgo');
  assert(q('[role=option]')?.textContent.includes('main.go'));
  await type('请看@zzz-不存在');
  assert(q('.menu-popover')?.textContent.includes('没有匹配'));
  await type('');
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
  q('.quick-card .btn-ghost').click();
  await wait();

  const setText = async (element, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, value);
    element.dispatchEvent(new w.Event('input', { bubbles: true }));
    await wait();
  };
  const press = async (selector, label) => {
    const button = Array.from(w.document.querySelectorAll(selector)).find((item) => item.textContent.trim() === label);
    assert(button && !button.disabled, label);
    button.click();
    await wait();
  };
  q('.header-team-btn').click();
  await wait();
  assert(q('.project-bots'));
  await setText(q('.bot-new input'), '开发 Bot');
  await press('.bot-new button', '创建');
  await press('.project-bots .project-bots-row button', '新建 Bot');
  await setText(q('.bot-new input'), '审查 Bot');
  await press('.bot-new button', '创建');
  assert.deepEqual(botRequests.slice(0, 2), [
    { projectId: 'p', name: '开发 Bot', modelId: 'local:custom' },
    { projectId: 'p', name: '审查 Bot', modelId: 'local:custom' },
  ]);
  // Bot 名册支持编辑名称：点「编辑」进入行内输入，保存后调用 chat.rename 并更新显示。
  const botRow = (title) => Array.from(w.document.querySelectorAll('.bot-roster li')).find((li) => li.textContent.includes(title));
  const editBotBtn = Array.from(botRow('开发 Bot').querySelectorAll('button')).find((b) => b.textContent.trim() === '编辑');
  assert(editBotBtn, 'Bot 行应有编辑按钮');
  editBotBtn.click();
  await wait();
  const renameInput = q('.bot-rename-input');
  assert(renameInput);
  assert.equal(renameInput.value, '开发 Bot');
  await setText(renameInput, '  架构师 Bot  ');
  await press('.bot-editing button', '保存');
  assert.equal(renameRequests.length, 1);
  assert.deepEqual([renameRequests[0].chatId, renameRequests[0].title], ['bot0', '架构师 Bot']);
  assert(q('.bot-roster').textContent.includes('架构师 Bot'));
  // 进入编辑后按 Esc 只取消编辑，不关闭指挥台。
  Array.from(botRow('架构师 Bot').querySelectorAll('button'))
    .find((b) => b.textContent.trim() === '编辑').click();
  await wait();
  assert(q('.bot-rename-input'));
  w.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait();
  assert.equal(q('.bot-rename-input'), null);
  assert(q('.project-bots'));
  const leadSelect = q('.bot-command select');
  leadSelect.value = 'bot0';
  leadSelect.dispatchEvent(new w.Event('change', { bubbles: true }));
  await wait();
  q('.bot-command fieldset input').click();
  await setText(q('.bot-command textarea'), '修复分页重复加载');
  await setText(q('.bot-rework-limit input'), '3');
  assert.equal(q('.bot-rework-limit input').value, '3');
  await press('.bot-command button', '发令并开始协作');
  const order = botRequests[2];
  assert.deepEqual([order.projectId, order.leadId, order.helperIds, order.goal, order.requireApproval, order.maxRework],
    ['p', 'bot0', ['bot1'], '修复分页重复加载', true, 3]);
  // 发令成功后指挥台自动关闭，由主屏实时横幅接续展示；重新打开可看到并行协作提示、占用状态与协作记录。
  assert.equal(q('.project-bots'), null);
  q('.header-team-btn').click();
  await wait();
  assert(q('.project-bots'));
  assert(q('.team-busy-note')?.textContent.includes('已有 1 条协作占用部分 Bot'));
  assert(q('.bot-error')?.textContent.includes('正在其他协作中'), '已占用 Bot 应提示正在其他协作中且不可发令');
  assert(Array.from(w.document.querySelectorAll('.bot-command select option')).some((o) => o.disabled && o.textContent.includes('协作中')));
  assert(q('.bot-run summary')?.textContent.includes('并行调查'));
  assert(q('.bot-run summary .bot-run-chevron'));
  assert(q('.bot-run summary .team-status-tag'));
  console.log('project bots + teamwork order OK');

  await press('.project-bots .project-bots-row button', '新建 Bot');
  await setText(q('.bot-new input'), '本地 CLI Bot');
  const select = async (element, value) => {
    element.value = value;
    element.dispatchEvent(new w.Event('change', { bubbles: true }));
    await wait();
  };
  await select(q('.bot-new select'), 'new');
  assert.equal(q('.bot-cli-settings input[placeholder]').value, detectedCLI.executable);
  await press('.bot-cli-settings button', '检测并保存');
  const picked = `cli:${localCLIs[0].id}:real-b`;
  await select(q('.project-bot-model-row select'), picked);
  await press('.bot-new button', '创建');
  assert.deepEqual(botRequests[3], { projectId: 'p', name: '本地 CLI Bot', modelId: picked });
  console.log('local CLI registration + product model selection OK');

  q('.project-bots > header .icon-btn').click();
  await wait();
  // 侧栏「新建 → 新建 Bot」进入三段式新建 Bot 页，填写名称后创建，Bot 出现在侧栏 Bots 区。
  await press('.sb-top-nav button', '新建');
  await press('.sb-create-menu button', '新建 Bot');
  assert(q('.wb-page'), '应进入三段式新建 Bot 页');
  assert(Array.from(q('#nb-agent').options).some((o) => o.textContent.includes('行舟内置')), 'Agent 下拉应包含 native');
  assert(Array.from(q('#nb-agent').options).some((o) => o.textContent.trim() === 'Gemini.app'), 'Gemini.app 应是独立 Agent 选项');
  await setText(q('.wb-page .wb-input'), '新 Bot');
  await press('.wb-page button', '创建 Bot');
  await wait(150);
  assert.equal(q('.wb-page'), null, '创建成功后应离开新建 Bot 页');
  assert.equal(botCreateRequests.length, 1);
  assert.equal(botCreateRequests[0].name, '新 Bot');
  assert.equal(botCreateRequests[0].agentId, 'native');
  assert.equal(botCreateRequests[0].model, 'local:custom');
  assert(q('.sb-bot-card')?.textContent.includes('新 Bot'), '新建的 Bot 应出现在侧栏 Bot 卡片区');
  assert(q('.sb-bot-card')?.textContent.includes('个对话'), 'Bot 卡片应显示对话数量');
  assert(q('.sb-bot-card .sb-bot-chat-row')?.textContent.includes('主对话'), 'Bot 卡片应展开显示其对话列表');
  assert(q('.sb-bot-card .sb-bot-chat-row .sb-bot-chat-dot') || q('.sb-bot-card .sb-bot-chat-row .sb-bot-chat-ico'), '对话行应带状态点或当前对话图标');
  assert(q('.sb-bot-card-meta .sb-bot-card-time'), 'Bot 卡片时间应位于次级信息行，避免挤占名称宽度');
  assert(!q('.sb-bot-card-top .sb-bot-card-time'), 'Bot 名称行不应再放时间');
  const sectionLabels = Array.from(w.document.querySelectorAll('.sidebar-section-label')).map((el) => el.textContent.trim());
  assert(sectionLabels.includes('项目') && !sectionLabels.includes('Projects'), '侧栏项目区标题应为中文「项目」');
  assert(!w.document.body.textContent.includes('Projects'), '侧栏不应再出现英文 Projects');
  console.log('sidebar new bot page OK');

  // 顶栏与对话条精简：操作按钮改为图标，对话条右侧显示「全部 N」。
  assert(!q('.bot-ws-header')?.textContent.includes('收起面板'), '顶栏不应再显示收起面板文字按钮');
  assert(!q('.bot-ws-header')?.textContent.includes('编辑 Bot'), '顶栏不应再显示编辑 Bot 文字按钮');
  assert(q('.bot-head-settings') && q('.bot-head-panel'), '顶栏应提供设置与面板切换图标按钮');
  assert(q('.bot-all-chats-btn')?.textContent.includes('全部'), '对话条右侧应显示全部对话计数');
  assert(q('.bot-chat-pill-more'), '当前对话胶囊仍应保留操作菜单入口');
  assert(q('.center-pane.bot-ws-host'), 'Bot 工作台应使用主对话与右侧面板分离的双卡片布局');
  assert(q('.bot-ws-side-profile')?.textContent.includes('新 Bot'), '右侧面板顶部应显示 Bot 资料头');
  assert(q('.bot-ws-side-profile .bot-ws-side-status')?.textContent.includes('空闲'), '右侧资料头应显示运行状态');
  // Bot 编辑：从设置图标进入右侧设置面板，再进入完整编辑页，修改名称、ROLE.md、限额与协作后保存。
  q('.bot-head-settings').click();
  await wait();
  await press('.bot-ws-side button', '编辑 Bot');
  assert(q('.wb-page h1')?.textContent === '编辑 Bot', '应进入 Bot 编辑页');
  assert.equal(q('#nb-name').value, '新 Bot');
  assert.equal(q('#nb-handle').value, 'bot');
  assert.equal(q('#nb-agent').value, 'native');
  assert.equal(q('#nb-model').value, 'local:custom');
  // 切到独立的 Gemini.app Agent 时只能选它自己的模型，切回内置 Agent 后恢复原模型。
  await select(q('#nb-agent'), 'gemini-app');
  assert.equal(q('#nb-model').value, 'gemini-app');
  assert(q('.wb-page')?.textContent.includes('一次性执行（外部线程不可恢复）'), 'Gemini.app 能力提示应标明一次性执行');
  await select(q('#nb-agent'), 'native');
  assert.equal(q('#nb-model').value, 'local:custom');
  await setText(q('#nb-name'), '新 Bot 改');
  await setText(q('.wb-page textarea'), '负责编辑后的角色。');
  await setText(q('#nb-limit-maxConcurrent'), '3');
  const pausedCheck = Array.from(w.document.querySelectorAll('.wb-check-row')).find((label) =>
    label.textContent.includes('暂停运行'),
  )?.querySelector('input');
  pausedCheck.click();
  await wait();
  await press('.wb-page-foot button', '保存修改');
  await wait(150);
  assert.equal(q('.wb-page'), null, '保存后应离开编辑页');
  assert.equal(botUpdateRequests.length, 1);
  const editReq = botUpdateRequests[0];
  assert.equal(editReq.id, 'nb1');
  assert.equal(editReq.name, '新 Bot 改');
  assert.equal(editReq.handle, 'bot');
  assert.equal(editReq.agentId, 'native');
  assert.equal(editReq.model, 'local:custom');
  assert.equal(editReq.roleMd, '负责编辑后的角色。');
  assert.equal(editReq.limits.maxConcurrent, 3);
  assert.equal(editReq.limits.maxDaily, null);
  assert.equal(editReq.paused, true);
  assert.equal(editReq.avatar.kind, 'preset');
  assert.deepEqual(editReq.grants, []);
  assert(q('.bot-ws-identity strong')?.textContent === '新 Bot 改', '保存后工作台应显示新名称');
  assert(q('.bot-ws-side')?.textContent.includes('已暂停运行'), '保存后设置页应显示暂停状态');
  console.log('bot edit page OK');

  // 默认对话权限切到「工作区访问」：保存到 Bot，设置页提示并保持选择。
  const wsPermSelect = q('#bot-chat-level');
  assert(wsPermSelect, '设置页应提供默认对话权限切换');
  assert.deepEqual(
    Array.from(wsPermSelect.options).map((o) => o.value),
    ['read', 'workspace', 'commands', 'full'],
    '设置页权限下拉应提供只读/工作区访问/自动审查/完全访问四档',
  );
  wsPermSelect.value = 'workspace';
  wsPermSelect.dispatchEvent(new w.Event('change', { bubbles: true }));
  await wait(200);
  const wsPermReq = botUpdateRequests.find((r) => r.chatLevel === 'workspace');
  assert(wsPermReq, '切换工作区访问应调用 bots.update');
  assert(String(q('.bot-chat-level-notice')?.textContent || '').includes('工作区访问'), '切换后应提示已切换为工作区访问');
  assert(q('#bot-chat-level')?.value === 'workspace', '权限下拉应保持工作区访问');
  console.log('bot workspace mode OK');

  // Bot 输入区权限模式胶囊与弹层：四档紧凑样式（选中的打勾，其余显示编号，完全访问红字警示）。
  assert(q('.sb-bot-chat-row.active .sb-bot-chat-ico'), '侧栏当前对话行应显示对话图标');
  const permPill = q('.bot-perm-pill');
  assert(permPill, 'Bot 输入区应提供权限模式胶囊');
  assert(permPill.textContent.includes('工作区访问'), '权限胶囊应显示当前对话权限');
  permPill.click();
  await wait();
  assert(q('.bot-perm-popover'), '点击权限胶囊应展开权限模式弹层');
  const permRows = Array.from(w.document.querySelectorAll('.bot-perm-row'));
  assert.deepEqual(
    permRows.map((r) => r.querySelector('strong')?.textContent),
    ['只读', '工作区访问', '自动审查', '完全访问'],
    '权限弹层应列出四档模式',
  );
  assert(q('.bot-perm-head')?.textContent.includes('⇧→ 切换模式'), '弹层标题栏应提示 ⇧→ 切换模式');
  assert(q('.bot-perm-divider'), '完全访问前应有分隔线');
  assert(q('.bot-perm-row.danger strong')?.textContent === '完全访问', '完全访问行应使用警示样式');
  assert.equal(q('.bot-perm-row.chosen strong')?.textContent, '工作区访问', '当前生效模式应有选中标记');
  assert(q('.bot-perm-row:not(.chosen) kbd'), '未选中的模式应显示数字快捷键');
  assert(!q('.bot-perm-row.chosen kbd'), '选中的模式只显示勾选标记');
  assert(q('.bot-perm-foot')?.textContent.includes('可读写授权目录里的文件'), '弹层底部应说明当前模式含义');
  w.dispatchEvent(new w.KeyboardEvent('keydown', { key: '1', bubbles: true }));
  await wait(200);
  assert.equal(q('.bot-perm-popover'), null, '用数字键切换后弹层应收起');
  assert(botUpdateRequests.some((r) => r.chatLevel === 'read'), '按 1 应切换到只读模式');
  assert(q('.bot-perm-pill')?.textContent.includes('只读'), '切换后权限胶囊应更新为只读');
  assert.equal(q('.bot-perm-notice'), null, '切换权限成功后输入区不应再弹出提示条');
  assert.equal(q('.bot-composer-model'), null, '输入区不再显示模型/会话标识文本');
  // ⇧→ 循环切换：只读的下一档为工作区访问。
  q('.bot-perm-pill').click();
  await wait();
  w.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true }));
  await wait(200);
  assert(botUpdateRequests.filter((r) => r.chatLevel === 'workspace').length >= 2, '按 ⇧→ 应切换到下一档工作区访问');
  assert(q('.bot-perm-pill')?.textContent.includes('工作区访问'), '⇧→ 切换后胶囊应更新为工作区访问');
  q('.bot-perm-pill').click();
  await wait();
  Array.from(w.document.querySelectorAll('.bot-perm-row'))
    .find((r) => r.querySelector('strong')?.textContent === '自动审查')
    .click();
  await wait(200);
  assert(botUpdateRequests.some((r) => r.chatLevel === 'commands'), '点击自动审查应切换为安全操作自动放行');
  assert(q('#bot-chat-level')?.value === 'commands', '设置页默认对话权限下拉应同步为自动审查');
  q('.bot-perm-pill').click();
  await wait();
  Array.from(w.document.querySelectorAll('.bot-perm-row'))
    .find((r) => r.querySelector('strong')?.textContent === '完全访问')
    .click();
  await wait(200);
  assert(botUpdateRequests.some((r) => r.chatLevel === 'full'), '点击完全访问应切换为完全访问模式');
  assert(q('.bot-perm-pill')?.classList.contains('full-access'), '完全访问模式胶囊应有警示样式');
  assert(q('.bot-perm-pill')?.textContent.includes('完全访问'), '切换后胶囊应显示完全访问');
  q('.bot-perm-pill').click();
  await wait();
  w.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait();
  assert.equal(q('.bot-perm-popover'), null, '按 Esc 应关闭权限弹层');
  q('.bot-perm-pill').click();
  await wait();
  q('.bot-perm-row').click();
  await wait(200);
  console.log('bot composer permission popover OK');

  // Bot 模型切换：输入区右侧显示当前模型，点击展开可用模型，选择后调用 bots.chat.setModel 并更新显示。
  const botModelBtn = q('.bot-model-btn');
  assert(botModelBtn, 'Bot 输入区右侧应提供模型切换按钮');
  assert(botModelBtn.textContent.includes('自定义模型'), '模型按钮应显示当前生效模型');
  botModelBtn.click();
  await wait();
  assert(q('.bot-model-popover'), '点击模型按钮应展开模型列表');
  const nativeTabs = Array.from(w.document.querySelectorAll('.bot-model-group-tab'));
  assert(nativeTabs.some((t) => t.textContent.includes('本地模型')) && nativeTabs.some((t) => t.textContent.includes('云端模型')), '内置模型弹层应列出本地模型/云端模型分组');
  assert(q('.bot-model-row.chosen')?.textContent.includes('自定义模型'), '当前模型应有选中标记');
  nativeTabs.find((t) => t.textContent.includes('云端模型')).click();
  await wait();
  const botModelRows = Array.from(w.document.querySelectorAll('.bot-model-row'));
  assert(botModelRows.some((r) => r.textContent.includes('备用模型')), '模型列表应包含当前 Agent 的可用模型');
  botModelRows.find((r) => r.textContent.includes('备用模型')).click();
  await wait(200);
  const botModelReq = botChatAdminRequests.find((r) => r.method === 'bots.chat.setModel');
  assert(botModelReq && botModelReq.modelId === 'local:alt' && botModelReq.botId === 'nb1', '选择模型应调用 bots.chat.setModel');
  assert.equal(q('.bot-model-popover'), null, '选择后模型列表应收起');
  assert(q('.bot-model-btn')?.textContent.includes('备用模型'), '切换后模型按钮应显示新模型');
  console.log('bot composer model switch OK');

  // 本地 CLI Bot 的模型弹层：除 CLI 模型外还应可选行舟内置的本地模型，并按来源分组展示。
  q('.bot-head-settings').click();
  await wait();
  await press('.bot-ws-side button', '编辑 Bot');
  assert(q('.wb-page h1')?.textContent === '编辑 Bot', '应进入 Bot 编辑页');
  await select(q('#nb-agent'), `cli:${localCLIs[0].id}`);
  assert.equal(q('#nb-model').value, `cli:${localCLIs[0].id}:real-a`, '切换 CLI Agent 后默认选中该 CLI 首个模型');
  await press('.wb-page-foot button', '保存修改');
  await wait(150);
  q('.bot-head-newchat').click();
  await wait(250);
  assert(q('.bot-model-btn')?.textContent.includes('Model A'), 'CLI Bot 新对话默认显示该 CLI 的首个模型');
  q('.bot-model-btn').click();
  await wait();
  const modelGroupTabs = Array.from(w.document.querySelectorAll('.bot-model-group-tab'));
  const modelGroupTitles = modelGroupTabs.map((el) => el.textContent || '');
  assert(modelGroupTitles.some((t) => t.includes(localCLIs[0].name)), `模型弹层应列出 CLI 引擎分组，实际 ${JSON.stringify(modelGroupTitles)}`);
  assert(modelGroupTitles.some((t) => t.includes('本地模型')), `模型弹层应列出本地模型分组，实际 ${JSON.stringify(modelGroupTitles)}`);
  assert(modelGroupTitles.some((t) => t.includes('云端模型')), `模型弹层应列出云端模型分组，实际 ${JSON.stringify(modelGroupTitles)}`);
  assert(Array.from(w.document.querySelectorAll('.bot-model-row')).every((r) => !r.textContent.includes('自定义模型')), '未切到本地分组时列表只显示当前分组模型');
  modelGroupTabs.find((t) => t.textContent.includes('本地模型')).click();
  await wait();
  const localModelRow = Array.from(w.document.querySelectorAll('.bot-model-row')).find((r) => r.textContent.includes('自定义模型'));
  assert(localModelRow && localModelRow.querySelector('.bot-model-tag.local'), '本地模型应带「本地」标识');
  localModelRow.click();
  await wait(200);
  const localModelReq = botChatAdminRequests.filter((r) => r.method === 'bots.chat.setModel').pop();
  assert(localModelReq && localModelReq.modelId === 'local:custom' && localModelReq.botId === 'nb1', 'CLI Bot 选择本地模型应调用 bots.chat.setModel');
  assert(q('.bot-model-btn')?.textContent.includes('自定义模型'), '切换后模型按钮应显示本地模型');
  // 切回原生 Agent 与主对话，避免影响后续断言。
  q('.bot-head-settings').click();
  await wait();
  await press('.bot-ws-side button', '编辑 Bot');
  await select(q('#nb-agent'), 'native');
  await press('.wb-page-foot button', '保存修改');
  await wait(150);
  Array.from(w.document.querySelectorAll('.bot-ws-chat-pill')).find((b) => b.textContent.includes('主对话'))?.click();
  await wait(200);
  console.log('bot cli model popover includes local models OK');

  // 首条消息自动命名：解除暂停 → 新建对话默认「新对话」→ 发送首条消息后标题变为精简摘要并同步到对话条。
  const botResumeBtn = Array.from(w.document.querySelectorAll('.bot-paused-banner button')).find((b) => b.textContent.includes('恢复运行'));
  assert(botResumeBtn, '暂停横幅应提供恢复运行按钮');
  botResumeBtn.click();
  await wait(200);
  w.__botHistoryEntries = [];
  q('.bot-head-newchat').click();
  await wait(250);
  assert(q('.bot-ws-chat-pill.active')?.textContent.includes('新对话'), '新建对话默认标题应为新对话');
  await setText(q('.bot-composer-input'), '请帮我设计一个可以每天去 github 上检索增加星最多的项目方案');
  q('.bot-send-btn').click();
  await wait(300);
  const autoRenameReq = botChatAdminRequests.find((r) => r.method === 'bots.chat.rename' && r.chatId === 'new-chat');
  assert(autoRenameReq, '发送首条消息后应自动重命名默认标题的会话');
  assert(autoRenameReq.title.includes('设计') && !autoRenameReq.title.startsWith('请') && [...autoRenameReq.title].length <= 20, `自动标题应精简且来自消息内容，实际 ${autoRenameReq.title}`);
  assert(q('.bot-ws-chat-pill.active')?.textContent.includes(autoRenameReq.title), '对话条应显示自动命名后的标题');
  bus['engine:event'](JSON.stringify({ type: 'bot.chat.done', data: { botId: 'nb1', chatId: 'new-chat', sessionId: 's', status: 'completed' } }));
  await wait(120);
  // 切回主对话并重新暂停 Bot，避免影响后续基于当前对话与暂停态的断言。
  Array.from(w.document.querySelectorAll('.bot-ws-chat-pill')).find((b) => b.textContent.includes('主对话'))?.click();
  await wait(200);
  Array.from(w.document.querySelectorAll('.bot-ws-side-tabs button')).find((b) => b.textContent.trim() === '设置')?.click();
  await wait(150);
  await press('.bot-ws-side button', '暂停 Bot');
  await wait(150);
  assert(q('.bot-paused-banner')?.textContent.includes('该 Bot 已暂停'), '测试结束后应恢复暂停态');
  console.log('bot chat auto title OK');

  // Bot 审批卡片：bot.approval_required 事件出现审批条，点击「允许本次」回传决策并收起卡片。
  // Wails 外壳把引擎事件序列化为 JSON 字符串转发，测试按真实形态发送字符串。
  bus['engine:event'](JSON.stringify({
    type: 'bot.approval_required',
    data: {
      botId: 'nb1', chatId: 'dc1', sessionId: 'ms1', approvalId: 'aprv1',
      tool: 'write_file', action: '越界写入', target: '/tmp/outside/x.go', reason: '目标路径超出 Bot 写权限范围',
    },
  }));
  await wait();
  assert(q('.bot-approval-bar'), '应显示挂起的审批卡片');
  assert(q('.sb-needs-you')?.textContent.includes('需要你审批'), 'Bot 审批请求应在侧栏显示待审批聚合入口');
  assert(q('.sb-needs-you')?.textContent.includes('等待审批'), '侧栏待审批入口应显示等待审批标记');
  assert(q('.sb-needs-you-row')?.textContent.includes('新 Bot 改'), '侧栏待审批入口应显示 Bot 名称');
  q('.sb-needs-you-row').click();
  await wait();
  assert(q('.bot-approval-bar'), '从侧栏待审批入口跳转后审批条仍应显示');
  assert(q('.bot-approval-bar').textContent.includes('write_file'), '审批卡片应显示工具名');
  assert(q('.bot-approval-card .bot-approval-head')?.textContent.includes('想要使用工具'), '审批卡片标题应为「Bot 想要使用工具」');
  assert(q('.bot-approval-bar').textContent.includes('等待你确认'), '审批卡片应显示等待你确认标记');
  assert(q('.bot-approval-bar').textContent.includes('动作：越界写入'), '审批卡片应显示动作');
  assert(q('.bot-approval-bar').textContent.includes('目标：/tmp/outside/x.go'), '审批卡片应显示目标');
  assert(q('.bot-approval-bar').textContent.includes('目标路径超出 Bot 写权限范围'), '审批卡片应显示升级原因');
  assert(q('.bot-approval-bar').textContent.includes('10 分钟内'), '审批卡片应提示超时自动拒绝');
  assert(q('.bot-approval-dismiss')?.textContent.includes('不作回答，直接关闭'), '审批卡片应提供直接关闭入口');
  assert(q('.bot-approval-deny')?.textContent.includes('Esc'), '拒绝按钮应标注 Esc 快捷键');
  assert(q('.bot-approval-always')?.textContent.includes('始终允许'), '审批卡片应提供始终允许操作');
  const allowOnceBtn = Array.from(w.document.querySelectorAll('.bot-approval-bar button')).find((b) => b.textContent.includes('允许一次'));
  assert(allowOnceBtn && !allowOnceBtn.disabled, '允许一次');
  allowOnceBtn.click();
  await wait();
  assert.equal(approvalResponses.length, 1);
  assert.deepEqual([approvalResponses[0].botId, approvalResponses[0].approvalId, approvalResponses[0].decision], ['nb1', 'aprv1', 'allow']);
  await wait();
  assert.equal(q('.bot-approval-bar'), null, '提交审批决策后应收起卡片');
  assert.equal(q('.sb-needs-you'), null, '提交审批决策后应清除侧栏待审批入口');
  bus['engine:event'](JSON.stringify({
    type: 'bot.approval_required',
    data: { botId: 'nb1', chatId: 'dc1', sessionId: 'ms1', approvalId: 'aprv2', tool: 'ssh_exec', reason: '远程 SSH 需要人工确认' },
  }));
  await wait();
  bus['engine:event'](JSON.stringify({ type: 'bot.approval_resolved', data: { botId: 'nb1', chatId: 'dc1', approvalId: 'aprv2', allowed: false, status: 'denied' } }));
  await wait();
  assert.equal(q('.bot-approval-bar'), null, '审批解决事件应自动收起卡片');
  console.log('bot approval bar OK');

  // 审批卡片：直接关闭仅收起卡片；Esc 拒绝；始终允许记住工具并自动放行同一工具的后续审批。
  bus['engine:event'](JSON.stringify({
    type: 'bot.approval_required',
    data: {
      botId: 'nb1', chatId: 'dc1', sessionId: 'ms1', approvalId: 'aprv-close',
      tool: 'browser_control', action: '点击网页', target: 'https://www.openai.com', reason: '该操作已标记为禁止自动放行',
    },
  }));
  await wait();
  assert(q('.bot-approval-card'), '应显示审批卡片');
  assert(q('.bot-approval-card').textContent.includes('允许「新 Bot 改」运行工具'), '审批卡片应以一句话说明请求');
  q('.bot-approval-dismiss').click();
  await wait();
  assert.equal(q('.bot-approval-bar'), null, '不作回答应直接关闭审批卡片');
  assert(q('.sb-needs-you'), '直接关闭后侧栏仍应保留待审批入口');
  bus['engine:event'](JSON.stringify({ type: 'bot.approval_resolved', data: { botId: 'nb1', chatId: 'dc1', approvalId: 'aprv-close', status: 'cancelled' } }));
  await wait();
  assert.equal(q('.sb-needs-you'), null, '审批结束后应清除侧栏待审批入口');

  bus['engine:event'](JSON.stringify({
    type: 'bot.approval_required',
    data: { botId: 'nb1', chatId: 'dc1', sessionId: 'ms1', approvalId: 'aprv-esc', tool: 'browser_control', action: '点击网页' },
  }));
  await wait();
  assert(q('.bot-approval-card'), '应按 Esc 拒绝前显示审批卡片');
  w.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait(150);
  assert(approvalResponses.some((r) => r.approvalId === 'aprv-esc' && r.decision === 'deny'), '按 Esc 应拒绝当前审批');
  assert.equal(q('.bot-approval-bar'), null, '拒绝后应收起审批卡片');

  bus['engine:event'](JSON.stringify({
    type: 'bot.approval_required',
    data: { botId: 'nb1', chatId: 'dc1', sessionId: 'ms1', approvalId: 'aprv-always', tool: 'browser_control', action: '点击网页' },
  }));
  await wait();
  const alwaysAllowBtn = Array.from(w.document.querySelectorAll('.bot-approval-card button')).find((b) => b.textContent.includes('始终允许'));
  assert(alwaysAllowBtn && !alwaysAllowBtn.disabled, 'browser_control 应支持始终允许');
  alwaysAllowBtn.click();
  await wait(150);
  assert(approvalResponses.some((r) => r.approvalId === 'aprv-always' && r.decision === 'allow'), '始终允许应允许本次操作');
  assert(String(w.localStorage.getItem('xingzhou.bots.alwaysAllowTools') || '').includes('browser_control'), '始终允许应记住该工具');
  bus['engine:event'](JSON.stringify({
    type: 'bot.approval_required',
    data: { botId: 'nb1', chatId: 'dc1', sessionId: 'ms1', approvalId: 'aprv-auto', tool: 'browser_control', action: '点击网页' },
  }));
  await wait(180);
  assert(approvalResponses.some((r) => r.approvalId === 'aprv-auto' && r.decision === 'allow'), '始终允许后同一工具的审批应自动放行');
  assert.equal(q('.bot-approval-bar'), null, '自动放行的审批不应显示卡片');
  assert.equal(q('.sb-needs-you'), null, '自动放行的审批不应留在待审批列表');
  w.localStorage.removeItem('xingzhou.bots.alwaysAllowTools');
  console.log('bot approval card actions OK');

  // 对话结束/出错时若审批事件没有先行 resolved，也应清理残留的审批卡片。
  bus['engine:event'](JSON.stringify({
    type: 'bot.approval_required',
    data: { botId: 'nb1', chatId: 'dc1', sessionId: 'ms1', approvalId: 'aprv-done', tool: 'browser_control', action: '点击网页' },
  }));
  await wait();
  assert(q('.bot-approval-card'), '审批请求应显示审批卡片');
  bus['engine:event'](JSON.stringify({ type: 'bot.chat.done', data: { botId: 'nb1', chatId: 'dc1' } }));
  await wait(150);
  assert.equal(q('.bot-approval-bar'), null, '对话结束时应收起残留审批卡片');
  bus['engine:event'](JSON.stringify({ type: 'bot.approval_resolved', data: { botId: 'nb1', chatId: 'dc1', approvalId: 'aprv-done', status: 'cancelled' } }));
  await wait();

  // 无审批 ID 的升级事件仅作系统记录，不显示审批条；历史中仍 pending 的审批切回对话时应恢复审批条。
  bus['engine:event'](JSON.stringify({
    type: 'bot.approval_required',
    data: { botId: 'nb1', chatId: 'dc1', sessionId: 'ms1', request: { tool: 'write_file' }, reason: '无审批 ID 的升级' },
  }));
  await wait();
  assert.equal(q('.bot-approval-bar'), null, '无审批 ID 的升级不应显示审批卡片');
  w.__botHistoryEntries = [
    {
      seq: 11,
      kind: 'system',
      createdAt: '2026-12-21T02:00:00Z',
      payload: {
        approvalRequired: true, approvalId: 'aprv3', status: 'pending', tool: 'list_dir',
        action: '浏览工作区外目录', target: '/tmp/xingzhou-project', reason: '读取授权范围外的路径需要人工确认',
      },
    },
  ];
  const secondPill = Array.from(w.document.querySelectorAll('.bot-ws-chat-pill')).find((b) => b.textContent.includes('第二个对话'));
  assert(secondPill, '应存在第二个对话入口');
  secondPill.click();
  await wait(160);
  assert(q('.bot-approval-bar')?.textContent.includes('list_dir'), '切回含待审批条目的对话应恢复审批条');
  assert(q('.bot-approval-bar')?.textContent.includes('读取授权范围外的路径需要人工确认'), '恢复的审批条应显示原因');
  w.__botHistoryEntries = [
    ...w.__botHistoryEntries,
    {
      seq: 12,
      kind: 'system',
      createdAt: '2026-12-21T02:00:10Z',
      payload: { approvalResolved: true, approvalId: 'aprv3', status: 'denied', allowed: false, tool: 'list_dir', text: '人工已拒绝' },
    },
  ];
  Array.from(w.document.querySelectorAll('.bot-ws-chat-pill')).find((b) => b.textContent.includes('主对话'))?.click();
  await wait(140);
  Array.from(w.document.querySelectorAll('.bot-ws-chat-pill')).find((b) => b.textContent.includes('第二个对话'))?.click();
  await wait(160);
  assert.equal(q('.bot-approval-bar'), null, '已解决的审批不应恢复审批条');
  const noticeGroup = q('.bot-notice-group');
  assert(noticeGroup, '已解决的审批记录应聚合为折叠组');
  assert(!noticeGroup.hasAttribute('open'), '审批记录默认应折叠，不逐条占满对话区');
  assert(noticeGroup.querySelector('.bot-notice-summary')?.textContent.includes('审批与授权记录'), '折叠组摘要应标明记录类型');
  assert(noticeGroup.querySelector('.bot-notice-summary')?.textContent.includes('已拦截 1'), '折叠组摘要应统计已拦截数量');
  const noticeRows = Array.from(noticeGroup.querySelectorAll('.bot-notice-row'));
  assert.equal(noticeRows.length, 1, '同一审批的等待与结果应合并为一条结果记录');
  assert(noticeRows[0].textContent.includes('人工已拒绝'), '展开后的明细应保留审批结果');
  w.__botHistoryEntries = [];
  console.log('bot approval history restore OK');
  // Bot 左侧轮次导航：按用户提问生成锚点，悬停预览摘要，点击切换当前轮次。
  w.__botHistoryEntries = [
    { seq: 20, kind: 'system', createdAt: '2026-12-21T02:00:50Z', payload: { approvalResolved: true, approvalId: 'aprv-x', status: 'allowed', allowed: true, tool: 'read_file', text: '人工已允许本次（read_file）' } },
    { seq: 21, kind: 'user', createdAt: '2026-12-21T02:01:00Z', payload: { text: '第一个问题' } },
    { seq: 22, kind: 'tool', createdAt: '2026-12-21T02:01:02Z', payload: { name: 'read_file', status: 'completed', detail: '/tmp/demo.go' } },
    { seq: 23, kind: 'assistant', createdAt: '2026-12-21T02:01:05Z', payload: { text: '第一个回答' } },
    { seq: 24, kind: 'user', createdAt: '2026-12-21T02:02:00Z', payload: { text: '第二个问题' } },
    { seq: 25, kind: 'assistant', createdAt: '2026-12-21T02:02:05Z', payload: { text: '第二个回答' } },
  ];
  Array.from(w.document.querySelectorAll('.bot-ws-chat-pill')).find((b) => b.textContent.includes('主对话'))?.click();
  await wait(200);
  const botTurnNav = q('.bot-chat-pane > .turn-nav');
  assert(botTurnNav, 'Bot 对话左侧应显示轮次导航条');
  const botMarkers = Array.from(botTurnNav.querySelectorAll('.turn-markers button'));
  assert.equal(botMarkers.length, 2, 'Bot 轮次导航应按用户提问生成两轮锚点');
  assert(botMarkers[1].classList.contains('current'), '默认高亮最新一条轮次');
  botMarkers[0].dispatchEvent(new w.MouseEvent('mouseover', { bubbles: true }));
  await wait();
  assert(botTurnNav.querySelector('.turn-preview')?.textContent.includes('第一个问题'), '悬停轮次锚点应显示问题摘要');
  botMarkers[0].click();
  await wait();
  assert(botMarkers[0].classList.contains('current'), '点击轮次锚点后应高亮对应轮次');
  // 消息转录：工具调用以单行活动行展示；助手输出为无卡片正文，用户消息不显示时间。
  const toolLine = q('.bot-chat-list .bot-tool-line');
  assert(toolLine?.textContent.includes('读取了') && toolLine.textContent.includes('/tmp/demo.go'), '历史工具调用应显示为单行活动行');
  assert.equal(q('.bot-chat-list .bot-entry-assistant .bot-entry-head'), null, '助手输出不应再显示头像名称表头卡片');
  assert.equal(q('.bot-chat-list .bot-entry-user-time'), null, '用户消息不再单独显示时间文本');
  // 执行过程与审批记录默认折叠，可通过对话条「过程」开关整体关闭/恢复。
  const processGroup = q('.bot-chat-list .bot-process-group');
  assert(processGroup, '工具调用应聚合为执行过程折叠组');
  assert(!processGroup.hasAttribute('open'), '执行过程默认应折叠');
  assert(processGroup.querySelector('.bot-process-summary')?.textContent.includes('执行过程'), '折叠组摘要应标明执行过程');
  assert(processGroup.querySelector('.bot-process-summary')?.textContent.includes('1 步'), '折叠组摘要应显示步骤数');
  assert(q('.bot-chat-list .bot-notice-group'), '审批记录应保持折叠组展示');
  const processToggle = q('.bot-process-toggle');
  assert(processToggle && processToggle.getAttribute('aria-pressed') === 'true', '对话条应提供执行过程开关');
  processToggle.click();
  await wait();
  assert.equal(q('.bot-chat-list .bot-process-group'), null, '关闭过程开关后应隐藏执行过程组');
  assert.equal(q('.bot-chat-list .bot-notice-group'), null, '关闭过程开关后应隐藏审批记录组');
  assert(q('.bot-process-toggle')?.getAttribute('aria-pressed') === 'false', '过程开关应切换为关闭态');
  q('.bot-process-toggle').click();
  await wait();
  assert(q('.bot-chat-list .bot-process-group'), '再次打开过程开关应恢复显示');
  w.__botHistoryEntries = [];
  console.log('bot turn navigation OK');
  Array.from(w.document.querySelectorAll('.bot-ws-chat-pill')).find((b) => b.textContent.includes('第二个对话'))?.click();
  await wait(140);
  // 运行中的对话：字符串事件应驱动流式输出，点击停止后应立即退出运行态并恢复发送按钮。
  w.__botRunning = true;
  const stopMainPill = Array.from(w.document.querySelectorAll('.bot-ws-chat-pill')).find((b) => b.textContent.includes('主对话'));
  stopMainPill.click();
  await wait(180);
  assert(q('.bot-stop-btn'), '运行中的对话应显示停止按钮');
  assert.equal(q('.bot-run-bar'), null, '运行状态只保留对话内的实时条目，不再额外显示重复的运行状态条');
  assert(q('.bot-bubble-assistant.is-streaming'), '运行中的对话应在消息流内显示实时状态气泡');
  assert(q('.bot-bubble-assistant.is-streaming')?.textContent.includes('正在思考'), '实时气泡应提示正在思考');
  assert.equal(w.document.querySelectorAll('.bot-stop-btn').length, 1, '停止入口应只有一个');
  bus['engine:event'](JSON.stringify({
    type: 'bot.chat.delta',
    data: { botId: 'nb1', chatId: 'dc1', sessionId: 's', text: '正在定位浏览器窗口…' },
  }));
  await wait();
  assert(q('.bot-chat-pane')?.textContent.includes('正在定位浏览器窗口'), '字符串引擎事件应驱动实时流式回复');
  const cancelsBeforeStop = botRequests.filter((r) => r.method === 'bot.chat.cancel').length;
  q('.bot-stop-btn').click();
  await wait(150);
  const stopCalls = botRequests.filter((r) => r.method === 'bot.chat.cancel');
  assert.equal(stopCalls.length, cancelsBeforeStop + 1, '点击停止应调用 bot.chat.cancel');
  assert.equal(stopCalls[stopCalls.length - 1].chatId, 'dc1', '停止应针对当前对话');
  assert.equal(q('.bot-stop-btn'), null, '取消成功后应立即退出运行态并恢复发送按钮');
  assert.equal(q('.bot-bubble-assistant.is-streaming'), null, '取消后实时状态气泡应消失');
  assert(!q('.bot-chat-pane')?.textContent.includes('正在定位浏览器窗口'), '取消后应清空未保存的流式输出');
  w.__botRunning = false;
  w.__botHistoryEntries = [];
  console.log('bot stop chat OK');

  // Bot 工作台：暂停横幅、对话重命名/归档/删除（弹窗与菜单）、私有文件树浏览与预览。
  assert(q('.bot-paused-banner')?.textContent.includes('该 Bot 已暂停'), '暂停的 Bot 应显示暂停横幅');
  q('.bot-chat-pill-more').click();
  await wait();
  assert(q('.bot-chat-menu')?.textContent.includes('重命名'), '对话 ⋯ 菜单应包含重命名');
  Array.from(w.document.querySelectorAll('.bot-chat-menu button')).find((b) => b.textContent.includes('重命名')).click();
  await wait();
  assert(q('.bot-chat-dialog input'), '重命名弹窗应带出输入框');
  await setText(q('.bot-chat-dialog input'), '改过的对话');
  await press('.bot-chat-dialog button', '保存');
  await wait(160);
  const wsRenameReq = botChatAdminRequests.filter((r) => r.method === 'bots.chat.rename' && r.chatId === 'dc1').pop();
  assert(wsRenameReq, '保存重命名应调用 bots.chat.rename');
  assert.equal(wsRenameReq.title, '改过的对话');
  assert.equal(wsRenameReq.chatId, 'dc1');
  assert(Array.from(w.document.querySelectorAll('.bot-ws-chat-pill')).some((b) => b.textContent.includes('改过的对话')), '重命名后对话条应显示新标题');
  // 切到第二个对话并归档：归档后该对话从对话条消失并切回主对话。
  Array.from(w.document.querySelectorAll('.bot-ws-chat-pill')).find((b) => b.textContent.includes('第二个对话'))?.click();
  await wait(160);
  q('.bot-chat-pill-more').click();
  await wait();
  await press('.bot-chat-menu button', '归档对话');
  await wait(160);
  const wsArchiveReq = botChatAdminRequests.find((r) => r.method === 'bots.chat.archive');
  assert(wsArchiveReq, '归档应调用 bots.chat.archive');
  assert.deepEqual([wsArchiveReq.chatId, wsArchiveReq.archived], ['chat-nb1', true]);
  assert(!Array.from(w.document.querySelectorAll('.bot-ws-chat-pill')).some((b) => b.textContent.includes('第二个对话')), '归档后的对话不应出现在对话条');
  // 全部对话面板中仍能看到已归档对话并删除（需二次确认）。
  q('.bot-all-chats-btn').click();
  await wait();
  const allPanel = q('.bot-all-chats-panel');
  assert(allPanel && allPanel.textContent.includes('已归档'), '全部对话面板应列出已归档对话');
  await press('.bot-all-chats-row button', '删除');
  await wait();
  assert(q('.bot-chat-dialog'), '删除对话应弹出确认弹窗');
  await press('.bot-chat-dialog button', '删除对话');
  await wait(160);
  const wsDeleteReq = botChatAdminRequests.find((r) => r.method === 'bots.chat.delete');
  assert(wsDeleteReq && wsDeleteReq.chatId === 'chat-nb1', '确认后应调用 bots.chat.delete ' + JSON.stringify(botChatAdminRequests));
  assert.equal(q('.bot-chat-dialog'), null, '删除完成后应关闭确认弹窗');
  // 私有文件标签：加载根目录、展开目录、预览文件内容。
  Array.from(w.document.querySelectorAll('.bot-ws-side-tabs button')).find((b) => b.textContent.trim() === '文件')?.click();
  await wait(220);
  assert(q('.bot-file-tree')?.textContent.includes('docs'), '文件标签应列出私有工作区根目录');
  await press('.bot-file-row', 'docs');
  await wait(200);
  assert(q('.bot-file-tree')?.textContent.includes('notes.md'), '展开目录后应列出子文件');
  await press('.bot-file-row', 'notes.md');
  await wait(200);
  assert(q('.bot-file-preview-body')?.textContent.includes('# 笔记'), '点击文件应读取并预览内容');
  console.log('bot workspace chat admin + files OK');
  // 切回项目内会话，供后续项目协作界面断言使用
  q('.session-item').click();
  await wait(200);

  // 验证顶栏「多 Bot」按钮与主屏实时协作横幅可见，且可切换独立评议并排对比。
  assert(q('.header-team-btn'));
  assert(q('.team-live-bar'));
  assert(q('.team-live-pills .team-step-pill'));
  // 协作实时横幅：暂停/继续、补充要求、用量与补充要求展示
  const livePipeline = teams.find((item) => item.mode === 'pipeline');
  livePipeline.usage = { inputTokens: 1200, outputTokens: 300, totalTokens: 1500, rounds: 3 };
  livePipeline.steps[0].usage = { inputTokens: 1200, outputTokens: 300, totalTokens: 1500, rounds: 3 };
  await press('.team-live-bar button', '暂停');
  assert.deepEqual(botRequests.filter((r) => r.method === 'bot.team.pause').map((r) => r.teamId), [livePipeline.id]);
  await wait(250);
  assert(Array.from(w.document.querySelectorAll('.team-live-bar button')).some((b) => b.textContent.includes('继续协作')), '暂停后应显示继续协作');
  await press('.team-live-bar button', '继续协作');
  assert.deepEqual(botRequests.filter((r) => r.method === 'bot.team.resume').map((r) => r.teamId), [livePipeline.id]);
  await wait(250);
  assert(q('.team-live-bar').textContent.includes('1.5k tokens'), '实时横幅应展示协作累计 token 用量');
  await press('.team-live-bar button', '展开详情');
  assert(q('.team-focus-list .team-focus-item'), '流水线展开后应显示步骤列表');
  assert.equal(w.document.querySelectorAll('.team-focus-card').length, 1, '流水线看板一次只聚焦一个步骤详情');
  assert(q('.team-focus-item.active'), '默认应聚焦需要处理或最近完成的步骤');
  assert(!q('.team-notes'), '尚未追加补充要求时不应显示补充要求列表');
  await setText(q('.team-note-bar input'), '优先保证兼容性');
  await press('.team-note-bar button', '追加要求');
  const noteReq = botRequests.find((r) => r.method === 'bot.team.note');
  assert.deepEqual(noteReq && [noteReq.teamId, noteReq.text], [livePipeline.id, '优先保证兼容性']);
  await wait(250);
  assert(q('.team-notes')?.textContent.includes('优先保证兼容性'), '追加补充要求后应在看板显示');
  await press('.team-live-bar button', '收起看板');
  q('.header-team-btn').click();
  await wait();
  assert(q('.project-bots'));
  await press('.team-run-actions button', '停止协作');
  await press('.team-mode-tabs button', '独立评议');
  q('.bot-command fieldset input').click();
  await setText(q('.bot-command textarea'), '对比两种架构方案');
  await press('.bot-command button', '开始独立评议');
  const delibOrder = botRequests.find((item) => item.mode === 'deliberate');
  assert(delibOrder && delibOrder.goal === '对比两种架构方案');
  assert.equal(delibOrder.maxRework, undefined);
  assert.equal(q('.project-bots'), null);
  q('.header-team-btn').click();
  await wait();
  assert(q('.project-bots'));
  assert(q('.team-compare-grid .team-compare-card'));
  const stanceTags = Array.from(w.document.querySelectorAll('.team-compare-card .team-stance-tag')).map((el) => el.textContent.trim());
  assert(stanceTags.includes('提议 P1') && stanceTags.includes('提议 P2'), `独立评议卡片应显示立场标签，实际 ${stanceTags.join(' | ')}`);
  assert(Array.from(w.document.querySelectorAll('.team-compare-card .team-usage-pill')).some((el) => el.textContent.includes('600')), '评议卡片应显示步骤 token 用量');
  console.log('header entry + live collaboration bar + deliberate side-by-side compare OK');

  // 待人工决策：主屏横幅直接提供返工意见输入与接受当前结果入口。
  const pipelineTeam = teams.find((item) => item.mode === 'pipeline');
  teams[0].status = 'completed';
  pipelineTeam.status = 'needs_decision';
  pipelineTeam.outcome = 'needs_decision';
  pipelineTeam.conclusion = '已完成 1 轮自动返工，复核仍指出阻塞问题，等待人工决策。';
  await wait(1400);
  assert(q('.team-live-bar').textContent.includes('待人工决策'));
  await press('.team-live-bar button', '展开详情');
  assert(q('.team-decision-bar'));
  assert(q('.team-conclusion')?.textContent.includes('待人工决策'));
  assert(q('.team-conclusion')?.textContent.includes('已完成 1 轮自动返工'));
  await setText(q('.team-decision-bar input'), '按复核意见修复剩余问题');
  await press('.team-decision-bar button', '继续返工');
  const reworkRequest = botRequests.find((item) => item.method === 'bot.team.rework');
  assert.deepEqual(reworkRequest && [reworkRequest.teamId, reworkRequest.feedback], [pipelineTeam.id, '按复核意见修复剩余问题']);
  pipelineTeam.status = 'needs_decision';
  await wait(1400);
  await press('.team-decision-bar button', '接受当前结果');
  const acceptRequest = botRequests.find((item) => item.method === 'bot.team.accept');
  assert.equal(acceptRequest?.teamId, pipelineTeam.id);
  console.log('needs_decision rework + accept decision actions OK');

  // 空聊天状态：chat.create 成功但 chat.send 失败时，输入框草稿应迁移到新会话并保留
  w.document.getElementById('root').innerHTML = '';
  let createdChat = null;
  const baseCall = w.go.main.App.EngineCall;
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'chat.list') return reply({ items: [] });
    if (name === 'chat.create') {
      createdChat = { id: 'fresh', projectId: params.projectId ?? null, title: '新聊天', createdAt: '2026-01-01' };
      return reply(createdChat);
    }
    if (name === 'chat.send') return { error: { code: 'internal_error', message: '模拟发送失败' } };
    if (name === 'chat.delete') return reply({ ok: true });
    if (name === 'chat.messages') return reply({ items: [] });
    if (name === 'chat.get' && params.chatId === 'fresh') return reply(createdChat);
    return baseCall(name, raw);
  };
  w.eval(bundle);
  await wait(350);
  const freshArea = q('textarea.composer-textarea');
  assert(freshArea);
  freshArea.focus();
  Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(freshArea, '这段内容不能丢');
  freshArea.dispatchEvent(new w.Event('input', { bubbles: true }));
  await wait();
  q('.send-btn').click();
  await wait(200);
  assert(createdChat, '应调用 chat.create 创建新会话');
  assert.equal(freshArea.value, '这段内容不能丢');
  // 删除新会话回到空状态后，原 __new__ 草稿应已清空，不会幽灵回填
  q('.session-item.selected').dispatchEvent(new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  await wait();
  await press('.context-menu button', '删除聊天');
  assert.equal(q('textarea.composer-textarea').value, '');
  console.log('empty-state send failure migrates and clears draft OK');

  // 空白新聊天防重复：当前已是未动过的新聊天时，再点「新聊天」保持原页且不调用 chat.create；写了草稿后再点才新建。
  w.document.getElementById('root').innerHTML = '';
  const blankChats = [];
  let blankCreateCalls = 0;
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'chat.list') return reply({ items: blankChats });
    if (name === 'chat.create') {
      blankCreateCalls += 1;
      const created = {
        id: 'blank' + blankCreateCalls,
        projectId: params.projectId ?? null,
        title: '新聊天',
        createdAt: '2026-01-01',
        updatedAt: '2026-01-01',
        activeTaskId: null,
      };
      blankChats.unshift(created);
      return reply(created);
    }
    if (name === 'chat.get') return reply(blankChats.find((c) => c.id === params.chatId) || null);
    if (name === 'chat.messages') return reply({ items: [] });
    if (name === 'chat.delete') {
      const idx = blankChats.findIndex((c) => c.id === params.chatId);
      if (idx >= 0) blankChats.splice(idx, 1);
      return reply({ ok: true });
    }
    return baseCall(name, raw);
  };
  w.eval(bundle);
  await wait(350);
  const clickNewChat = async () => {
    await press('.sb-top-nav button', '新建');
    await press('.sb-create-menu button', '新对话');
    await wait(200);
  };
  assert(q('.sb-top-nav'), '应显示侧栏新建入口');
  await clickNewChat();
  assert.equal(blankCreateCalls, 1, '首次点击应创建一条新聊天');
  await clickNewChat();
  assert.equal(blankCreateCalls, 1, '空白新聊天未做任何修改时再次点击不应再创建');
  assert.equal(blankChats.length, 1);
  assert(q('.session-item.selected')?.textContent.includes('新聊天'));
  const blankArea = q('textarea.composer-textarea');
  assert(blankArea);
  Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(blankArea, '先写点东西');
  blankArea.dispatchEvent(new w.Event('input', { bubbles: true }));
  await wait();
  await clickNewChat();
  assert.equal(blankCreateCalls, 2, '已有草稿时再点新聊天应创建新的空白聊天');
  assert.equal(blankChats.length, 2);
  console.log('new chat dedup + draft creates new OK');

  // 协作步骤简报：折叠为一行摘要，不再以大段用户气泡展示；点开可查看完整内部指令。
  w.document.getElementById('root').innerHTML = '';
  const briefText = '用户指令\n开发一个 计算器，html 页面的\n\n协作分工（第 1 轮返工修复）\n根据以下复核/人工返工意见定位并修复阻塞问题。\n\n用户补充指令\n按复核意见修复剩余问题';
  const briefMessages = [
    { id: 'tb0', role: 'user', text: briefText, images: [], taskId: 't9', createdAt: '2026-01-01' },
    { id: 'tb1', role: 'assistant', text: '返工完成', images: [], taskId: 't9', createdAt: '2026-01-01' },
  ];
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'chat.list') return reply({ items: [chat] });
    if (name === 'chat.get') return reply(chat);
    if (name === 'chat.messages') return reply({ items: briefMessages });
    return baseCall(name, raw);
  };
  w.eval(bundle);
  await wait(350);
  const briefCard = q('.team-brief-card');
  assert(briefCard, '应渲染协作简报折叠卡片');
  assert.equal(briefCard.open, false);
  const briefSummary = briefCard.querySelector('summary')?.textContent || '';
  assert(briefSummary.includes('第 1 轮返工修复'));
  assert(briefSummary.includes('开发一个 计算器，html 页面的'));
  assert(briefSummary.includes('补充：按复核意见修复剩余问题'));
  assert(briefSummary.includes('给 Bot 的内部指令'));
  assert(briefCard.querySelector('.team-brief-body')?.textContent.includes('协作分工（第 1 轮返工修复）'));
  const briefTitles = Array.from(briefCard.querySelectorAll('.team-brief-section-title')).map((el) => el.textContent);
  assert.deepEqual(briefTitles, ['用户指令', '协作分工（第 1 轮返工修复）', '用户补充指令']);
  assert.equal(briefCard.querySelectorAll('.team-brief-section-body').length, 3);
  assert(briefCard.querySelectorAll('.team-brief-section-body')[1].textContent.includes('根据以下复核/人工返工意见'));
  assert.equal(w.document.querySelector('.user-bubble'), null);
  console.log('team brief folded card OK');

  // 模型列表自动保存：给已保存的提供商添加模型后自动落盘，不再依赖点击「保存提供商」，也不丢已有模型。
  w.document.getElementById('root').innerHTML = '';
  const providerConfig = (models) => ({
    providers: [{ id: 'prov1', name: 'lcy 本机', baseUrl: 'http://127.0.0.1:7864/v1', hasApiKey: true, models }],
    search: { enabled: false, provider: 'bing' },
    credentialStorage: 'file',
    environmentModel: false,
    workspaceRoot: '',
  });
  const providerSaves = [];
  w.go.main.App.EngineHello = async () => reply({
    mode: 'core',
    engineVersion: '0.4.0-beta.1',
    capabilities: { chatSend: true, chats: true, projects: true, persistence: true, modelSettings: true, projectBots: true, providerSettings: true },
    limits: {},
  });
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'config.get') return reply(providerConfig([{ id: 'm1', name: 'm1', supportsImage: false }]));
    if (name === 'provider.models') return reply({ modelIds: ['m1', 'm2', 'm3'] });
    if (name === 'provider.save') {
      providerSaves.push(params);
      return reply(providerConfig(params.models));
    }
    if (name === 'chat.list') return reply({ items: [chat] });
    if (name === 'chat.messages') return reply({ items: [] });
    if (name === 'project.list') return reply([p]);
    if (name === 'model.list') return reply([{ id: 'prov1:m1', name: 'm1', supportsImage: false }]);
    return baseCall(name, raw);
  };
  w.eval(bundle);
  await wait(350);
  q('.settings-entry-btn').click();
  await wait(350);
  assert(q('.settings-modal'));
  const agentNav = Array.from(w.document.querySelectorAll('.settings-nav-item')).find((item) =>
    item.textContent.includes('智能体与工具'),
  );
  assert(agentNav?.querySelector('svg'), '「智能体与工具」导航项应与其他项一样显示图标');
  assert(q('.model-autosave-hint')?.textContent.includes('自动保存'));
  await press('.models-card-actions button', '拉取模型列表');
  await wait(150);
  const pickRow = (id) => Array.from(w.document.querySelectorAll('.remote-model-row')).find((row) => row.textContent.includes(id));
  assert(pickRow('m2') && pickRow('m3'));
  pickRow('m2').click();
  await wait(650);
  assert.equal(providerSaves.length, 1);
  assert.deepEqual(providerSaves[0].models.map((m) => m.id), ['m1', 'm2']);
  assert.deepEqual([providerSaves[0].id, providerSaves[0].name, providerSaves[0].baseUrl], ['prov1', 'lcy 本机', 'http://127.0.0.1:7864/v1']);
  pickRow('m3').click();
  await wait(650);
  assert.equal(providerSaves.length, 2);
  assert.deepEqual(providerSaves[1].models.map((m) => m.id), ['m1', 'm2', 'm3']);
  assert(w.document.querySelector('.settings-status')?.textContent.includes('已自动保存'));
  console.log('provider model auto-save OK');

  // 添加模型弹窗：上下文窗口与最大输出改为常用档位下拉，并保留「自定义…」输入。
  await press('.models-card-actions button', '手动添加');
  await wait();
  assert(q('.model-editor-modal'));
  await setText(q('.model-editor-modal input[type="text"]'), 'm4');
  const limitSelects = w.document.querySelectorAll('.field-two-col select');
  assert.equal(limitSelects.length, 2);
  const contextOptions = Array.from(limitSelects[0].options).map((o) => o.textContent);
  assert.deepEqual(contextOptions, ['300K', '600K', '960K', '自定义…']);
  const outputOptions = Array.from(limitSelects[1].options).map((o) => o.textContent);
  ['未设置（跟随模型）', '4K', '8K', '16K', '32K', '64K', '128K', '256K', '1M', '自定义…'].forEach((label) => {
    assert(outputOptions.includes(label), `missing output option ${label}`);
  });
  const selectValue = (el, value) => {
    el.value = value;
    el.dispatchEvent(new w.Event('change', { bubbles: true }));
  };
  selectValue(limitSelects[0], '600000');
  selectValue(limitSelects[1], '64000');
  await wait();
  assert.equal(limitSelects[0].value, '600000');
  assert.equal(limitSelects[1].value, '64000');
  assert.equal(q('.field-two-col input[type="text"]'), null);
  selectValue(limitSelects[1], '__custom__');
  await wait();
  const customInput = q('.field-two-col input[type="text"]');
  assert(customInput, '最大输出切换到自定义后应出现输入框');
  await setText(customInput, '96K');
  await press('.submodal-foot button', '保存');
  await wait(700);
  const savedModel = providerSaves[2]?.models.find((m) => m.id === 'm4');
  assert(savedModel, '新添加的模型应自动保存');
  assert.equal(savedModel.contextWindow, 600000);
  assert.equal(savedModel.maxOutputTokens, 96000);
  console.log('model editor token limit dropdown OK');

  // 记住上次打开的会话：重新打开时恢复到关闭前的会话，而不是排序第一的会话。
  w.document.getElementById('root').innerHTML = '';
  let savedPrefs = { theme: 'dark', fontSize: 13, codeFontSize: 12, readingWidth: 780, sendKey: 'enter', expandToolSteps: false, fullAccess: false, reasoningEffort: '', lastChatId: 'old' };
  w.go.main.App.LoadUiPrefs = async () => ({ ...savedPrefs });
  w.go.main.App.SaveUiPrefs = async (prefs) => { savedPrefs = { ...savedPrefs, ...prefs }; };
  const sessionChats = [
    { ...chat, id: 'latest', title: '最新会话', projectId: null, createdAt: '2026-01-03T00:00:00Z', updatedAt: '2026-01-03T00:00:00Z' },
    { ...chat, id: 'old', title: '上次会话', projectId: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
  ];
  let openedChatId = null;
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'chat.list') return reply({ items: sessionChats, nextCursor: null });
    if (name === 'chat.get') {
      openedChatId = params.chatId;
      return reply(sessionChats.find((c) => c.id === params.chatId));
    }
    if (name === 'chat.messages') return reply({ items: [], nextCursor: null });
    if (name === 'project.list') return reply([]);
    if (name === 'model.list') return reply([]);
    if (name === 'model.settings.get') return reply({ modelId: null });
    return baseCall(name, raw);
  };
  w.eval(bundle);
  await wait(350);
  assert.equal(openedChatId, 'old');
  assert(q('.session-item.selected')?.textContent.includes('上次会话'));
  // 切换到排序第一的「最新会话」后应记录新会话；再次重新打开时恢复到它。
  const latestItem = Array.from(w.document.querySelectorAll('.session-item')).find((el) => el.textContent.includes('最新会话'));
  assert(latestItem);
  latestItem.click();
  await wait(250);
  assert.equal(savedPrefs.lastChatId, 'latest');
  w.document.getElementById('root').innerHTML = '';
  w.eval(bundle);
  await wait(350);
  assert.equal(openedChatId, 'latest');
  assert(q('.session-item.selected')?.textContent.includes('最新会话'));
  console.log('restore last opened chat OK');

  // 历史记录：删除 Bot 后引用它的协作归档到历史记录，不再作为「会话已移除」的脏数据留在主屏与当前协作列表。
  w.document.getElementById('root').innerHTML = '';
  w.go.main.App.LoadUiPrefs = async () => ({ theme: 'dark', fontSize: 13, codeFontSize: 12, readingWidth: 780, sendKey: 'enter', expandToolSteps: false, fullAccess: false, reasoningEffort: '' });
  w.go.main.App.SaveUiPrefs = async () => {};
  const histProject = { id: 'ph', name: 'hist', path: '/hist' };
  const histModel = { id: 'hm', name: '历史模型' };
  const histBots = [
    { ...chat, id: 'hb1', title: '旧开发', projectId: 'ph', botModelId: 'hm', updatedAt: '2026-01-02T00:00:00Z' },
    { ...chat, id: 'hb2', title: '旧审查', projectId: 'ph', botModelId: 'hm', updatedAt: '2026-01-02T00:00:00Z' },
  ];
  const histTeams = [{
    id: 'ht1', projectId: 'ph', goal: '旧功能', mode: 'pipeline', status: 'completed',
    steps: [
      { id: 'step-0', chatId: 'hb1', name: '旧开发', role: 'investigator', status: 'completed', excerpt: '调查摘要' },
      { id: 'step-1', chatId: 'hb1', name: '旧开发', role: 'implementer', status: 'completed' },
      { id: 'step-2', chatId: 'hb2', name: '旧审查', role: 'reviewer', status: 'completed', verdict: 'pass' },
    ],
  }];
  const histDeleted = [];
  const histDeleteCalls = [];
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'project.list') return reply([histProject]);
    if (name === 'chat.list') return reply({ items: histBots.filter((b) => !b.deleted), nextCursor: null });
    if (name === 'chat.get') return reply(histBots.find((b) => b.id === params.chatId));
    if (name === 'chat.messages') return reply({ items: [], nextCursor: null });
    if (name === 'model.list') return reply([histModel]);
    if (name === 'model.settings.get') return reply({ modelId: 'hm' });
    if (name === 'bot.team.list') return reply(histTeams.filter((t) => !t.archived));
    if (name === 'bot.team.history') return reply({ teams: histTeams.filter((t) => t.archived), deletedChats: histDeleted });
    if (name === 'chat.delete') {
      const target = histBots.find((b) => b.id === params.chatId);
      if (target) target.deleted = true;
      histDeleteCalls.push(params.chatId);
      for (const team of histTeams) {
        if (team.archived) continue;
        let touched = false;
        for (const step of team.steps) {
          if (step.chatId === params.chatId) {
            step.status = 'unavailable';
            touched = true;
          }
        }
        if (touched) team.archived = true;
      }
      if (target) {
        histDeleted.push({ chatId: target.id, title: target.title, projectId: 'ph', modelId: target.botModelId, deletedAt: '2026-12-17T14:00:00Z' });
      }
      return reply({ deleted: true, chatId: params.chatId });
    }
    return reply(fixtures[name]);
  };
  w.eval(bundle);
  await wait(400);
  assert(q('.team-live-bar')?.textContent.includes('旧功能'));
  q('.header-team-btn').click();
  await wait(150);
  assert(q('.project-bots'));
  assert.equal(q('.bot-archive'), null);
  // 删除第一个 Bot：协作立即归档并刷新历史记录。
  const histRow = (title) => Array.from(w.document.querySelectorAll('.bot-roster li')).find((li) => li.textContent.includes(title));
  Array.from(histRow('旧开发').querySelectorAll('button')).find((b) => b.textContent.trim() === '删除').click();
  await wait(200);
  assert.deepEqual(histDeleteCalls, ['hb1']);
  assert(q('.bot-archive'), '删除 Bot 后应出现历史记录入口');
  const histSummary = q('.bot-archive summary')?.textContent || '';
  assert(histSummary.includes('历史记录'));
  assert(histSummary.includes('已删除 Bot 1'));
  assert(histSummary.includes('归档协作 1'));
  const deletedRow = q('.bot-deleted-list li');
  assert(deletedRow?.textContent.includes('旧开发'));
  assert(deletedRow?.textContent.includes('历史模型'));
  assert(deletedRow?.textContent.includes('删除'));
  assert(q('.bot-archive .bot-run summary')?.textContent.includes('旧功能'));
  assert(q('.bot-archive .bot-run summary')?.textContent.includes('协作结束'));
  assert(q('.bot-archive .team-step-cards')?.textContent.includes('会话已移除'));
  const archiveButtons = Array.from(w.document.querySelectorAll('.bot-archive button')).map((b) => b.textContent.trim());
  ['重试此步', '打回返工', '查看会话', '接受当前结果', '停止协作'].forEach((label) => {
    assert(!archiveButtons.includes(label), `归档协作不应提供「${label}」操作`);
  });
  assert.equal(w.document.querySelectorAll('.project-bots-body > .bot-run-list').length, 0);
  assert.equal(q('.team-live-bar'), null, '归档后主屏协作条不应继续显示旧协作');
  // 再删除第二个 Bot：历史记录累加已删除 Bot 数量，归档协作仍保留。
  Array.from(histRow('旧审查').querySelectorAll('button')).find((b) => b.textContent.trim() === '删除').click();
  await wait(200);
  assert.deepEqual(histDeleteCalls, ['hb1', 'hb2']);
  assert(q('.bot-archive summary')?.textContent.includes('已删除 Bot 2'));
  assert.equal(w.document.querySelectorAll('.bot-deleted-list li').length, 2);
  console.log('deleted bot archive history OK');

  // 多 Bot 群聊：侧栏群聊入口、共享上下文消息流、@ 提及补全、回复对象切换与新建群聊弹窗。
  w.document.getElementById('root').innerHTML = '';
  w.go.main.App.LoadUiPrefs = async () => ({ theme: 'dark', fontSize: 13, codeFontSize: 12, readingWidth: 780, sendKey: 'enter', expandToolSteps: false, fullAccess: false, reasoningEffort: '' });
  w.go.main.App.SaveUiPrefs = async () => {};
  const gProject = { id: 'gp', name: 'test', path: '/Users/lcy/code/test' };
  const gModel = { id: 'gm', name: '群聊模型' };
  const gBots = [
    { ...chat, id: 'gb1', title: '大肥鱼', projectId: 'gp', botModelId: 'gm', updatedAt: '2026-01-01T00:00:00Z', activeTaskId: null },
    { ...chat, id: 'gb2', title: 'c', projectId: 'gp', botModelId: 'gm', updatedAt: '2026-01-01T00:00:00Z', activeTaskId: null },
  ];
  const gMembers = [
    { botId: 'gb1', name: '大肥鱼', modelId: 'gm', modelName: '群聊模型' },
    { botId: 'gb2', name: 'c', modelId: 'gm', modelName: '群聊模型' },
  ];
  const gGroup = {
    id: 'gg1', projectId: 'gp', name: 'test', memberIds: ['gb1', 'gb2'], replyMode: { kind: 'all' },
    discussion: { enabled: false, mode: 'sequential', order: ['gb1', 'gb2'], rounds: 1 },
    members: gMembers, latestPreview: 'c: 这个群可以当作共享上下文的讨论空间', latestAt: '2026-12-17T14:20:00Z',
    running: false, createdAt: '2026-12-17T14:00:00Z', updatedAt: '2026-12-17T14:20:00Z',
  };
  const gMessages = [
    {
      id: 'gm1', groupId: 'gg1', author: 'user', text: '这个群可以干什么？', createdAt: '2026-12-17T14:18:00Z',
      turns: [
        { id: 'gt1', botId: 'gb1', botName: '大肥鱼', modelId: 'gm', status: 'completed', text: '这个群就是多 bot 群聊，现在成员是我和大肥鱼和 c。', durationMs: 7000, updatedAt: '2026-12-17T14:18:00Z' },
        { id: 'gt2', botId: 'gb2', botName: 'c', modelId: 'gm', status: 'completed', mentionedBy: '大肥鱼', mentionedById: 'gb1', text: '这个群可以当作共享上下文的讨论空间。', durationMs: 16000, updatedAt: '2026-12-17T14:18:10Z' },
        { id: 'gt2r', botId: 'gb1', botName: '大肥鱼', modelId: 'gm', status: 'completed', readFrom: 'c', readFromTurnId: 'gt2', text: '好的，c 的补充我已读到，后续按这个共识推进。', durationMs: 6000, updatedAt: '2026-12-17T14:18:20Z' },
      ],
    },
    {
      id: 'gm1b', groupId: 'gg1', author: 'user', text: '被中断的问题', createdAt: '2026-12-17T14:19:00Z',
      turns: [
        { id: 'gt-fail', botId: 'gb2', botName: 'c', modelId: 'gm', status: 'cancelled', text: '', error: '已取消' },
      ],
    },
    {
      id: 'gm1c', groupId: 'gg1', author: 'user', text: '正在回复的问题', createdAt: '2026-12-17T14:19:30Z',
      turns: [
        { id: 'gt-run', botId: 'gb1', botName: '大肥鱼', modelId: 'gm', status: 'running', text: '' },
      ],
    },
  ];
  const groupRequests = [];
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'project.list') return reply([gProject]);
    if (name === 'chat.list') return reply({ items: gBots, nextCursor: null });
    if (name === 'chat.get') return reply(gBots.find((b) => b.id === params.chatId) || gBots[0]);
    if (name === 'chat.messages') return reply({ items: [], nextCursor: null });
    if (name === 'model.list') return reply([gModel]);
    if (name === 'model.settings.get') return reply({ modelId: 'gm' });
    if (name === 'bot.team.list') return reply([]);
    if (name === 'bot.group.list') return reply([gGroup]);
    if (name === 'bot.group.get') return reply({ group: gGroup, messages: gMessages });
    if (name === 'bot.group.update') {
      groupRequests.push({ method: 'bot.group.update', ...params });
      if (params.replyMode) gGroup.replyMode = params.replyMode;
      if (params.discussion) gGroup.discussion = params.discussion;
      if (params.name) gGroup.name = params.name;
      return reply(gGroup);
    }
    if (name === 'bot.group.send') {
      groupRequests.push({ method: 'bot.group.send', ...params });
      const discussing = Boolean(gGroup.discussion?.enabled);
      const sendTurns = discussing
        ? [
          { id: 'gt3d1', botId: 'gb2', botName: 'c', status: 'running', text: '', discussionRound: 1, discussionPosition: 1, discussionTotal: 2 },
          { id: 'gt3d2', botId: 'gb1', botName: '大肥鱼', status: 'queued', text: '', discussionRound: 1, discussionPosition: 2, discussionTotal: 2 },
        ]
        : [{ id: 'gt3', botId: 'gb2', botName: 'c', status: 'completed', text: `c 收到：${params.text}`, durationMs: 3000 }];
      const msgId = discussing ? `gm-disc-${gMessages.length + 1}` : 'gm2';
      const msg = {
        id: msgId, groupId: 'gg1', author: 'user', text: params.text, createdAt: '2026-12-17T14:25:00Z',
        discussion: discussing, discussionMode: 'sequential',
        quote: params.replyTo ? { messageId: params.replyTo.messageId, turnId: params.replyTo.turnId, speaker: '大肥鱼', text: '这个群就是多 bot 群聊，现在成员是我和大肥鱼和 c。' } : null,
        turns: sendTurns,
      };
      gMessages.push(msg);
      gGroup.latestPreview = discussing ? 'c: 正在按顺序讨论' : `c: c 收到：${params.text}`;
      return reply(msg);
    }
    if (name === 'bot.group.retry') {
      groupRequests.push({ method: 'bot.group.retry', ...params });
      const target = gMessages.find((m) => m.id === params.messageId);
      const turn = target && target.turns.find((t) => t.id === params.turnId);
      if (turn) {
        turn.status = 'completed';
        turn.text = `${turn.botName} 重试成功`;
        delete turn.error;
      }
      return reply(target);
    }
    if (name === 'bot.group.discussion') {
      groupRequests.push({ method: 'bot.group.discussion', ...params });
      const target = gMessages.find((m) => m.id === params.messageId);
      if (target && target.discussion) {
        if (params.action === 'pause') {
          target.discussionPaused = true;
          if (target.turns[0]) target.turns[0].stance = { kind: 'propose', proposalId: 'P1', proposal: '采用方案 A', summary: '建议方案 A' };
        } else if (params.action === 'resume') {
          target.discussionPaused = false;
        } else if (params.action === 'end') {
          target.discussionPaused = false;
          target.discussionOutcome = 'ended';
          target.conclusion = '讨论已由用户结束。';
          target.turns.forEach((t) => {
            if (t.status === 'running' || t.status === 'queued') {
              t.status = 'cancelled';
              t.error = '讨论已结束';
            }
          });
        }
      }
      return reply(target || null);
    }
    if (name === 'bot.group.react') {
      groupRequests.push({ method: 'bot.group.react', ...params });
      const target = gMessages.find((m) => m.id === params.messageId);
      const turn = target && target.turns.find((t) => t.id === params.turnId);
      if (turn) turn.reaction = params.reaction || undefined;
      return reply(target);
    }
    if (name === 'bot.group.create') {
      groupRequests.push({ method: 'bot.group.create', ...params });
      return reply({ ...gGroup, id: 'gg2', projectId: params.projectId || null, name: params.name, memberIds: params.memberIds });
    }
    return reply(fixtures[name]);
  };
  w.eval(bundle);
  await wait(400);
  assert(q('.group-row'), '侧栏应显示群聊入口');
  assert(q('.group-row').textContent.includes('test'));
  assert(q('.group-row').textContent.includes('共享上下文的讨论空间'));
  // 模拟较长的群聊消息流，验证首次打开就定位到最新消息而不是停在顶部
  Object.defineProperty(w.HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get() { return this.classList?.contains('group-chat-scroll') ? 1200 : 0; },
  });
  Object.defineProperty(w.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() { return this.classList?.contains('group-chat-scroll') ? 400 : 0; },
  });
  q('.group-row').click();
  await wait(300);
  assert(q('.group-chat'));
  assert(q('.group-chat-head').textContent.includes('test'));
  assert(q('.group-chat-head').textContent.includes('大肥鱼'));
  assert(q('.group-chat').textContent.includes('这个群可以干什么？'));
  const userTargets = Array.from(w.document.querySelectorAll('.group-user-target')).map((el) => el.textContent);
  assert.deepEqual(userTargets, ['你 向 大肥鱼 说', '你 向 c 说', '你 向 大肥鱼 说'], `用户发言应标注对话对象，实际 ${userTargets.join(' | ')}`);
  assert(q('.group-chat-scroll').scrollTop > 0, `首次打开群聊应滚到最新消息，实际 scrollTop=${q('.group-chat-scroll').scrollTop}`);
  // 左侧轮次导航条：每条用户消息一个锚点，点击跳转并高亮对应轮次
  const gMarkers = Array.from(w.document.querySelectorAll('.group-chat > .turn-nav .turn-markers button'));
  assert.equal(gMarkers.length, 3, '群聊左侧应有每条用户消息对应的轮次锚点');
  assert(gMarkers[2].classList.contains('current'), '默认高亮最新一条轮次');
  gMarkers[1].click();
  await wait();
  assert(gMarkers[1].classList.contains('current'), '点击轮次锚点后应高亮对应轮次');
  const gTurns = w.document.querySelectorAll('.group-turn');
  assert.equal(gTurns.length, 5);
  assert(gTurns[0].textContent.includes('大肥鱼'));
  assert(gTurns[0].textContent.includes('工作了 7s'));
  assert(gTurns[1].textContent.includes('共享上下文的讨论空间'));
  assert(gTurns[2].textContent.includes('已读 c 的回复') === false); // 分隔线独立渲染，不在回复正文里
  assert(gTurns[3].textContent.includes('已取消'));
  assert(gTurns[4].textContent.includes('正在思考'));
  // 接话事件分隔线：提问与已读回复
  const handoffLines = Array.from(w.document.querySelectorAll('.group-handoff-line')).map((el) => el.textContent);
  assert(handoffLines.includes('大肥鱼 向 c 提问'), `应显示提问分隔线，实际 ${handoffLines.join(' | ')}`);
  assert(handoffLines.includes('大肥鱼 已读 c 的回复'), `应显示已读回复分隔线，实际 ${handoffLines.join(' | ')}`);
  // 每条 Bot 回复头部标注向谁说、是否继续向其他成员提问
  const turnTargets = Array.from(w.document.querySelectorAll('.group-turn-target')).map((el) => el.textContent);
  assert.deepEqual(
    turnTargets,
    ['向 你 说 · 向 c 提问', '向 大肥鱼 说', '向 c 说', '向 你 说', '向 你 说'],
    `Bot 回复应标注对话对象，实际 ${turnTargets.join(' | ')}`,
  );
  assert(q('.group-turn-target.is-ask')?.textContent === '向 你 说 · 向 c 提问', '向成员提问的回复应高亮提问目标');
  // 群聊轮次表情反馈：点击表情发送 bot.group.react 并展示反馈胶囊
  const groupReactBtn = gTurns[0].querySelector('.reaction-bar .reaction-btn[aria-label="满意"]');
  assert(groupReactBtn, '群聊回复应有表情反馈条');
  groupReactBtn.click();
  await wait(250);
  const groupReact = groupRequests.find((r) => r.method === 'bot.group.react');
  assert.deepEqual(
    groupReact && [groupReact.groupId, groupReact.messageId, groupReact.turnId, groupReact.reaction],
    ['gg1', 'gm1', 'gt1', '👍'],
  );
  assert(q('.group-turn .reaction-pill')?.textContent.includes('满意'));
  assert(w.document.querySelector('.group-turn').classList.contains('st-completed'));
  // 轮次底部操作栏：复制 / 引用 / 回到顶部 / 时间；点击耗时旁的箭头可折叠正文
  const firstTurnActions = gTurns[0].querySelectorAll('.group-turn-action');
  assert(firstTurnActions.length >= 3, '每条回复底部应有复制、引用、回到顶部操作');
  assert(gTurns[0].querySelector('.group-turn-time')?.textContent.length === 5);
  assert(gTurns[0].querySelector('.group-turn-body'), '默认展开回复正文');
  gTurns[0].querySelector('.group-turn-status-btn').click();
  await wait();
  assert.equal(gTurns[0].querySelector('.group-turn-body'), null, '点击耗时箭头应折叠回复正文');
  gTurns[0].querySelector('.group-turn-status-btn').click();
  await wait();
  assert(gTurns[0].querySelector('.group-turn-body'), '再次点击应重新展开');
  // 添加图片按钮与回到底部悬浮按钮
  assert(q('.group-attach-btn'), '输入区应有添加图片按钮');
  const gScroller = q('.group-chat-scroll');
  Object.defineProperty(gScroller, 'scrollHeight', { value: 1200, configurable: true });
  Object.defineProperty(gScroller, 'clientHeight', { value: 400, configurable: true });
  gScroller.scrollTop = 100;
  gScroller.dispatchEvent(new w.Event('scroll'));
  await wait();
  assert(q('.group-jump-latest'), '向上翻阅较远时应显示回到最新消息按钮');
  q('.group-jump-latest').click();
  await wait();
  assert.equal(q('.group-jump-latest'), null, '点击后应回到最新位置并隐藏按钮');
  // 回复对象菜单：列出成员、所有 bots 与仅在被提及时，选择后调用更新接口
  q('.group-reply-btn').click();
  await wait();
  assert(q('.group-reply-menu'));
  const replyMenuText = q('.group-reply-menu').textContent;
  ['大肥鱼', 'c', '所有 bots', '仅在被提及时'].forEach((label) => assert(replyMenuText.includes(label)));
  await press('.group-reply-option', '仅在被提及时');
  const modeReq = groupRequests.find((r) => r.method === 'bot.group.update');
  assert.deepEqual(modeReq && [modeReq.groupId, modeReq.replyMode], ['gg1', { kind: 'mentions' }]);
  assert(q('.group-reply-btn').textContent.includes('仅在被提及时'));
  // 输入 @ 弹出成员补全，点击插入成员后发送
  const gArea = q('textarea.group-composer-input');
  const gSetText = async (el, value) => {
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(el, value);
    el.setSelectionRange(value.length, value.length);
    el.dispatchEvent(new w.Event('input', { bubbles: true }));
    await wait();
  };
  await gSetText(gArea, '@c');
  assert(q('.group-mention-popup'), '输入 @ 应弹出成员补全');
  const cMention = Array.from(w.document.querySelectorAll('.group-mention-item')).find((el) => el.querySelector('.group-mention-name')?.textContent === 'c');
  assert(cMention);
  cMention.click();
  await wait();
  assert.equal(gArea.value, '@c ');
  // 引用某个 Bot 回复：点击「引用」显示引用条，发送时带上 replyTo，气泡上方展示引用摘要
  const replyQuoteBtn = gTurns[0].querySelector('.group-quote-btn');
  assert(replyQuoteBtn, 'Bot 回复旁应有引用按钮');
  replyQuoteBtn.click();
  await wait();
  assert(q('.group-quote-strip'), '选择引用后输入区上方应显示引用条');
  assert(q('.group-quote-strip').textContent.includes('大肥鱼'));
  await gSetText(gArea, '@c 帮我看下方案');
  // 群成员正在回复时仍可发送下一条消息，发送按钮不应被禁用
  assert.equal(q('.group-send-btn').disabled, false, '群成员回复期间仍可连发消息');
  q('.group-send-btn').click();
  await wait(200);
  const sendReq = groupRequests.find((r) => r.method === 'bot.group.send');
  assert.deepEqual([sendReq?.groupId, sendReq?.text, sendReq?.requireApproval], ['gg1', '@c 帮我看下方案', true]);
  assert.deepEqual(sendReq?.replyTo, { messageId: 'gm1', turnId: 'gt1' });
  assert.equal(q('.group-quote-strip'), null, '发送后应清空引用条');
  assert.equal(gArea.value, '');
  assert(w.document.querySelector('.group-chat').textContent.includes('c 收到：@c 帮我看下方案'));
  assert(w.document.querySelector('.group-msg-quote')?.textContent.includes('引用 大肥鱼'));
  // 粘贴图片：输入区显示缩略图，发送请求带上图片数据
  const imgPaste = new w.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(imgPaste, 'clipboardData', {
    value: {
      items: [{
        kind: 'file',
        type: 'image/png',
        getAsFile: () => ({
          type: 'image/png',
          name: 'shot.png',
          arrayBuffer: async () => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer,
        }),
      }],
    },
  });
  gArea.dispatchEvent(imgPaste);
  await wait(200);
  assert(q('.group-composer-images .group-composer-image img'), '粘贴图片后应显示待发送缩略图');
  await gSetText(gArea, '看这张图');
  q('.group-send-btn').click();
  await wait(200);
  const imgSend = groupRequests.filter((r) => r.method === 'bot.group.send').pop();
  assert.equal(imgSend?.text, '看这张图');
  assert.equal(imgSend?.images?.length, 1);
  assert.equal(imgSend?.images?.[0]?.mediaType, 'image/png');
  assert(imgSend?.images?.[0]?.dataBase64?.length > 0);
  assert.equal(imgSend?.replyTo, undefined, '未选择引用时不应带 replyTo');
  assert.equal(q('.group-composer-images'), null, '发送后应清空待发图片');
  // 失败或已取消的回复轮次可点击「重试」重新触发
  const failedTurn = q('.group-turn.st-cancelled');
  assert(failedTurn, '应显示已取消的回复轮次');
  const retryBtn = Array.from(failedTurn.querySelectorAll('button')).find((b) => b.textContent.trim() === '重试');
  assert(retryBtn, '已取消轮次应有重试按钮');
  retryBtn.click();
  await wait(250);
  const retryReq = groupRequests.find((r) => r.method === 'bot.group.retry');
  assert.deepEqual(
    retryReq && [retryReq.groupId, retryReq.messageId, retryReq.turnId, retryReq.requireApproval],
    ['gg1', 'gm1b', 'gt-fail', true],
  );
  assert(w.document.querySelector('.group-chat').textContent.includes('c 重试成功'));
  // 管理成员打开编辑弹窗：配置顺序讨论与自定义发言顺序
  await press('.group-head-actions button', '管理成员');
  assert(q('.group-dialog'));
  assert.equal(q('.group-dialog input[type="text"]').value, 'test');
  assert.equal(w.document.querySelectorAll('.group-member-option input:checked').length, 2);
  const modeSelect = q('select.group-discussion-mode');
  assert(modeSelect, '编辑群聊弹窗应有讨论方式选择');
  assert.deepEqual(Array.from(modeSelect.options).map((opt) => opt.textContent.trim()), ['默认发言', '轮流发言', '独立评议']);
  assert.equal(modeSelect.value, 'default', '默认应为默认发言');
  assert.equal(q('.group-discussion-order'), null, '默认发言时不应展示发言顺序列表');
  modeSelect.value = 'independent';
  modeSelect.dispatchEvent(new w.Event('change', { bubbles: true }));
  await wait();
  assert(q('.group-discussion-order'), '选择独立评议后也应展示发言顺序列表');
  assert(q('.group-dialog-hint')?.textContent.includes('第 1 轮所有成员各自独立作答'));
  modeSelect.value = 'sequential';
  modeSelect.dispatchEvent(new w.Event('change', { bubbles: true }));
  await wait();
  assert(q('.group-discussion-order'), '选择轮流发言后应展示发言顺序列表');
  const orderNames = () => Array.from(w.document.querySelectorAll('.group-discussion-order li strong')).map((el) => el.textContent.trim());
  assert.deepEqual(orderNames(), ['大肥鱼', 'c'], '默认发言顺序应按成员选择顺序');
  assert(q('.group-discussion-order li .group-avatar-grid, .group-discussion-order li .group-avatar-stack'), '发言顺序列表应展示成员头像而不是文字首字');
  q('.group-discussion-order button[aria-label="下移 大肥鱼"]').click();
  await wait();
  assert.deepEqual(orderNames(), ['c', '大肥鱼'], '点击下移后应交换发言顺序');
  const roundsSelect = q('.group-discussion-rounds select');
  roundsSelect.value = '2';
  roundsSelect.dispatchEvent(new w.Event('change', { bubbles: true }));
  await wait();
  await press('.group-dialog-foot-right button', '保存');
  await wait(250);
  const discussReq = groupRequests.filter((r) => r.method === 'bot.group.update').pop();
  assert.deepEqual(discussReq?.discussion, { enabled: true, mode: 'sequential', order: ['gb2', 'gb1'], rounds: 2 }, '保存应提交讨论方式、自定义顺序与轮数');
  assert.equal(q('.group-dialog'), null);
  // 头部实时讨论方式选择：原讨论徽标与成员数量已移除，保存后同步为轮流发言
  const headerMode = () => q('select.group-discussion-select');
  assert(headerMode(), '头部应有讨论方式选择');
  assert.deepEqual(Array.from(headerMode().options).map((opt) => opt.textContent.trim()), ['默认发言', '轮流发言', '独立评议'], '头部讨论方式选项应与弹窗一致');
  assert.equal(headerMode().value, 'sequential', '保存轮流发言后头部选择应同步');
  assert(headerMode().classList.contains('is-active'), '开启讨论时头部选择应高亮');
  assert.equal(q('.group-discussion-badge'), null, '头部旧的讨论徽标应移除');
  assert.equal(q('.group-member-count'), null, '头部旧的成员数量应移除');
  assert(q('.group-discussion-chip')?.textContent.includes('c → 大肥鱼'));
  assert.equal(q('.group-reply-anchor'), null, '讨论模式下不再显示回复对象菜单');
  // 头部实时切换讨论方式：立即调用更新接口并保留原有发言顺序与轮数
  const switchDiscussion = async (value) => {
    const select = headerMode();
    select.value = value;
    select.dispatchEvent(new w.Event('change', { bubbles: true }));
    await wait(250);
    return groupRequests.filter((r) => r.method === 'bot.group.update').pop();
  };
  const defaultModeReq = await switchDiscussion('default');
  assert.deepEqual(
    defaultModeReq?.discussion,
    { enabled: false, mode: 'sequential', order: ['gb2', 'gb1'], rounds: 2 },
    '切换默认发言应立即提交并保留已有顺序与轮数',
  );
  assert.equal(headerMode().value, 'default');
  assert.equal(headerMode().classList.contains('is-active'), false, '默认发言不应高亮');
  assert(q('.group-reply-anchor'), '切回默认发言应恢复回复对象菜单');
  assert.equal(q('.group-discussion-chip'), null, '默认发言不应显示讨论顺序标记');
  const independentModeReq = await switchDiscussion('independent');
  assert.equal(independentModeReq?.discussion?.enabled, true);
  assert.equal(independentModeReq?.discussion?.mode, 'independent', '切换独立评议应立即提交对应模式');
  assert.deepEqual(independentModeReq?.discussion?.order, ['gb2', 'gb1']);
  assert.equal(independentModeReq?.discussion?.rounds, 2);
  assert(q('.group-discussion-chip')?.textContent.includes('c → 大肥鱼'), '独立评议应显示讨论顺序');
  const sequentialModeReq = await switchDiscussion('sequential');
  assert.equal(sequentialModeReq?.discussion?.enabled, true);
  assert.equal(sequentialModeReq?.discussion?.mode, 'sequential');
  assert.equal(headerMode().value, 'sequential');
  assert.equal(headerMode().classList.contains('is-active'), true);
  // 头部直接选择讨论轮数：保留讨论方式与发言顺序，立即提交新轮数
  const headerRounds = () => q('select.group-discussion-rounds-select');
  assert(headerRounds(), '开启讨论后头部应显示轮数选择');
  assert.deepEqual(Array.from(headerRounds().options).map((opt) => opt.textContent.trim()), ['1 轮', '2 轮', '3 轮', '4 轮', '5 轮']);
  assert.equal(headerRounds().value, '2', '头部轮数应与当前讨论配置一致');
  headerRounds().value = '4';
  headerRounds().dispatchEvent(new w.Event('change', { bubbles: true }));
  await wait(250);
  const roundsReq = groupRequests.filter((r) => r.method === 'bot.group.update').pop();
  assert.deepEqual(
    roundsReq?.discussion,
    { enabled: true, mode: 'sequential', order: ['gb2', 'gb1'], rounds: 4 },
    '头部切换轮数应保留讨论方式与发言顺序',
  );
  assert.equal(headerRounds().value, '4');
  assert(q('.group-discussion-chip')?.textContent.includes('4 轮'), '输入区讨论摘要应同步显示新轮数');
  const defaultAgainReq = await switchDiscussion('default');
  assert.equal(defaultAgainReq?.discussion?.rounds, 4, '切回默认发言应保留新轮数');
  assert.equal(headerRounds(), null, '默认发言时应隐藏轮数选择');
  await switchDiscussion('sequential');
  assert.equal(headerRounds()?.value, '4', '重新开启讨论后应恢复已选轮数');
  // 输入法组合输入期间按回车确认候选词，不应把群聊消息直接发送出去
  const sendsBeforeIme = groupRequests.filter((r) => r.method === 'bot.group.send').length;
  gArea.dispatchEvent(new w.CompositionEvent('compositionstart', { bubbles: true }));
  await gSetText(gArea, 'agent');
  const imeEnter = new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  Object.defineProperty(imeEnter, 'keyCode', { value: 229 });
  gArea.dispatchEvent(imeEnter);
  gArea.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await wait(120);
  assert.equal(groupRequests.filter((r) => r.method === 'bot.group.send').length, sendsBeforeIme, '输入法组合输入中回车不应发送群聊消息');
  gArea.dispatchEvent(new w.CompositionEvent('compositionend', { bubbles: true }));
  gArea.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await wait(120);
  assert.equal(groupRequests.filter((r) => r.method === 'bot.group.send').length, sendsBeforeIme, '组合输入刚结束时的回车也不应立即发送');
  // 讨论消息：轮次分隔线、发言位次、等待轮到发言提示
  await gSetText(gArea, '开始讨论：选 TypeScript 还是 Go？');
  q('.group-send-btn').click();
  await wait(250);
  const discussSend = groupRequests.filter((r) => r.method === 'bot.group.send').pop();
  assert.equal(discussSend?.text, '开始讨论：选 TypeScript 还是 Go？');
  assert.equal(
    Array.from(w.document.querySelectorAll('.group-user-target')).pop()?.textContent,
    '你 向 全体成员 发起讨论',
    '讨论消息应标注向全体成员发起讨论',
  );
  assert.deepEqual(
    Array.from(w.document.querySelectorAll('.group-turn-target')).slice(-2).map((el) => el.textContent),
    ['向 全体成员 说', '向 全体成员 说'],
    '顺序讨论轮次应标注向全体成员说',
  );
  assert(q('.group-discussion-line')?.textContent.includes('第 1 轮讨论'));
  assert(q('.group-discussion-line')?.textContent.includes('2 位按顺序发言'));
  const orderChips = Array.from(w.document.querySelectorAll('.group-turn-order')).map((el) => el.textContent.trim());
  assert(orderChips.includes('第 1 轮 · 1/2 位'));
  assert(orderChips.includes('第 1 轮 · 2/2 位'));
  const pendingTexts = Array.from(w.document.querySelectorAll('.group-turn-pending')).map((el) => el.textContent);
  assert(pendingTexts.some((text) => text.includes('等待轮到发言')), `后续发言者应显示等待轮到发言，实际 ${pendingTexts.join(' | ')}`);
  // 讨论暂停/继续/结束控制与结构化立场标签、结论展示
  const discussionControlBtn = (label) => Array.from(w.document.querySelectorAll('.group-composer-right button')).find((b) => b.textContent.trim() === label);
  const pauseBtn = discussionControlBtn('暂停讨论');
  assert(pauseBtn, '讨论进行中应有暂停讨论按钮');
  pauseBtn.click();
  await wait(250);
  assert.deepEqual(groupRequests.filter((r) => r.method === 'bot.group.discussion').map((r) => r.action), ['pause']);
  assert(q('.group-discussion-outcome') === null);
  assert(w.document.querySelector('.group-handoff-line[data-discussion-paused="true"]'), '暂停后应显示讨论已暂停提示');
  const proposeTag = w.document.querySelector('.group-stance-tag.st-propose');
  assert(proposeTag?.textContent.includes('提议 P1'), '有结构化立场时应显示立场标签');
  const resumeBtn = discussionControlBtn('继续讨论');
  assert(resumeBtn, '暂停后应显示继续讨论按钮');
  resumeBtn.click();
  await wait(250);
  assert.deepEqual(groupRequests.filter((r) => r.method === 'bot.group.discussion').map((r) => r.action), ['pause', 'resume']);
  const endBtn = discussionControlBtn('结束讨论');
  assert(endBtn, '讨论中应有结束讨论按钮');
  endBtn.click();
  await wait(250);
  assert.deepEqual(groupRequests.filter((r) => r.method === 'bot.group.discussion').map((r) => r.action), ['pause', 'resume', 'end']);
  assert(q('.group-discussion-outcome')?.textContent.includes('讨论已结束'));
  assert(q('.group-discussion-outcome')?.textContent.includes('讨论已由用户结束'));
  assert.equal(discussionControlBtn('结束讨论'), undefined, '结束讨论后不应再显示讨论控制按钮');
  // 共识提前收口：跳过席位展示按消息级 discussionOutcome 取文案，不依赖 turn.error
  gGroup.running = true;
  gMessages.push(
    {
      id: 'gm-skip-consensus', groupId: 'gg1', author: 'user', text: '共识跳过测试', createdAt: '2026-12-17T14:30:00Z',
      discussion: true, discussionOutcome: 'consensus', conclusion: '全员同意提案 P1',
      turns: [
        { id: 'gt-skip-1', botId: 'gb1', botName: '大肥鱼', status: 'skipped', text: '', discussionRound: 1, discussionPosition: 1, discussionTotal: 2 },
        { id: 'gt-skip-2', botId: 'gb2', botName: 'c', status: 'skipped', text: '', discussionRound: 1, discussionPosition: 2, discussionTotal: 2 },
      ],
    },
    {
      id: 'gm-skip-fallback', groupId: 'gg1', author: 'user', text: '收口跳过兜底测试', createdAt: '2026-12-17T14:30:10Z',
      turns: [
        { id: 'gt-skip-3', botId: 'gb1', botName: '大肥鱼', status: 'skipped', text: '' },
      ],
    },
  );
  await wait(1700);
  gGroup.running = false;
  const skipNotes = Array.from(w.document.querySelectorAll('.group-turn-skip-note')).map((el) => el.textContent.trim());
  assert.deepEqual(
    skipNotes,
    [
      '全员已在此前轮次达成一致，本轮不再重复发言',
      '全员已在此前轮次达成一致，本轮不再重复发言',
      '本轮讨论已收口，本席位无需继续发言',
    ],
    `共识跳过席位应按消息结论展示中性文案，实际 ${skipNotes.join(' | ')}`,
  );
  assert.equal(q('.group-turn.st-skipped .group-turn-error'), null, '跳过席位不应按错误样式展示');
  // 侧栏群聊右键菜单：重命名、管理成员与带确认的删除群聊
  const openGroupContextMenu = async () => {
    q('.group-row').dispatchEvent(new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 90, clientY: 180 }));
    await wait();
    assert(q('.context-menu'), '群聊右键应弹出菜单');
  };
  const clickGroupMenu = async (label) => {
    const btn = Array.from(w.document.querySelectorAll('.context-menu button')).find((item) => item.textContent.includes(label));
    assert(btn, `群聊右键菜单应包含「${label}」`);
    btn.click();
    await wait();
  };
  await openGroupContextMenu();
  const groupMenuText = q('.context-menu').textContent;
  ['重命名', '管理成员', '删除群聊'].forEach((label) => assert(groupMenuText.includes(label), `群聊右键菜单应包含「${label}」`));
  await clickGroupMenu('重命名');
  assert(q('.mini-dialog'), '点击重命名应打开重命名弹窗');
  assert.equal(q('.mini-dialog h3').textContent.trim(), '重命名群聊');
  await setText(q('.mini-dialog input'), '改名后的群');
  await press('.mini-dialog button', '保存');
  await wait(250);
  const renameReq = groupRequests.filter((r) => r.method === 'bot.group.update').pop();
  assert.deepEqual([renameReq?.groupId, renameReq?.name], ['gg1', '改名后的群']);
  assert(q('.group-chat-head').textContent.includes('改名后的群'), '重命名后群聊头部应更新名称');
  await openGroupContextMenu();
  await press('.context-menu button', '管理成员');
  await wait();
  assert(q('.group-dialog'), '点击管理成员应打开编辑群聊弹窗');
  assert.equal(q('.group-dialog input[type="text"]').value, '改名后的群');
  q('.group-dialog-head .icon-btn').click();
  await wait();
  assert.equal(q('.group-dialog'), null);
  await openGroupContextMenu();
  await clickGroupMenu('删除群聊');
  assert(q('.mini-dialog')?.textContent.includes('删除群聊'));
  assert(q('.mini-dialog')?.textContent.includes('改名后的群'));
  await press('.mini-dialog button', '取消');
  await wait();
  assert.equal(q('.mini-dialog'), null, '取消删除应关闭确认框');
  // 新建群聊弹窗：填写名称并勾选两个 Bot 后创建
  q('.sidebar-group-section .section-icon-btn').click();
  await wait();
  assert(q('.group-dialog'));
  await setText(q('.group-dialog input[type="text"]'), '讨论组');
  const gChecks = w.document.querySelectorAll('.group-member-option input');
  assert.equal(gChecks.length, 2);
  gChecks[0].click();
  gChecks[1].click();
  await wait();
  await press('.group-dialog button', '创建群聊');
  const createReq = groupRequests.find((r) => r.method === 'bot.group.create');
  assert.deepEqual(createReq && [createReq.projectId, createReq.name, createReq.memberIds], ['gp', '讨论组', ['gb1', 'gb2']]);
  assert.equal(q('.group-dialog'), null);
  console.log('group chat mentions reply mode and create OK');

  // 新建纯聊天群聊：所属项目选「不绑定项目（纯聊天）」，仍列出全部 Bot 并可不绑定项目创建。
  q('.sidebar-group-section .section-icon-btn').click();
  await wait();
  assert(q('.group-dialog'));
  const groupSelect = q('.group-dialog select');
  assert.equal(groupSelect.options[0].value, '');
  assert(groupSelect.options[0].textContent.includes('不绑定项目'));
  groupSelect.value = '';
  groupSelect.dispatchEvent(new w.Event('change', { bubbles: true }));
  await wait();
  assert.equal(w.document.querySelectorAll('.group-member-option input').length, 2);
  await setText(q('.group-dialog input[type="text"]'), '闲聊群');
  const pureChecks = w.document.querySelectorAll('.group-member-option input');
  pureChecks[0].click();
  pureChecks[1].click();
  await wait();
  await press('.group-dialog button', '创建群聊');
  const pureCreate = groupRequests.filter((r) => r.method === 'bot.group.create')[1];
  assert.deepEqual(pureCreate && [pureCreate.projectId, pureCreate.name, pureCreate.memberIds], ['', '闲聊群', ['gb1', 'gb2']]);
  assert.equal(q('.group-dialog'), null);
  console.log('group chat without project OK');

  // 编辑不绑定项目且成员来自不同项目的群聊：不应被默认项目过滤掉成员，已选数量与列表一致。
  w.document.getElementById('root').innerHTML = '';
  const eProject = { id: 'ep', name: 'test', path: '/Users/lcy/code/test' };
  const eModel = { id: 'em', name: '群聊模型' };
  const eBots = [
    { ...chat, id: 'eb1', title: '开发者', projectId: 'ep', botModelId: 'em', updatedAt: '2026-01-01T00:00:00Z', activeTaskId: null },
    { ...chat, id: 'eb2', title: '指挥官', projectId: 'ep', botModelId: 'em', updatedAt: '2026-01-01T00:00:00Z', activeTaskId: null },
    { ...chat, id: 'eb3', title: '工具人 1', projectId: 'other', botModelId: 'em', updatedAt: '2026-01-01T00:00:00Z', activeTaskId: null },
    { ...chat, id: 'eb4', title: '闲聊助手', projectId: null, botModelId: 'em', updatedAt: '2026-01-01T00:00:00Z', activeTaskId: null },
  ];
  const eMembers = eBots.map((bot) => ({ botId: bot.id, name: bot.title, modelId: 'em', modelName: '群聊模型' }));
  const eGroupDeletes = [];
  const eGroup = {
    id: 'eg1', projectId: null, name: '瞎扯淡群', memberIds: ['eb1', 'eb2', 'eb3', 'eb4'], replyMode: { kind: 'all' },
    members: eMembers, latestPreview: '开发者: 大家好', latestAt: '2026-12-17T14:20:00Z',
    running: false, createdAt: '2026-12-17T14:00:00Z', updatedAt: '2026-12-17T14:20:00Z',
  };
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'project.list') return reply([eProject]);
    if (name === 'chat.list') return reply({ items: eBots, nextCursor: null });
    if (name === 'chat.get') return reply(eBots.find((b) => b.id === params.chatId) || eBots[0]);
    if (name === 'chat.messages') return reply({ items: [], nextCursor: null });
    if (name === 'model.list') return reply([eModel]);
    if (name === 'model.settings.get') return reply({ modelId: 'em' });
    if (name === 'bot.team.list') return reply([]);
    if (name === 'bot.group.list') return reply([eGroup]);
    if (name === 'bot.group.get') return reply({ group: eGroup, messages: [] });
    if (name === 'bot.group.delete') {
      eGroupDeletes.push(params.groupId);
      return reply({ deleted: true, groupId: params.groupId });
    }
    return reply(fixtures[name]);
  };
  w.eval(bundle);
  await wait(400);
  q('.group-row').click();
  await wait(300);
  await press('.group-head-actions button', '管理成员');
  assert(q('.group-dialog'));
  assert.equal(q('.group-dialog .group-field select'), null, '编辑群聊不应出现项目下拉');
  assert.equal(q('.group-field-static strong').textContent.trim(), '未绑定项目');
  assert.equal(w.document.querySelectorAll('.group-member-option').length, 4, '四个成员都应显示');
  assert.equal(w.document.querySelectorAll('.group-member-option input:checked').length, 4, '四个成员都应处于勾选状态');
  assert(q('.group-members-field legend').textContent.includes('已选择 4 个'));
  q('.group-dialog-head .icon-btn').click();
  await wait();
  assert.equal(q('.group-dialog'), null);
  // 纯聊天群聊右键删除：先确认再调用删除接口
  q('.group-row').dispatchEvent(new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 90, clientY: 180 }));
  await wait();
  const eDeleteMenuBtn = Array.from(w.document.querySelectorAll('.context-menu button')).find((item) => item.textContent.trim() === '删除群聊');
  assert(eDeleteMenuBtn, '群聊右键菜单应有删除群聊');
  eDeleteMenuBtn.click();
  await wait();
  assert(q('.mini-dialog')?.textContent.includes('瞎扯淡群'));
  const eConfirmDelete = Array.from(w.document.querySelectorAll('.mini-dialog button')).find((item) => item.textContent.trim() === '删除群聊');
  assert(eConfirmDelete, '删除确认弹窗应有删除群聊按钮');
  eConfirmDelete.click();
  await wait(200);
  assert.deepEqual(eGroupDeletes, ['eg1']);
  assert.equal(q('.mini-dialog'), null);
  console.log('edit pure group keeps all members visible OK');

  // 智能体设置：从系统设置授权返回后聚焦自动重检；授权未生效时可重启引擎刷新后再查。
  w.document.getElementById('root').innerHTML = '';
  const permResponses = [
    { supported: true, accessibility: false, screenRecording: false, hint: '' },
    { supported: true, accessibility: true, screenRecording: false, hint: '' },
    { supported: true, accessibility: true, screenRecording: true, hint: '' },
  ];
  let permCalls = 0;
  w.__agentSets = [];
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'agent.set') {
      w.__agentSets.push(params);
      return reply(params);
    }
    if (name === 'agent.get') return reply({ servers: [], blockedApps: [] });
    if (name === 'model.list') return reply([]);
    if (name === 'schedule.list' || name === 'project.list') return reply([]);
    if (name === 'computer.permissions') {
      const idx = Math.min(permCalls, permResponses.length - 1);
      permCalls += 1;
      return reply({ permissions: permResponses[idx], defaultBlockedApps: [] });
    }
    return reply(undefined);
  };
  const harness = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { AgentSettings } from './src/components/AgentSettings';
        window.__restartCalls = 0;
        createRoot(document.getElementById('root')).render(
          React.createElement(AgentSettings, { onRestartEngine: async () => { window.__restartCalls += 1; } }),
        );
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(harness.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(200);
  const agentPane = () => w.document.querySelector('.settings-pane');
  assert(agentPane()?.textContent.includes('未授权'), '初始应显示未授权');
  const optionLabels = Array.from(agentPane().querySelectorAll('.mac-check'));
  assert(
    optionLabels.length >= 4 && optionLabels.every((label) => !label.style.paddingLeft),
    '桌面/浏览器/自定义脚本选项复选框应左对齐，不应单独缩进',
  );
  const permCallsBeforeFocus = permCalls;
  w.dispatchEvent(new w.Event('focus'));
  await wait(150);
  assert(permCalls > permCallsBeforeFocus, '窗口重新聚焦后应自动重新检测权限');
  assert(agentPane()?.textContent.includes('✓ 已授权'), '授权后重新聚焦应刷新为已授权');
  const restartPermBtn = Array.from(w.document.querySelectorAll('.settings-pane button')).find((b) =>
    b.textContent.includes('重启引擎使授权生效'),
  );
  assert(restartPermBtn, '仍有未授权项时应显示重启引擎按钮');
  restartPermBtn.click();
  await wait(150);
  assert.equal(w.__restartCalls, 1, '点击应调用重启引擎回调');
  assert(!agentPane()?.textContent.includes('重启引擎使授权生效'), '重启后授权全部就绪应隐藏重启按钮');
  assert(agentPane()?.textContent.includes('屏幕录制（视觉截屏与标号框）：✓ 已授权'));

  // 电脑操控开关：勾选后立即保存（无需滚到底部点保存），下次任务生效。
  const computerChecks = Array.from(agentPane().querySelectorAll('.mac-check input[type=checkbox]'));
  assert(computerChecks.length >= 4, '电脑操控区应有 4 个开关（总开关、桌面键鼠、浏览器、自定义脚本）');
  computerChecks[1].click();
  await wait(140);
  assert(w.__agentSets.some((p) => p.computerWriteEnabled === true), '勾选桌面键鼠操控应立即保存 computerWriteEnabled');
  computerChecks[2].click();
  await wait(140);
  assert(w.__agentSets.some((p) => p.browserUseEnabled === true), '勾选浏览器操控应立即保存 browserUseEnabled');
  computerChecks[3].click();
  await wait(140);
  assert(w.__agentSets.some((p) => p.browserEvalEnabled === true), '勾选浏览器自定义脚本应立即保存 browserEvalEnabled');
  assert(agentPane()?.textContent.includes('桌面键鼠已开启') && agentPane()?.textContent.includes('浏览器已开启'), '开关状态文案应实时更新为已开启');
  console.log('computer toggles auto save OK');

  // 设置弹窗「完成」：关闭前自动保存智能体页未保存的草稿（如本地存储自动清理），保存成功后才关闭。
  w.document.getElementById('root').innerHTML = '';
  w.__agentSets = [];
  w.__modalClosed = false;
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'agent.set') {
      w.__agentSets.push(params);
      return reply(params);
    }
    if (name === 'agent.get') return reply({ autoClean: false, servers: [], blockedApps: [] });
    if (name === 'model.list') return reply([]);
    if (name === 'computer.permissions') return reply({ permissions: { supported: false, accessibility: false, screenRecording: false }, defaultBlockedApps: [] });
    if (name === 'storage.info') return reply({ bytes: 0, workspaces: 0, logs: 0, cache: 0, expired: 0, removed: 0 });
    return reply(undefined);
  };
  const modalHarness = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { SettingsModal } from './src/components/SettingsModal';
        import { DEFAULT_UI_PREFS } from './src/hooks/useEngine';
        window.__settingsModalRoot = createRoot(document.getElementById('root'));
        window.__settingsModalRoot.render(
          React.createElement(SettingsModal, {
            providerSettingsEnabled: false,
            uiPrefs: DEFAULT_UI_PREFS,
            onUpdateUiPrefs: () => {},
            onEngineConfigChanged: async () => {},
            onClose: () => { window.__modalClosed = true; },
          }),
        );
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(modalHarness.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(200);
  Array.from(w.document.querySelectorAll('.settings-nav-item')).find((b) => b.textContent.includes('智能体与工具')).click();
  await wait(200);
  const autoCleanLabel = Array.from(w.document.querySelectorAll('.settings-pane .mac-check')).find((l) => l.textContent.includes('启动时清理'));
  assert(autoCleanLabel, '智能体设置应包含本地存储自动清理选项');
  autoCleanLabel.querySelector('input').click();
  await wait(100);
  assert(!w.__agentSets.some((p) => p.autoClean === true), '草稿改动在点击完成前不应提前保存');
  // 切到其他标签再回到智能体，草稿不应丢失；停留在其他标签点完成也应自动保存。
  Array.from(w.document.querySelectorAll('.settings-nav-item')).find((b) => b.textContent.includes('常规')).click();
  await wait(150);
  Array.from(w.document.querySelectorAll('.settings-nav-item')).find((b) => b.textContent.includes('智能体与工具')).click();
  await wait(150);
  const autoCleanAfterSwitch = Array.from(w.document.querySelectorAll('.settings-pane .mac-check')).find((l) => l.textContent.includes('启动时清理'));
  assert(autoCleanAfterSwitch?.querySelector('input')?.checked, '切换设置标签后智能体草稿不应丢失');
  Array.from(w.document.querySelectorAll('.settings-nav-item')).find((b) => b.textContent.includes('常规')).click();
  await wait(100);
  const doneBtn = Array.from(w.document.querySelectorAll('button')).find((b) => b.textContent.trim() === '完成');
  assert(doneBtn, '设置弹窗应有完成按钮');
  doneBtn.click();
  await wait(220);
  assert(w.__agentSets.some((p) => p.autoClean === true), '点击完成前应自动保存智能体页未保存的草稿');
  assert.equal(w.__modalClosed, true, '保存完成后应关闭设置弹窗');
  w.__settingsModalRoot.unmount();
  console.log('settings modal done saves agent draft OK');

  // 设置弹窗「完成」：工作流设置草稿切标签后保留，并在停留在其他标签时也会自动保存。
  w.document.getElementById('root').innerHTML = '';
  w.__wfSettingsSaves = [];
  w.__wfModalClosed = false;
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'workflow.settings.get') {
      return reply({ enabled: true, suggestInChat: true, maxWorkingSteps: 6, defaultStepMode: 'session', defaultStepModel: '', autoPool: [], customModels: [] });
    }
    if (name === 'workflow.settings.save') {
      w.__wfSettingsSaves.push(params);
      return reply(params);
    }
    if (name === 'model.list') return reply([]);
    if (name === 'agent.get') return reply({ autoClean: false, servers: [], blockedApps: [] });
    if (name === 'computer.permissions') return reply({ permissions: { supported: false, accessibility: false, screenRecording: false }, defaultBlockedApps: [] });
    return reply(undefined);
  };
  const wfModalHarness = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { SettingsModal } from './src/components/SettingsModal';
        import { DEFAULT_UI_PREFS } from './src/hooks/useEngine';
        window.__wfSettingsModalRoot = createRoot(document.getElementById('root'));
        window.__wfSettingsModalRoot.render(
          React.createElement(SettingsModal, {
            providerSettingsEnabled: false,
            uiPrefs: DEFAULT_UI_PREFS,
            onUpdateUiPrefs: () => {},
            onEngineConfigChanged: async () => {},
            onClose: () => { window.__wfModalClosed = true; },
          }),
        );
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(wfModalHarness.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(250);
  Array.from(w.document.querySelectorAll('.settings-nav-item')).find((b) => b.textContent.includes('工作流')).click();
  await wait(220);
  const wfEnabledCheckbox = q('input[aria-label="启用工作流功能"]');
  assert(wfEnabledCheckbox, '工作流设置页应显示启用开关');
  wfEnabledCheckbox.click();
  await wait(120);
  assert.equal(w.__wfSettingsSaves.length, 0, '工作流设置草稿改动在点击完成前不应提前保存');
  Array.from(w.document.querySelectorAll('.settings-nav-item')).find((b) => b.textContent.includes('常规')).click();
  await wait(120);
  Array.from(w.document.querySelectorAll('button')).find((b) => b.textContent.trim() === '完成').click();
  await wait(250);
  assert.equal(w.__wfSettingsSaves.length, 1, '关闭设置前应保存工作流设置草稿');
  assert.equal(w.__wfSettingsSaves[0].enabled, false, '应保存切换后的启用状态');
  assert.equal(w.__wfModalClosed, true, '保存完成后应关闭设置弹窗');
  w.__wfSettingsModalRoot.unmount();
  console.log('settings modal done saves workflow draft OK');

  // 普通对话与侧边提问：向上翻阅较远时显示「回到最新消息」按钮，点击后回到底部并隐藏。
  w.document.getElementById('root').innerHTML = '';
  w.go.main.App.EngineCall = async () => reply(undefined);
  const scrollHarness = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { MessageList } from './src/components/MessageList';
        import { SideAskDrawer } from './src/components/SideAskDrawer';
        const messages = [
          { id: 'ms1', role: 'user', text: '第一条', images: [], createdAt: '2026-01-01' },
          { id: 'ms2', role: 'assistant', text: '第二条回复', images: [], createdAt: '2026-01-01' },
        ];
        const noop = () => {};
        createRoot(document.getElementById('root')).render(
          React.createElement('div', { style: { display: 'flex', height: '600px' } },
            React.createElement('div', { className: 'thread-host', style: { flex: 1, display: 'flex', minHeight: 0 } },
              React.createElement(MessageList, {
                chatId: 'a', project: null, messages,
                tasksById: {}, resultsByTask: {}, toolStepsByTask: {},
                loadTaskResult: async () => undefined,
                toolStatus: null, activity: null, expandToolSteps: false, isRunning: false,
                loadRemoteImage: async () => null,
                onOpenReviewFile: noop, onOpenProjectFile: noop, onRevealProjectFile: noop,
                onUndoTask: noop, onRetryMessage: noop, onQuoteSelection: noop,
                onSideAskSelection: noop, onCopiedSelection: noop,
              }),
            ),
            React.createElement(SideAskDrawer, {
              canSend: true, isRunning: false, quote: { text: '引用片段' }, messages,
              tasksById: {}, uiPrefs: { sendKey: 'enter', expandToolSteps: false }, focusSeq: 0,
              onClearQuote: noop, onClearThread: noop, onSend: noop, onCancel: noop,
              onQuoteToMain: noop, onClose: noop,
            }),
          ),
        );
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(scrollHarness.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(200);
  const threadScroller = q('.thread-scroll');
  assert(threadScroller, '主对话应渲染消息滚动区');
  Object.defineProperty(threadScroller, 'scrollHeight', { value: 1200, configurable: true });
  Object.defineProperty(threadScroller, 'clientHeight', { value: 400, configurable: true });
  threadScroller.scrollTop = 900;
  threadScroller.dispatchEvent(new w.Event('scroll'));
  await wait();
  assert.equal(q('.scroll-latest-btn.thread-jump'), null, '停在底部时不应显示回到最新消息按钮');
  threadScroller.scrollTop = 120;
  threadScroller.dispatchEvent(new w.Event('scroll'));
  await wait();
  assert(q('.scroll-latest-btn.thread-jump'), '主对话向上翻阅较远时应显示回到最新消息按钮');
  q('.scroll-latest-btn.thread-jump').click();
  await wait();
  assert.equal(q('.scroll-latest-btn.thread-jump'), null, '点击后应隐藏回到最新消息按钮');
  assert.equal(threadScroller.scrollTop, 1200, '点击后应回到消息最底部');
  threadScroller.scrollTop = 120;
  threadScroller.dispatchEvent(new w.Event('scroll'));
  await wait();
  assert(q('.scroll-latest-btn.thread-jump'), '再次上翻应重新显示按钮');
  threadScroller.scrollTop = 1000;
  threadScroller.dispatchEvent(new w.Event('scroll'));
  await wait();
  assert.equal(q('.scroll-latest-btn.thread-jump'), null, '滚回底部后按钮应自动隐藏');
  const sideScroller = q('.side-ask-scroll');
  assert(sideScroller && q('.side-ask-scroll-wrap'), '侧边提问应有滚动定位容器');
  Object.defineProperty(sideScroller, 'scrollHeight', { value: 1200, configurable: true });
  Object.defineProperty(sideScroller, 'clientHeight', { value: 400, configurable: true });
  sideScroller.scrollTop = 100;
  sideScroller.dispatchEvent(new w.Event('scroll'));
  await wait();
  assert(q('.scroll-latest-btn.side-ask-jump'), '侧边提问向上翻阅较远时应显示回到最新消息按钮');
  q('.scroll-latest-btn.side-ask-jump').click();
  await wait();
  assert.equal(q('.scroll-latest-btn.side-ask-jump'), null, '点击后侧边提问按钮应隐藏');
  assert.equal(sideScroller.scrollTop, 1200, '侧边提问点击后应回到最新消息');
  console.log('thread and side-ask jump-latest button OK');


  // 更换文件夹入口移到侧栏会话右键菜单：列出其他项目、切回无项目与选择本地文件夹。
  w.document.getElementById('root').innerHTML = '';
  w.__chatProjectCalls = [];
  w.__pickProjectCalls = [];
  const sidebarMenuHarness = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { Sidebar } from './src/components/Sidebar';
        const noop = () => {};
        const chat = { id: 'a', projectId: 'p', createdAt: '2026-01-01', title: 'test' };
        const projects = [
          { id: 'p', name: 'foo', path: '/foo' },
          { id: 'p2', name: 'bar', path: '/bar' },
        ];
        createRoot(document.getElementById('root')).render(
          React.createElement(Sidebar, {
            mode: 'core', connected: true, version: 'test',
            chats: [chat], projects, activeChatId: 'a',
            searchInputRef: React.createRef(),
            onNewChat: noop, onSelectChat: noop, onPickAddProject: noop,
            onRenameProject: noop, onRemoveProject: noop, onRevealProject: noop,
            onArchiveProjectChats: noop, onRenameChat: noop, onTogglePin: noop,
            onToggleUnread: noop, onToggleArchive: noop, onForkChat: noop,
            onCopyChatPart: noop, onExportChat: noop, onDeleteChat: noop,
            onToggleCollapse: noop, onOpenSettings: noop,
            onChangeChatProject: (chatId, projectId) => { window.__chatProjectCalls.push([chatId, projectId]); },
            onPickProjectForChat: (chatId) => { window.__pickProjectCalls.push(chatId); },
          }),
        );
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(sidebarMenuHarness.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(200);
  const chatRow = q('.session-item');
  assert(chatRow, '项目会话应显示在侧栏中');
  chatRow.dispatchEvent(new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  await wait();
  const folderEntry = Array.from(w.document.querySelectorAll('.context-menu button')).find((b) => b.textContent.includes('更换文件夹'));
  assert(folderEntry, '聊天右键菜单应提供更换文件夹入口');
  folderEntry.click();
  await wait();
  const submenu = q('.context-submenu-inline');
  assert(submenu, '点击更换文件夹应展开子菜单');
  const subButtons = Array.from(submenu.querySelectorAll('button'));
  const subLabels = subButtons.map((b) => b.textContent.trim());
  assert(subLabels.includes('选择本地文件夹…'), `子菜单应包含选择本地文件夹，实际 ${subLabels.join('|')}`);
  assert(subLabels.includes('使用本地工作区（无项目）'), '已绑定项目的会话应提供切回本地工作区');
  assert(subLabels.includes('bar') && !subLabels.includes('foo'), '子菜单应列出其他项目并排除当前项目');
  subButtons.find((b) => b.textContent.trim() === 'bar').click();
  await wait();
  assert.deepEqual(Array.from(w.__chatProjectCalls[0]), ['a', 'p2'], '选择其他项目应调用 chat.setProject 绑定该会话');
  chatRow.dispatchEvent(new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  await wait();
  Array.from(w.document.querySelectorAll('.context-menu button')).find((b) => b.textContent.includes('更换文件夹')).click();
  await wait();
  Array.from(w.document.querySelectorAll('.context-submenu-inline button')).find((b) => b.textContent.includes('选择本地文件夹')).click();
  await wait();
  assert.deepEqual(Array.from(w.__pickProjectCalls), ['a'], '选择本地文件夹应对当前右键会话调用目录选择并绑定');
  console.log('chat context folder switch OK');

  // 审批卡改动前 Diff 预览：展示增删统计与差异行，不修改磁盘。
  w.document.getElementById('root').innerHTML = '';
  const pendingHarness = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { PendingActions } from './src/components/PendingActions';
        const noop = () => {};
        const preview = '--- a/src/app.ts\\n+++ b/src/app.ts\\n@@ -1,2 +1,2 @@\\n-old line\\n+new line\\n keep';
        createRoot(document.getElementById('root')).render(
          React.createElement(PendingActions, {
            pendingApproval: {
              id: 'ap1', tool: 'edit_file', action: '编辑本地文件', target: '/tmp/app.ts',
              detail: '目标路径：src/app.ts（12 字节）', category: 'write_file', preview,
            },
            activeTaskId: 'task_1', onWarn: noop, onResolveApproval: noop,
            pendingInstructions: [], onUpdatePending: noop,
          }),
        );
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(pendingHarness.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(180);
  const approvalDiff = q('.approval-diff');
  assert(approvalDiff && approvalDiff.open, '审批卡应默认展开改动前差异预览');
  assert(approvalDiff.textContent.includes('审批前改动预览') && approvalDiff.textContent.includes('尚未写入磁盘'));
  assert(q('.approval-diff .diff-line.add code')?.textContent === 'new line', '预览应渲染新增行');
  assert(q('.approval-diff .diff-line.del code')?.textContent === 'old line', '预览应渲染删除行');
  assert(q('.approval-diff .diff-stat')?.textContent.includes('+1'), '预览应显示增删行统计');
  console.log('approval preview diff OK');

  // 旧「每日任务」设置已下线：设置页只显示指向左侧栏「定时任务」的入口说明，不再保留第二套调度。
  w.document.getElementById('root').innerHTML = '';
  const scheduleNoteHarness = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { ScheduleSettings } from './src/components/DesktopSettings';
        createRoot(document.getElementById('root')).render(React.createElement(ScheduleSettings));
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(scheduleNoteHarness.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(120);
  const legacyScheduleNote = q('.schedule-legacy-note');
  assert(legacyScheduleNote && legacyScheduleNote.textContent.includes('定时任务已统一到左侧栏「定时任务」页面'), '设置页应提示定时任务已统一入口');
  console.log('legacy schedule settings note OK');

  // 并行协作指挥台：已有工程协作占用部分 Bot 时，仍可用其余 Bot 发起新协作，并自动启用独立 Worktree。
  w.document.getElementById('root').innerHTML = '';
  w.__teamStarts = [];
  w.__dialogClosed = false;
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'bot.team.history') return reply({ teams: [], deletedChats: [] });
    if (name === 'bot.team.start') {
      w.__teamStarts.push(params);
      return reply({ ...params, id: 'team-new', status: 'investigating', steps: [] });
    }
    return reply(undefined);
  };
  const parallelTeam = {
    id: 'team-active', projectId: 'p', goal: '已有协作', mode: 'pipeline', status: 'investigating',
    steps: [
      { id: 'step-0', chatId: 'bot0', name: 'Bot A', role: 'investigator', status: 'running' },
      { id: 'step-1', chatId: 'bot1', name: 'Bot B', role: 'investigator', status: 'running' },
    ],
  };
  const parallelHarness = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { ProjectBotsDialog } from './src/features/project-bots/ProjectBotsDialog';
        const noop = async () => {};
        const project = { id: 'p', name: 'foo', path: '/fixture' };
        const models = [{ id: 'local:custom', name: '自定义模型' }];
        const bots = ['A','B','C','D'].map((name, idx) => ({
          id: 'bot' + idx, projectId: 'p', title: 'Bot ' + name, botModelId: 'local:custom',
          createdAt: '2026-01-01',
        }));
        const teams = [${JSON.stringify(parallelTeam)}];
        createRoot(document.getElementById('root')).render(
          React.createElement(ProjectBotsDialog, {
            project, bots, models, teams, requireApproval: false,
            createBot: noop, setBotModel: noop, renameBot: noop, deleteBot: noop,
            sendBotCommand: async () => true, openBot: noop, openSettings: noop,
            reload: () => {}, close: () => { window.__dialogClosed = true; },
          }),
        );
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(parallelHarness.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(250);
  assert(q('.team-busy-note')?.textContent.includes('已有 1 条协作占用部分 Bot'), '应提示已有协作占用部分 Bot');
  const parallelLead = q('.bot-command select');
  assert.equal(parallelLead.value, 'bot2', '默认应选择未占用的 Bot 作为指挥官');
  const reservedOpt = Array.from(parallelLead.options).find((o) => o.value === 'bot0');
  assert(reservedOpt?.disabled && reservedOpt.textContent.includes('协作中'), '占用中的 Bot 应不可选');
  const freeHelperLabel = Array.from(w.document.querySelectorAll('.bot-check')).find((el) => el.textContent.includes('Bot D'));
  freeHelperLabel.querySelector('input').click();
  await wait();
  const parallelWt = q('.bot-worktree-toggle input');
  assert(parallelWt?.checked && parallelWt?.disabled, '并行工程协作应强制开启独立 Worktree');
  await setText(q('.bot-command textarea'), '并行实现独立功能');
  await press('.bot-command button', '发令并开始协作');
  assert.equal(w.__teamStarts.length, 1, '未占用 Bot 应可发起并行协作');
  assert.deepEqual(
    [w.__teamStarts[0].leadId, w.__teamStarts[0].helperIds, w.__teamStarts[0].useWorktree, w.__teamStarts[0].goal],
    ['bot2', ['bot3'], true, '并行实现独立功能'],
  );
  assert(w.__dialogClosed, '发令成功后应关闭指挥台');
  console.log('parallel collaboration start OK');

  // 并行协作实时横幅：同时展示多条活跃协作与待合并 Worktree，并分别操作对应协作。
  w.document.getElementById('root').innerHTML = '';
  w.__liveCalls = [];
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'bot.team.pause') {
      w.__liveCalls.push(params);
      return reply({});
    }
    return reply(undefined);
  };
  const liveTeams = [
    { id: 'live-1', projectId: 'p', goal: '并行任务一', mode: 'pipeline', status: 'implementing',
      steps: [{ id: 's1', chatId: 'b1', name: '开发一', role: 'implementer', status: 'running' }],
      worktreePath: '/tmp/wt1', worktreeBranch: 'xz-team-1', worktreeStatus: 'active' },
    { id: 'live-2', projectId: 'p', goal: '并行任务二', mode: 'pipeline', status: 'reviewing',
      steps: [{ id: 's2', chatId: 'b2', name: '审查二', role: 'reviewer', status: 'running' }],
      worktreePath: '/tmp/wt2', worktreeBranch: 'xz-team-2', worktreeStatus: 'active' },
    { id: 'done-3', projectId: 'p', goal: '待合并任务三', mode: 'pipeline', status: 'completed',
      steps: [{ id: 's3', chatId: 'b3', name: '开发三', role: 'implementer', status: 'completed' }],
      worktreePath: '/tmp/wt3', worktreeBranch: 'xz-team-3', worktreeStatus: 'active' },
  ];
  const liveHarness = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { TeamLiveBar } from './src/features/project-bots/TeamLiveBar';
        const noop = () => {};
        const models = [{ id: 'local:custom', name: '自定义模型' }];
        const teams = ${JSON.stringify(liveTeams)};
        createRoot(document.getElementById('root')).render(
          React.createElement(TeamLiveBar, {
            teams, models, activeChatId: null,
            openBot: noop, openConsole: noop, reload: noop, onNotice: noop,
          }),
        );
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(liveHarness.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(220);
  assert.equal(w.document.querySelectorAll('.team-live-bar').length, 3, '多条并行协作与待合并 Worktree 应同时展示');
  const barTwo = Array.from(w.document.querySelectorAll('.team-live-bar')).find((el) => el.textContent.includes('并行任务二'));
  assert(barTwo, '应展示第二条并行协作');
  assert(barTwo.querySelector('.team-wt-pill')?.getAttribute('title')?.includes('xz-team-2'), 'Worktree 标签应标出隔离分支');
  const pauseTwo = Array.from(barTwo.querySelectorAll('button')).find((b) => b.textContent.trim() === '暂停');
  pauseTwo.click();
  await wait(150);
  assert.deepEqual(w.__liveCalls.map((call) => call.teamId), ['live-2'], '暂停操作应作用于对应协作');
  const doneBar = Array.from(w.document.querySelectorAll('.team-live-bar')).find((el) => el.textContent.includes('待合并任务三'));
  assert(Array.from(doneBar.querySelectorAll('button')).some((b) => b.textContent.includes('合并到主分支')), '待合并协作应提供合并入口');
  console.log('parallel collaboration live bars OK');
  console.log('sidebar review entry removed OK');

  // 终端默认目录解析：项目上下文优先，历史主目录迁移到项目目录，项目内新标签回到项目根目录。
  const cwdMod = await esbuild.build({
    entryPoints: [path.join(front, 'src/features/terminal/terminal-cwd.ts')],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
  });
  const cwdExports = { exports: {} };
  new Function('module', 'exports', cwdMod.outputFiles[0].text)(cwdExports, cwdExports.exports);
  const { resolveTerminalStartCwd, resolveNewTerminalCwd, isHomeDirectory } = cwdExports.exports;
  assert.equal(resolveTerminalStartCwd('', '/Users/lcy/code/a'), '/Users/lcy/code/a');
  assert.equal(resolveTerminalStartCwd('/Users/lcy', '/Users/lcy/code/a'), '/Users/lcy/code/a');
  assert.equal(resolveTerminalStartCwd('/Users/lcy/archive', '/Users/lcy/code/a'), '/Users/lcy/archive');
  assert.equal(resolveTerminalStartCwd('', ''), '');
  assert.equal(resolveNewTerminalCwd('/Users/lcy/code/a', '/tmp'), '/Users/lcy/code/a');
  assert.equal(resolveNewTerminalCwd('', '/tmp/old'), '/tmp/old');
  assert(isHomeDirectory('/home/lcy') && !isHomeDirectory('/home/lcy/code'));
  console.log('terminal project cwd OK');

  // 工作流自动规划：描述目标 → 选择并行/自动审查与模型 → 生成流程图草稿 → 编辑器确认保存。
  w.document.getElementById('root').innerHTML = '';
  w.__wfPlanReqs = [];
  w.__wfCreateReqs = [];
  const plannedDef = {
    name: '自动规划流程',
    description: '规划生成',
    limits: { sendBack: 2, maxRounds: 50, maxDurationMinutes: 120, maxParallel: 1 },
    steps: [{
      id: 'design', name: '方案设计', mode: 'auto', handIn: 'note', prompt: '输出方案',
      outcomes: [{ name: '完成', to: ['end'], limit: 2 }],
    }],
  };
  const plannedYaml = `name: 自动规划流程
description: 规划生成
limits:
  sendBack: 2
  maxRounds: 50
  maxDurationMinutes: 120
  maxParallel: 1
steps:
  - id: design
    name: 方案设计
    mode: auto
    prompt: 输出方案
    outcomes:
      - name: 完成
        to: end
`;
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'model.list') {
      return reply([
        { id: 'prov1:m1', name: '规划模型', supportsImage: false },
        { id: 'cli:c1:m', name: 'CLI 模型', supportsImage: false, cliEngineId: 'c1' },
      ]);
    }
    if (name === 'workflows.plan') {
      w.__wfPlanReqs.push(params);
      return reply({ name: plannedDef.name, yaml: plannedYaml, definition: plannedDef });
    }
    if (name === 'workflows.validate') return reply({ valid: true, definition: plannedDef });
    if (name === 'workflows.tasks.list') return reply([]);
    return reply(undefined);
  };
  const plannerHarness = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { WorkflowsPage } from './src/features/workflows/WorkflowsPage';
        const noop = async () => {};
        createRoot(document.getElementById('root')).render(
          React.createElement(WorkflowsPage, {
            workflows: [], tasks: [], onDelete: noop,
            onCreate: async (name, yaml) => {
              window.__wfCreateReqs.push({ name, yaml });
              return { id: 'wf1', name, yaml, hash: 'h1', approvedHash: '', enabled: true, source: 'local', createdAt: '', updatedAt: '' };
            },
          }),
        );
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(plannerHarness.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(250);
  assert(q('.wf-planner'), '工作流页应显示自动规划卡片');
  assert(q('.wb-page-inner.wf-library-inner'), '工作流库应使用更宽的版心，避免操作按钮在窄列里被挤压换行');
  assert(q('.wb-page-head > .wf-toolbar'), '工作流页头应把操作按钮收进独立工具条');
  const plannerModels = Array.from(q('.wf-planner-model select').options).map((o) => o.value);
  assert.deepEqual(plannerModels, ['prov1:m1'], `规划模型只列内置模型，实际 ${plannerModels.join(',')}`);
  const parallelChip = Array.from(w.document.querySelectorAll('.wf-opt-chip')).find((b) => b.textContent.includes('允许并行'));
  parallelChip.click();
  await wait();
  assert(parallelChip.classList.contains('active'), '点击后允许并行应处于选中态');
  await setText(q('.wf-planner-input'), '先设计，再并行开发前后端，最后自动审查');
  await press('.wf-planner button', '生成流程图');
  await wait(150);
  assert.equal(w.__wfPlanReqs.length, 1);
  assert.deepEqual(
    [w.__wfPlanReqs[0].description, w.__wfPlanReqs[0].allowParallel, w.__wfPlanReqs[0].humanDecision, w.__wfPlanReqs[0].modelId],
    ['先设计，再并行开发前后端，最后自动审查', true, true, 'prov1:m1'],
  );
  assert.equal(q('#wf-edit-name')?.value, '自动规划流程', '生成后应进入编辑器并带出名称');
  await wait(120);
  assert(q('.wf-canvas .wf-cv-node'), '编辑器应预览规划出的步骤画布');
  assert(q('.wf-cv-edge'), '编辑器画布应绘制步骤连线');
  assert(q('.wf-studio'), '编辑器应使用全屏画布工作台布局');
  assert(q('.wf-studio-inspector .wf-insp-tabs'), '右侧应提供步骤属性与流程设置面板');
  assert.equal(q('.wf-canvas-zoom')?.textContent, '100%', '画布默认保持 100% 可读比例');
  const toolbarButton = (label) =>
    Array.from(w.document.querySelectorAll('.wf-canvas-toolbar button')).find((b) => b.textContent.includes(label));
  const nodesBefore = w.document.querySelectorAll('.wf-cv-node').length;
  toolbarButton('输入节点').click();
  await wait();
  assert.equal(w.document.querySelectorAll('.wf-cv-node').length, nodesBefore + 1, '工具栏应可在选中步骤后插入节点');
  assert(q('.wf-mode-seg button.active')?.textContent.includes('输入'), '新插入的输入节点应切换为输入模式');
  assert(q('#wf-step-placeholder'), '输入节点属性面板应显示输入配置');
  const undoBtn = w.document.querySelector('.wf-canvas-toolbar button[aria-label="撤销"]');
  const redoBtn = w.document.querySelector('.wf-canvas-toolbar button[aria-label="重做"]');
  assert(undoBtn && !undoBtn.disabled, '插入节点后撤销按钮应可用');
  undoBtn.click();
  await wait();
  assert.equal(w.document.querySelectorAll('.wf-cv-node').length, nodesBefore, '撤销应恢复插入前的节点数');
  assert(redoBtn && !redoBtn.disabled, '撤销后重做按钮应可用');
  redoBtn.click();
  await wait();
  assert.equal(w.document.querySelectorAll('.wf-cv-node').length, nodesBefore + 1, '重做应恢复插入的节点');
  w.document.querySelector('.wf-canvas-toolbar button[aria-label="撤销"]').click();
  await wait();
  assert.equal(w.document.querySelectorAll('.wf-cv-node').length, nodesBefore, '再次撤销回到原始定义');
  Array.from(w.document.querySelectorAll('.wf-insp-tabs button')).find((b) => b.textContent.includes('流程设置')).click();
  await wait();
  assert.equal(q('#wf-limit-rounds')?.value, '50', '流程设置面板应显示全局护栏');
  Array.from(w.document.querySelectorAll('.wf-insp-tabs button')).find((b) => b.textContent.includes('步骤属性')).click();
  await wait();
  const splitTabBtn = Array.from(w.document.querySelectorAll('.wf-mode-switch button')).find((b) => b.textContent.trim() === '分屏');
  assert(splitTabBtn, '编辑器应提供分屏视图');
  splitTabBtn.click();
  await wait(120);
  assert(q('.wf-studio-split'), '分屏模式应同时显示源码与实时画布');
  assert(q('#wf-edit-yaml')?.value.includes('id: design'), '分屏源码应带出当前 YAML');
  assert(q('.wf-studio-preview .wf-canvas .wf-cv-node'), '分屏右侧应渲染实时画布');
  const yamlTabBtn = Array.from(w.document.querySelectorAll('.wf-mode-switch button')).find((b) => b.textContent.includes('YAML'));
  assert(yamlTabBtn, '编辑器应提供 YAML 源码切换');
  yamlTabBtn.click();
  await wait(120);
  assert(q('#wf-edit-yaml')?.value.includes('id: design'), '切到 YAML 源码后应带出规划 YAML');
  await press('.wf-editor-footer button', '保存草稿');
  await wait(150);
  assert.equal(w.__wfCreateReqs.length, 1, '确认后应保存规划出的工作流');
  assert.equal(w.__wfCreateReqs[0].name, '自动规划流程');
  assert(w.__wfCreateReqs[0].yaml.includes('id: design'));
  console.log('workflow planner generate and save OK');

  // 新建工作流首次「保存并批准」：编辑器不应重挂载丢失状态，页头与提示应立刻切换为已批准并可立即启动。
  w.document.getElementById('root').innerHTML = '';
  w.__wfCreateNewReqs = [];
  w.__wfApproveNewReqs = [];
  const newDef = {
    format: 2, name: '全新审批流程', description: '',
    limits: { sendBack: 2, maxRounds: 50, maxDurationMinutes: 120, maxParallel: 1 },
    steps: [{ id: 'step_1', name: '步骤一', mode: 'auto', prompt: '执行第一步', outcomes: [{ name: '完成', to: ['end'] }] }],
  };
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'model.list') return reply([{ id: 'prov1:m1', name: '模型一', supportsImage: false }]);
    if (name === 'workflows.validate') return reply({ valid: true, definition: newDef });
    if (name === 'workflows.approve') {
      w.__wfApproveNewReqs.push(params);
      return reply({ id: params.id, name: '全新审批流程', yaml: 'name: 全新审批流程', hash: 'h-new', approvedHash: 'h-new', enabled: true, source: 'local', createdAt: '', updatedAt: '' });
    }
    if (name === 'workflows.tasks.list' || name === 'project.list') return reply([]);
    return reply(undefined);
  };
  const approveHarness = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { WorkflowsPage } from './src/features/workflows/WorkflowsPage';
        const noop = async () => {};
        createRoot(document.getElementById('root')).render(
          React.createElement(WorkflowsPage, {
            workflows: [], tasks: [], onDelete: noop,
            onCreate: async (name, yaml) => {
              window.__wfCreateNewReqs.push({ name, yaml });
              return { id: 'wf-new', name, yaml, hash: 'h-new', approvedHash: '', enabled: true, source: 'local', createdAt: '', updatedAt: '' };
            },
          }),
        );
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(approveHarness.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(250);
  Array.from(w.document.querySelectorAll('.wb-page-head button')).find((b) => b.textContent.includes('新建工作流')).click();
  await wait(250);
  assert(q('.wf-studio'), '应进入全屏编辑器');
  await press('.wf-editor-footer button', '保存并批准');
  await wait(300);
  assert.equal(w.__wfCreateNewReqs.length, 1, '应调用新建工作流');
  assert.equal(w.__wfApproveNewReqs.length, 1, '应继续调用批准');
  assert(q('.wf-studio')?.textContent.includes('已保存并批准'), '首次保存并批准后编辑器应显示成功提示');
  assert(q('.wf-editor-footer button')?.textContent.includes('立即启动') || Array.from(w.document.querySelectorAll('.wf-editor-footer button')).some((b) => b.textContent.includes('立即启动')), '批准后应出现立即启动入口');
  assert(!q('.wf-studio-head')?.textContent.includes('待批准'), '批准后页头不应仍显示待批准');
  console.log('new workflow save and approve keeps editor state OK');

  // 主输入框自动规划模式：切换后输入描述并生成流程图，调用规划回调并携带并行/审查/模型开关。
  w.document.getElementById('root').innerHTML = '';
  w.go.main.App.EngineCall = async () => reply(undefined);
  const composerHarness = await esbuild.build({
    stdin: {
      contents: `
        import React, { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import { Composer } from './src/components/Composer';
        window.__composerPlanCalls = [];
        window.__composerSendCalls = [];
        window.__composerStartCalls = [];
        window.__composerModelPicks = [];
        const wfList = [{
          id: 'wf-1', name: '已批准流程', yaml: 'name: x', hash: 'h', approvedHash: 'h',
          enabled: true, source: 'local', createdAt: '', updatedAt: '',
        }];
        function Host() {
          const [text, setText] = useState('');
          const [ctx, setCtx] = useState({ references: [], goal: '', planOnly: false, quote: '' });
          const onPlanWorkflow = async (description, opts) => {
            window.__composerPlanCalls.push({ description, ...opts });
            return { name: 'x' };
          };
          const onStartWorkflow = async (workflowId, description, opts) => {
            window.__composerStartCalls.push({ workflowId, description, ...opts });
            return {};
          };
          return React.createElement(Composer, {
            mode: 'core', canSend: true, isRunning: false, activeProject: null,
            models: [
              { id: 'prov1:m1', name: '规划模型', provider: 'lcy 本机', local: true, supportsImage: false },
              { id: 'prov2:m2', name: '备用模型', provider: '云端服务', supportsImage: true },
              { id: 'cli:c1:m', name: 'CLI 模型', supportsImage: false, cliEngineId: 'c1' },
            ],
            activeModelId: 'prov1:m1', reasoningOverride: '',
            uiPrefs: { theme: 'dark', fontSize: 14, codeFontSize: 13, readingWidth: 720, sendKey: 'mod-enter', expandToolSteps: false, fullAccess: false, notifications: false },
            draftText: text, draftImages: [], composerContext: ctx, pendingInstructions: [], pendingApproval: null,
            activeTaskId: null, focusSeq: 0, onDraftTextChange: setText, onAddImages: () => {}, onRemoveImage: () => {},
            onComposerContextChange: setCtx, onUpdatePending: () => {}, onResolveApproval: () => {}, onSetFullAccess: () => {},
            onListProjectFiles: async () => [], onSelectModel: (id) => window.__composerModelPicks.push(id), onSelectReasoning: () => {},
            onOpenSettings: () => {}, onOpenInsights: () => {}, onPlanWorkflow,
            workflows: wfList, onStartWorkflow, onOpenWorkflowBlueprint: () => {},
            onSteer: async () => {}, onSend: () => window.__composerSendCalls.push(ctx), onCancel: () => {}, onWarn: () => {},
          });
        }
        createRoot(document.getElementById('root')).render(React.createElement(Host));
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(composerHarness.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(250);
  assert(q('.composer-plan-row'), '输入框应显示模式与工作流选择入口');
  q('.composer-plan-mode').click();
  await wait();
  assert(q('.composer-plan-menu'), '点击模式选择应打开菜单');
  const planOption = Array.from(w.document.querySelectorAll('.composer-plan-menu button')).find((b) =>
    b.textContent.includes('按需求自动规划流程'),
  );
  assert(planOption, '模式菜单应包含按需求自动规划流程');
  planOption.click();
  await wait();
  const planChips = Array.from(w.document.querySelectorAll('.composer-plan-chip'));
  assert.equal(planChips.length, 2, '自动规划模式应由你拍板与允许并行两个选项');
  const planModelOpts = Array.from(q('.composer-plan-model').options).map((o) => o.value);
  assert.deepEqual(planModelOpts, ['prov1:m1', 'prov2:m2'], '规划模型下拉只列内置模型（不含 CLI）');
  const decisionChip = planChips.find((b) => b.textContent.includes('由你拍板'));
  const parallelPlanChip = planChips.find((b) => b.textContent.includes('允许并行'));
  assert.equal(decisionChip.getAttribute('aria-pressed'), 'true', '由你拍板默认开启');
  parallelPlanChip.click();
  await wait();
  await setText(q('.composer-textarea'), '把需求拆成前后端并行实现并自动审查');
  const planSendBtn = q('.send-btn');
  assert(planSendBtn && planSendBtn.textContent.includes('生成流程图'), '自动规划模式下主按钮应变为生成流程图');
  planSendBtn.click();
  await wait(150);
  assert.equal(w.__composerPlanCalls.length, 1);
  assert.deepEqual(
    [w.__composerPlanCalls[0].description, w.__composerPlanCalls[0].allowParallel, w.__composerPlanCalls[0].humanDecision, w.__composerPlanCalls[0].modelId],
    ['把需求拆成前后端并行实现并自动审查', true, true, 'prov1:m1'],
  );
  assert.equal(q('.composer-textarea').value, '', '生成后应清空输入框');
  assert.equal(q('.composer-plan-chip'), null, '生成后应退出自动规划模式');
  console.log('composer workflow plan mode OK');

  // 普通聊天与 Bot 输入区统一：模式选择器并入底栏，模型按钮带状态圆点，模型弹层按本地/云端分组。
  assert(q('.composer-foot .composer-plan-row'), '模式与工作流选择器应并入底栏左侧');
  assert(q('.composer-model-btn .bot-model-dot'), '模型按钮应与 Bot 一致带状态圆点');
  q('.composer-model-btn').click();
  await wait();
  assert(q('.composer-model-popover'), '点击模型按钮应展开分组模型弹层');
  const chatModelTabs = Array.from(w.document.querySelectorAll('.composer-model-popover .bot-model-group-tab'));
  assert(chatModelTabs.some((t) => t.textContent.includes('本地模型')) && chatModelTabs.some((t) => t.textContent.includes('云端模型')), '普通聊天模型弹层应列出本地模型/云端模型分组');
  assert(q('.composer-model-popover .bot-model-row.chosen')?.textContent.includes('规划模型'), '当前模型应在弹层中标记为选中');
  chatModelTabs.find((t) => t.textContent.includes('云端模型')).click();
  await wait();
  const altModelRow = Array.from(w.document.querySelectorAll('.composer-model-popover .bot-model-row')).find((r) => r.textContent.includes('备用模型'));
  assert(altModelRow, '切换分组后应显示该分组模型');
  altModelRow.click();
  await wait();
  assert.deepEqual(Array.from(w.__composerModelPicks), ['prov2:m2'], '点击模型应调用切换模型回调');
  assert.equal(q('.composer-model-popover'), null, '选择后模型弹层应收起');
  console.log('composer unified model popover OK');

  // 四级权限模式：只读 / 工作区访问 / 自动审查 / 完全访问；选择自动审查后发送携带 autoReview 上下文。
  q('.permission-pill').click();
  await wait();
  const permOptions = Array.from(w.document.querySelectorAll('.permission-popover .menu-row')).map((b) =>
    b.querySelector('.menu-row-main span')?.textContent,
  );
  assert.deepEqual(permOptions, ['只读', '工作区访问', '自动审查', '完全访问'], '权限菜单应提供四级模式');
  const autoPermBtn = Array.from(w.document.querySelectorAll('.permission-popover .menu-row')).find((b) =>
    b.textContent.includes('自动审查'),
  );
  autoPermBtn.click();
  await wait();
  assert(q('.permission-pill').textContent.includes('自动审查'), '权限胶囊应显示自动审查');
  await setText(q('.composer-textarea'), '检查一下');
  q('.send-btn').click();
  await wait();
  assert.equal(w.__composerSendCalls.length, 1);
  assert.equal(w.__composerSendCalls[0].permission, 'auto_review', '发送上下文应携带自动审查模式');
  console.log('composer permission modes OK');

  // 输入框工作流选择器：选中已批准工作流后主按钮变为开始执行并携带权限与模型。
  q('.composer-plan-mode').click();
  await wait();
  const wfOption = Array.from(w.document.querySelectorAll('.composer-plan-menu button')).find((b) =>
    b.textContent.includes('已批准流程'),
  );
  assert(wfOption, '工作流菜单应列出已保存的工作流');
  wfOption.click();
  await wait();
  assert(q('.composer-plan-row').textContent.includes('已批准流程'), '选择后模式行应显示工作流名称');
  await setText(q('.composer-textarea'), '按流程执行需求');
  const wfSendBtn = q('.send-btn');
  assert(wfSendBtn?.textContent.includes('开始执行'), '选中工作流后主按钮应变为开始执行');
  wfSendBtn.click();
  await wait(150);
  assert.equal(w.__composerStartCalls.length, 1);
  assert.deepEqual(
    [w.__composerStartCalls[0].workflowId, w.__composerStartCalls[0].description, w.__composerStartCalls[0].permission, w.__composerStartCalls[0].modelId],
    ['wf-1', '按流程执行需求', 'auto_review', 'prov1:m1'],
  );
  assert.equal(q('.composer-textarea').value, '', '启动工作流后应清空输入框');
  console.log('composer workflow picker start OK');

  // 执行蓝图：从工作流库点启动进入蓝图，节点单独指定模型/权限，执行设置与需求一起提交。
  w.document.getElementById('root').innerHTML = '';
  w.__wfStartReqs = [];
  const blueprintDef = {
    format: 2,
    name: '权限与节点',
    description: '验证蓝图节点配置',
    limits: { sendBack: 2, maxRounds: 200, maxDurationMinutes: 480, maxParallel: 2 },
    steps: [
      { id: 'a', name: '步骤A', mode: 'auto', handIn: 'note', prompt: '先做 A', outcomes: [{ name: '完成', to: ['b'], limit: 2 }] },
      { id: 'b', name: '步骤B', mode: 'auto', handIn: 'note', prompt: '再做 B', permission: 'workspace', outcomes: [{ name: '完成', to: ['end'], limit: 2 }] },
    ],
  };
  const blueprintYaml = `format: 2
name: 权限与节点
description: 验证蓝图节点配置
limits:
  sendBack: 2
  maxRounds: 200
  maxDurationMinutes: 480
  maxParallel: 2
steps:
  - id: a
    name: 步骤A
    mode: auto
    prompt: 先做 A
    outcomes:
      - name: 完成
        to: b
  - id: b
    name: 步骤B
    mode: auto
    prompt: 再做 B
    permission: workspace
    outcomes:
      - name: 完成
        to: end
`;
  const approvedWf = {
    id: 'wf-bp', name: '权限与节点', yaml: blueprintYaml, hash: 'h1', approvedHash: 'h1',
    enabled: true, source: 'local', createdAt: '2026-01-01', updatedAt: '2026-01-01',
  };
  let startedTask = null;
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'model.list') {
      return reply([
        { id: 'prov1:m1', name: '模型一', supportsImage: false },
        { id: 'prov1:m2', name: '模型二', supportsImage: false },
      ]);
    }
    if (name === 'project.list') return reply([p]);
    if (name === 'workflows.validate') return reply({ valid: true, definition: blueprintDef });
    if (name === 'workflows.tasks.list') return reply([]);
    if (name === 'workflows.tasks.start') {
      w.__wfStartReqs.push(params);
      startedTask = {
        id: 'wt1', workflowId: params.workflowId, workflowHash: 'h1', projectPath: params.projectPath,
        title: params.title, text: params.text, status: 'running', createdAt: '2026-01-01', updatedAt: '2026-01-01',
      };
      return reply(startedTask);
    }
    if (name === 'workflows.tasks.get') {
      return reply({
        task: startedTask,
        definition: blueprintDef,
        state: { status: 'running', rounds: [], waiting: [], arrows: {}, notes: [], totalRounds: 0, startedAt: '2026-01-01' },
      });
    }
    return reply(undefined);
  };
  const blueprintHarness = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { WorkflowsPage } from './src/features/workflows/WorkflowsPage';
        const noop = async () => {};
        createRoot(document.getElementById('root')).render(
          React.createElement(WorkflowsPage, {
            workflows: [${JSON.stringify(approvedWf)}], tasks: [], onCreate: noop, onDelete: noop,
            models: [{ id: 'prov1:m1', name: '模型一', supportsImage: false }, { id: 'prov1:m2', name: '模型二', supportsImage: false }],
          }),
        );
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(blueprintHarness.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(250);
  await press('.wf-card-actions button', '启动');
  await wait(200);
  assert(q('.wf-blueprint-head')?.textContent.includes('权限与节点'), '应进入执行蓝图');
  assert(q('.wf-canvas'), '蓝图应显示图形画布');
  assert(q('.wb-page-inner.wf-page-wide-inner'), '蓝图应使用加宽版心，给画布留出更大的操作空间');
  assert.equal(w.document.querySelectorAll('.wf-cv-node').length, 2, '蓝图应显示两个步骤节点');
  assert(q('.wf-blueprint-head').textContent.includes('2 步'), '蓝图头部应显示步数统计');
  assert.equal(w.document.querySelectorAll('.wf-cv-edge').length, 2, '画布应绘制两条流转连线');
  assert(q('.wf-cv-edge-label')?.textContent.includes('完成'), '连线应标注结果名称');
  assert(q('.wf-cv-end')?.getAttribute('title')?.includes('结束'), '画布应显示结束节点');
  assert(q('.wf-cv-node.selected')?.textContent.includes('步骤A'), '默认选中第一步');
  const stepBNode = Array.from(w.document.querySelectorAll('.wf-cv-node')).find(
    (el) => el.querySelector('.wf-cv-node-name')?.textContent === '步骤B',
  );
  stepBNode.click();
  await wait();
  assert(q('.wf-bp-inspector')?.textContent.includes('第 2 步 · 步骤B'), '点击画布节点应切换检查器');
  const expandBtn = Array.from(w.document.querySelectorAll('.wf-canvas-tools button')).find(
    (b) => b.getAttribute('aria-label') === '全屏查看',
  );
  assert(expandBtn, '画布工具条应提供全屏查看按钮');
  expandBtn.click();
  await wait();
  assert(q('.wf-canvas.expanded'), '点击全屏后画布应铺满窗口');
  const exitExpandBtn = Array.from(w.document.querySelectorAll('.wf-canvas-tools button')).find(
    (b) => b.getAttribute('aria-label') === '退出全屏',
  );
  assert(exitExpandBtn, '全屏后按钮应切换为退出全屏');
  exitExpandBtn.click();
  await wait();
  assert(!q('.wf-canvas.expanded'), '退出全屏后画布应恢复内嵌显示');
  const zoomBefore = q('.wf-canvas-zoom')?.textContent;
  Array.from(w.document.querySelectorAll('.wf-canvas-tools button')).find((b) => b.getAttribute('aria-label') === '放大').click();
  await wait();
  assert.notEqual(q('.wf-canvas-zoom')?.textContent, zoomBefore, '画布放大按钮应改变缩放比例');
  await press('.wf-canvas-tools button', '适应');
  await wait();
  const pinnedBtn = Array.from(w.document.querySelectorAll('.wf-seg-sm button')).find((b) => b.textContent.trim() === '单独指定');
  pinnedBtn.click();
  await wait();
  const pinModelSelect = q('.wf-bp-inspector select[aria-label="固定模型"]');
  assert(pinModelSelect, '单独指定后应出现模型选择');
  pinModelSelect.value = 'prov1:m2';
  pinModelSelect.dispatchEvent(new w.Event('change', { bubbles: true }));
  await wait();
  const permSelect = q('#wf-bp-step-permission');
  permSelect.value = 'full';
  permSelect.dispatchEvent(new w.Event('change', { bubbles: true }));
  await wait();
  await press('.wf-blueprint-head button', '执行设置');
  assert(q('.wf-exec-settings'), '应展开执行设置');
  await setText(q('#wf-bp-max-rounds'), '88');
  await setText(q('#wf-bp-text'), '实现一个功能并验证');
  await press('.wf-run-panel button', '开始执行');
  await wait(200);
  assert.equal(w.__wfStartReqs.length, 1, '应提交工作流启动');
  const startParams = w.__wfStartReqs[0];
  assert.equal(startParams.workflowId, 'wf-bp');
  assert.equal(startParams.projectPath, '/fixture');
  assert.equal(startParams.text, '实现一个功能并验证');
  assert.equal(startParams.maxRounds, 88);
  const pins = JSON.parse(startParams.pinsJson);
  assert.equal(pins.b.permission, 'full');
  assert.equal(pins.b.modelId, 'prov1:m2');
  const permCfg = JSON.parse(startParams.permissionJson);
  assert.deepEqual(
    [permCfg.mode, permCfg.auto, permCfg.sessionModel],
    ['auto_review', false, 'prov1:m1'],
    '执行设置应写入 permissionJson',
  );
  // 启动后进入任务详情页：应稳定加载并显示页头，而不是被父级重渲染反复重置为加载中。
  await wait(300);
  assert(q('.wf-task-head .wf-task-title'), '启动后应进入任务详情页并显示任务标题');
  assert(!w.document.body.textContent.includes('正在加载任务详情'), '任务详情不应卡在加载中');
  console.log('workflow blueprint node config and launch OK');

  // 设置 › 工作流：开关、并行上限、默认步骤智能体、Auto 候选池与保存。
  w.document.getElementById('root').innerHTML = '';
  w.__wfSettingsSave = [];
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name === 'model.list') {
      return reply([
        { id: 'prov1:m1', name: '模型一', supportsImage: false },
        { id: 'prov1:m2', name: '模型二', supportsImage: false },
        { id: 'cli:c1:m', name: 'CLI 模型', supportsImage: false, cliEngineId: 'c1' },
      ]);
    }
    if (name === 'workflow.settings.get') {
      return reply({
        enabled: true, suggestInChat: true, maxWorkingSteps: 6, defaultStepMode: 'session',
        defaultStepModel: '', autoPool: [], customModels: [],
      });
    }
    if (name === 'workflow.settings.save') {
      w.__wfSettingsSave.push(params);
      return reply({ ...params });
    }
    return reply(undefined);
  };
  const wfSettingsHarness = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { WorkflowSettingsPanel } from './src/components/WorkflowSettingsPanel';
        createRoot(document.getElementById('root')).render(React.createElement(WorkflowSettingsPanel));
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(wfSettingsHarness.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(250);
  assert(q('.wf-settings-panel'), '应显示工作流设置面板');
  await setText(q('input[aria-label="同时进行的步骤上限"]'), '4');
  const defaultModeSelect = q('select[aria-label="步骤默认智能体"]');
  defaultModeSelect.value = 'pinned';
  defaultModeSelect.dispatchEvent(new w.Event('change', { bubbles: true }));
  await wait();
  const defaultModelSelect = q('select[aria-label="固定步骤模型"]');
  assert(defaultModelSelect, '选择固定模型后应显示模型下拉');
  defaultModelSelect.value = 'prov1:m2';
  defaultModelSelect.dispatchEvent(new w.Event('change', { bubbles: true }));
  const poolChecks = Array.from(w.document.querySelectorAll('.wf-settings-model-item'));
  assert.equal(poolChecks.length, 2, 'Auto 候选池只列内置模型');
  poolChecks[1].querySelector('input').click();
  await wait();
  await press('.wf-settings-panel button', '保存工作流设置');
  await wait(120);
  assert.equal(w.__wfSettingsSave.length, 1);
  assert.deepEqual(
    [w.__wfSettingsSave[0].maxWorkingSteps, w.__wfSettingsSave[0].defaultStepMode, w.__wfSettingsSave[0].defaultStepModel, w.__wfSettingsSave[0].autoPool],
    [4, 'pinned', 'prov1:m2', ['prov1:m2']],
  );
  console.log('workflow settings panel OK');

  // 定时任务页面：列表卡片、运行记录、立即运行与整页详情编辑器（任务/计划/权限/限制/运行记录）。
  w.document.getElementById('root').innerHTML = '';
  w.__routineCalls = [];
  const initialRoutines = [{
    id: 'rt1', name: '每日巡检', schedule: '0 9 * * 1-5', prompt: '检查昨日变更并给出摘要', enabled: true,
    target: {
      kind: 'bot', botId: 'b1', keepRuns: 10, lastTriggeredAt: '2026-12-21T01:00:00Z', lastStatus: 'triggered',
      runs: [{ id: 'run1', trigger: 'schedule', status: 'triggered', startedAt: '2026-12-21T01:00:00Z', endedAt: '2026-12-21T01:00:42Z', summary: '已派发到 Bot 默认对话' }],
    },
    createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-21T01:00:00Z',
  }];
  const routineAgents = [{
    id: 'native', kind: 'native', name: '行舟内置', available: true,
    capabilities: { persistent: false, resume: false, planOnly: false, approvals: false, images: false, toolEvents: false, usage: false, steering: false },
    models: [
      { id: 'prov1:flash', name: 'Flash 4', supportsImage: false },
      { id: 'prov1:pro', name: 'Pro 4', supportsImage: false, reasoningLevels: ['low', 'medium', 'high'], reasoningEffort: 'medium' },
    ],
  }];
  const routineProjects = [{ id: 'p1', name: '行舟项目', path: '/tmp/xingzhou-project' }];
  let routineSeq = 1;
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    w.__routineCalls.push({ name, params });
    if (name === 'routines.next') {
      const sched = String(params.schedule || '').trim();
      if (!sched || sched.includes('bad')) {
        return reply({ valid: false, nextRuns: [], error: '调度表达式不合法：标准 cron 需要 5 段' });
      }
      const onceMatch = /^once\s+(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})$/i.exec(sched);
      if (onceMatch) {
        const at = new Date(Number(onceMatch[1]), Number(onceMatch[2]) - 1, Number(onceMatch[3]), Number(onceMatch[4]), Number(onceMatch[5]));
        return reply({ valid: true, nextRuns: at.getTime() > Date.now() ? [at.toISOString()] : [] });
      }
      return reply({ valid: true, nextRuns: ['2026-12-22T01:00:00Z', '2026-12-23T01:00:00Z', '2026-12-24T01:00:00Z'] });
    }
    if (name === 'routines.upsert') {
      const saved = {
        id: params.id || `rt_new_${++routineSeq}`,
        name: params.name, schedule: params.schedule, prompt: params.prompt, enabled: params.enabled,
        target: params.target || {}, createdAt: params.createdAt || '2026-12-21T00:00:00Z', updatedAt: '2026-12-21T02:00:00Z',
      };
      return reply(saved);
    }
    if (name === 'routines.run') {
      const base = initialRoutines.find((r) => r.id === params.id) || { id: params.id, target: {} };
      return reply({
        ...base,
        target: {
          ...base.target,
          lastStatus: 'triggered', lastTriggeredAt: '2026-12-21T03:00:00Z',
          runs: [{ id: 'run_manual', trigger: 'manual', status: 'triggered', startedAt: '2026-12-21T03:00:00Z', summary: '已派发到 Bot 默认对话' }, ...(base.target.runs || [])],
        },
      });
    }
    if (name === 'routines.delete') return reply({ deleted: true });
    return reply(undefined);
  };
  const routinesHarness = await esbuild.build({
    stdin: {
      contents: `
        import React, { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import { engineCall } from './src/bridge';
        import { RoutinesPage } from './src/features/bots/RoutinesPage';
        const bots = [{ id: 'b1', handle: 'dev', name: '研发工程师', avatar: { kind: 'preset', presetId: 'captain' } }];
        const agents = ${JSON.stringify(routineAgents)};
        const projects = ${JSON.stringify(routineProjects)};
        function Host() {
          const [routines, setRoutines] = useState(${JSON.stringify(initialRoutines)});
          const upsert = async (r) => {
            const saved = await engineCall('routines.upsert', r);
            setRoutines((prev) => {
              const idx = prev.findIndex((x) => x.id === saved.id);
              if (idx >= 0) { const next = [...prev]; next[idx] = saved; return next; }
              return [saved, ...prev];
            });
            return saved;
          };
          const run = async (id) => {
            const saved = await engineCall('routines.run', { id });
            setRoutines((prev) => prev.map((x) => (x.id === saved.id ? saved : x)));
            return saved;
          };
          return React.createElement(RoutinesPage, {
            routines, bots, agents, projects, onUpsert: upsert, onRun: run,
            onDelete: async (id) => { await engineCall('routines.delete', { id }); setRoutines((prev) => prev.filter((x) => x.id !== id)); },
          });
        }
        createRoot(document.getElementById('root')).render(React.createElement(Host));
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(routinesHarness.outputFiles.find((f) => f.path.endsWith('.js')).text);
  await wait(320);

  const setSelect = async (element, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, value);
    element.dispatchEvent(new w.Event('change', { bubbles: true }));
    await wait();
  };
  const setInput = async (element, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, value);
    element.dispatchEvent(new w.Event('input', { bubbles: true }));
    element.dispatchEvent(new w.Event('change', { bubbles: true }));
    await wait();
  };
  const switchByLabel = async (label) => {
    const el = q(`button[role="switch"][aria-label="${label}"]`);
    assert(el, `应存在开关：${label}`);
    el.click();
    await wait();
  };
  const presetTab = (label) => Array.from(w.document.querySelectorAll('.rt-preset-btn')).find((b) => b.textContent.trim() === label);

  assert(q('.rt-card'), '应显示定时任务卡片');
  assert(q('.rt-card').textContent.includes('每日巡检'), '卡片应显示任务名称');
  assert(q('.rt-card').textContent.includes('工作日 09:00'), '卡片应显示人类可读的调度频率');
  assert(q('.rt-card').textContent.includes('下次运行'), '卡片应显示下次运行时间');
  assert(q('.rt-card .rt-meta-pill')?.textContent.includes('工作日 09:00'));
  // 运行记录展开与立即运行
  const historyBtn = Array.from(w.document.querySelectorAll('.rt-card button')).find((b) => b.textContent.includes('运行记录'));
  historyBtn.click();
  await wait();
  assert(q('.rt-history-row')?.textContent.includes('已派发'), '展开后应显示运行记录');
  assert(q('.rt-history-row')?.textContent.includes('定时'), '运行记录应标明定时触发');
  assert(q('.rt-history-row')?.textContent.includes('42 秒'), '运行记录应显示耗时');
  await press('.rt-card-actions button', '立即运行');
  await wait(120);
  assert(w.__routineCalls.some((c) => c.name === 'routines.run' && c.params.id === 'rt1'), '立即运行应调用 routines.run');
  assert(q('.rt-history')?.textContent.includes('手动'), '运行后记录应出现手动触发');

  // 新建定时任务：整页详情编辑器。
  await press('.wb-page-head button', '＋ 新建定时任务');
  assert(q('.rt-editor'), '应展开定时任务详情编辑器');
  assert(q('.rt-detail-head')?.textContent.includes('尚未保存'), '新建时应显示尚未保存');
  assert(q('.rt-side-empty')?.textContent.includes('还没有运行'), '右侧应显示运行记录空状态');
  assert(q('.rt-side-empty')?.textContent.includes('第一次运行'), '空状态应提示首次运行时间');
  assert(q('input[aria-label="只读"]')?.checked, '新任务默认权限为只读');

  // 任务：Bot、项目、智能体与模型、提示词。
  await setSelect(q('#rt-bot'), 'b1');
  assert(Array.from(q('#rt-project').options).some((o) => o.textContent === '无项目'), '项目下拉应提供「无项目」选项');
  await setSelect(q('#rt-project'), '__none__');
  assert(q('.rt-project-none-hint')?.textContent.includes('不绑定任何项目'), '选择无项目应显示说明');
  await setSelect(q('#rt-project'), '/tmp/xingzhou-project');
  const modelSelect = q('#rt-model');
  const proHighOption = Array.from(modelSelect.options).find((o) => o.textContent.includes('Pro 4') && o.textContent.includes('high'));
  assert(proHighOption, '智能体和模型下拉应列出模型与推理强度选项');
  await setSelect(modelSelect, proHighOption.value);
  await setText(q('#rt-prompt'), '检查依赖更新并汇报\n第二行不应成为名称');

  // 计划：每周一至周五 08:30。
  const timeInput = q('input[aria-label="每周触发时间"]');
  await setInput(timeInput, '08:30');
  await wait(320);
  assert(q('.rt-schedule-preview')?.textContent.includes('30 8 * * 1-5'), '调度预览应显示工作日 08:30 的 cron');
  assert.equal(w.document.querySelectorAll('.rt-next-run').length, 3, '「接下来三次」应列出三次触发时间');

  // 权限：编辑项目、关闭网络、额外可读文件夹、禁止子会话。
  q('input[aria-label="编辑项目"]').click();
  await wait();
  assert(q('input[aria-label="编辑项目"]').checked, '应可切换权限为编辑项目');
  await switchByLabel('使用网络');
  assert.equal(q('button[aria-label="使用网络"]').getAttribute('aria-checked'), 'false', '使用网络开关应关闭');
  await press('.rt-editor button', '＋ 添加文件夹');
  await setText(q('input[aria-label="额外可读文件夹路径"]'), '/tmp/extra-read');
  await press('.rt-editor button', '添加');
  assert(q('.rt-dir-chip')?.textContent.includes('/tmp/extra-read'), '应显示额外可读文件夹');
  await switchByLabel('允许派生子会话');
  assert.equal(q('button[aria-label="允许派生子会话"]').getAttribute('aria-checked'), 'false', '子会话开关应关闭');

  // 限制：时间限制与保留记录条数。
  await setSelect(q('select[aria-label="时间限制"]'), '60');
  await setSelect(q('select[aria-label="保留的运行记录"]'), '100');
  await switchByLabel('启用此定时任务');

  await press('.rt-editor-actions button', '创建定时任务');
  await wait(150);
  const upsertCall = w.__routineCalls.find((c) => c.name === 'routines.upsert');
  assert(upsertCall, '保存应调用 routines.upsert');
  assert.equal(upsertCall.params.name, '检查依赖更新并汇报', '名称为空时应取指令首行');
  assert.equal(upsertCall.params.schedule, '30 8 * * 1-5');
  assert.equal(upsertCall.params.target.kind, 'bot');
  assert.equal(upsertCall.params.target.botId, 'b1');
  assert.equal(upsertCall.params.target.projectPath, '/tmp/xingzhou-project');
  assert.equal(upsertCall.params.target.agentId, 'native');
  assert.equal(upsertCall.params.target.modelId, 'prov1:pro');
  assert.equal(upsertCall.params.target.effort, 'high');
  assert.equal(upsertCall.params.target.permission, 'workspace');
  assert.equal(upsertCall.params.target.network, false);
  assert.deepEqual(upsertCall.params.target.extraReadDirs, ['/tmp/extra-read']);
  assert.equal(upsertCall.params.target.allowSubSessions, false);
  assert.equal(upsertCall.params.target.sessionMode, 'inherit');
  assert.equal(upsertCall.params.target.timeLimitMinutes, 60);
  assert.equal(upsertCall.params.target.keepRuns, 100);
  assert.equal(upsertCall.params.enabled, false);
  assert.equal(q('.rt-editor'), null, '保存后应收起编辑器');
  assert(w.document.querySelectorAll('.rt-card').length === 2, '保存后列表应出现新任务');

  // 编辑现有任务：配置回填完整，切换为间隔调度并保存。
  const editButtons = Array.from(w.document.querySelectorAll('.rt-card button')).filter((b) => b.textContent.trim() === '编辑');
  editButtons[0].click();
  await wait();
  assert.equal(q('#rt-project').value, '/tmp/xingzhou-project', '编辑时应回填项目');
  assert(q('input[aria-label="编辑项目"]').checked, '编辑时应回填权限');
  assert(q('#rt-model').value.includes('prov1:pro'), '编辑时应回填智能体与模型');
  presetTab('间隔').click();
  await wait();
  await setText(q('input[aria-label="间隔数值"]'), '15');
  await wait(320);
  assert(q('.rt-schedule-preview')?.textContent.includes('@every 15m'), '间隔调度预览应显示 @every 15m');
  assert.equal(q('.rt-next-runs-title')?.textContent, '接下来三次', '重复调度应显示「接下来三次」');
  assert.equal(w.document.querySelectorAll('.rt-next-run').length, 3, '重复调度应列出三次触发时间');
  await press('.rt-editor-actions button', '保存修改');
  await wait(120);
  const intervalUpsert = w.__routineCalls.filter((c) => c.name === 'routines.upsert').pop();
  assert.equal(intervalUpsert.params.schedule, '@every 15m');
  assert.equal(intervalUpsert.params.target.modelId, 'prov1:pro', '保存修改应保留模型配置');
  assert.equal(intervalUpsert.params.target.permission, 'workspace', '保存修改应保留权限配置');

  // 非法 Cron：预览报错并阻止保存；随后切换「一次」校验一次性表达式。
  const editButtons2 = Array.from(w.document.querySelectorAll('.rt-card button')).filter((b) => b.textContent.trim() === '编辑');
  editButtons2[0].click();
  await wait();
  presetTab('Cron').click();
  await wait();
  await setText(q('input[aria-label="Cron 表达式"]'), 'bad');
  await wait(320);
  assert(q('.rt-schedule-preview.err'), '非法调度应显示错误预览');
  await press('.rt-editor-actions button', '保存修改');
  await wait(80);
  assert(q('.rt-editor'), '非法调度不应保存关闭');
  assert(q('.rt-editor .wb-error')?.textContent.includes('调度'), '非法调度应显示保存错误');
  presetTab('一次').click();
  await wait();
  await setInput(q('input[aria-label="一次性日期"]'), '2026-12-31');
  await setInput(q('input[aria-label="一次性时间"]'), '07:30');
  await wait(320);
  assert(q('.rt-schedule-preview')?.textContent.includes('once 2026-12-31 07:30'), '一次性调度预览应显示 once 表达式');
  assert.equal(q('.rt-next-runs-title')?.textContent, '运行时间', '一次性调度标题应为「运行时间」而非「接下来三次」');
  assert.equal(w.document.querySelectorAll('.rt-next-run').length, 1, '一次性调度只应列出一条运行时间');
  await press('.rt-editor-actions button', '保存修改');
  await wait(120);
  const onceUpsert = w.__routineCalls.filter((c) => c.name === 'routines.upsert').pop();
  assert.equal(onceUpsert.params.schedule, 'once 2026-12-31 07:30');

  // 无项目 + 无人值守操作浏览器：不绑定项目，仅在开启浏览器授权后保存；只读权限下提示切换权限。
  const editButtons3 = Array.from(w.document.querySelectorAll('.rt-card button')).filter((b) => b.textContent.trim() === '编辑');
  editButtons3[0].click();
  await wait();
  await setSelect(q('#rt-project'), '__none__');
  assert(q('.rt-project-none-hint')?.textContent.includes('不绑定任何项目'), '选择无项目应显示说明');
  q('input[aria-label="只读"]').click();
  await wait();
  await switchByLabel('无人值守操作浏览器');
  assert.equal(q('button[aria-label="无人值守操作浏览器"]').getAttribute('aria-checked'), 'true', '无人值守操作浏览器开关应打开');
  assert(q('.rt-inline-warn')?.textContent.includes('只读'), '只读权限下开启浏览器操控应提示切换权限');
  q('input[aria-label="编辑项目"]').click();
  await wait();
  assert.equal(q('.rt-inline-warn'), null, '切换为非只读权限后提示应消失');
  await press('.rt-editor-actions button', '保存修改');
  await wait(120);
  const noneUpsert = w.__routineCalls.filter((c) => c.name === 'routines.upsert').pop();
  assert.equal(noneUpsert.params.target.projectNone, true, '无项目应保存 projectNone');
  assert.equal(noneUpsert.params.target.projectPath, undefined, '无项目不应携带项目路径');
  assert.equal(noneUpsert.params.target.unattendedBrowser, true, '应保存无人值守浏览器授权');
  const noneCard = Array.from(w.document.querySelectorAll('.rt-card')).find((c) => c.textContent.includes('无项目') && c.textContent.includes('可操作浏览器'));
  assert(noneCard, '卡片应显示无项目与可操作浏览器标签');
  // 再次编辑：应回填无项目与浏览器授权。
  const editButtons4 = Array.from(w.document.querySelectorAll('.rt-card button')).filter((b) => b.textContent.trim() === '编辑');
  editButtons4[0].click();
  await wait();
  assert.equal(q('#rt-project').value, '__none__', '编辑无项目任务应回填无项目');
  assert.equal(q('button[aria-label="无人值守操作浏览器"]').getAttribute('aria-checked'), 'true', '编辑时应回填浏览器授权');
  await press('.rt-editor-actions button', '取消');
  await wait();
  console.log('routines page schedule builder and run history OK');

  // Git 面板：非 Git 项目显示引导态而非底层报错，并提供一键初始化仓库。
  w.document.getElementById('root').innerHTML = '';
  w.__gitCalls = [];
  w.__gitStatusThrow = false;
  w.go.main.App.EngineCall = async (name, raw) => {
    const params = raw ? JSON.parse(raw) : {};
    if (name !== 'git.workspace') return reply(undefined);
    w.__gitCalls.push(params);
    if (params.action === 'status' && w.__gitStatusThrow) {
      throw new Error('fatal: not a git repository (or any of the parent directories): .git exit status 128');
    }
    if (params.action === 'status') {
      return reply({ notRepository: true, branch: '', branches: [], changes: [], diff: '' });
    }
    if (params.action === 'init') {
      return reply({ branch: 'main', branches: ['main'], changes: [], diff: '' });
    }
    return reply(undefined);
  };
  const gitHarness = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { GitWorkspace } from './src/features/workbench/GitWorkspace';
        const noop = () => {};
        const project = { id: 'p', name: 'test', path: '/tmp/no-repo' };
        createRoot(document.getElementById('root')).render(
          React.createElement(GitWorkspace, { project, onWorktree: noop, embedded: true }),
        );
      `,
      resolveDir: front,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    outdir: 'out',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const gitBundle = gitHarness.outputFiles.find((f) => f.path.endsWith('.js')).text;
  w.eval(gitBundle);
  await wait(250);
  assert(q('.git-empty')?.textContent.includes('还不是 Git 仓库'), '非 Git 项目应展示空状态引导');
  assert.equal(q('.git-error'), null, '非 Git 项目不应显示红色报错');
  assert(q('.workbench-panel-title small')?.textContent.includes('未初始化'), '标题应标示未初始化而不是 HEAD');
  // 旧版引擎直接抛 fatal 时也应回退到同样的引导态。
  w.document.getElementById('root').innerHTML = '';
  w.__gitStatusThrow = true;
  w.__gitCalls = [];
  w.eval(gitBundle);
  await wait(250);
  assert(q('.git-empty')?.textContent.includes('还不是 Git 仓库'), '底层 not a git repository 报错应转为引导态');
  assert.equal(q('.git-error'), null, 'fatal 信息不应直接暴露给用户');
  const initBtn = Array.from(w.document.querySelectorAll('.git-empty button')).find((b) => b.textContent.includes('初始化 Git 仓库'));
  assert(initBtn, '引导态应提供初始化按钮');
  initBtn.click();
  await wait(200);
  assert(w.__gitCalls.some((call) => call.action === 'init' && call.projectId === 'p'), '点击初始化应调用 git.workspace init');
  assert(q('.git-controls'), '初始化成功后应切换到正常 Git 操作面板');
  assert.equal(q('.git-empty'), null, '初始化成功后应移除引导态');
  assert(q('.workbench-panel-title small')?.textContent.includes('main'), '初始化后标题应显示新分支 main');
  console.log('git not-repository state OK');

  // 新对话首页「接着上次继续」：只展示当前项目范围内的会话，不能混入其他项目或未绑定项目的聊天。
  const recentHarness = await esbuild.build({
    stdin: {
      contents: `import { pickRecentChats } from './src/components/recentChats'; window.__pickRecentChats = pickRecentChats;`,
      resolveDir: front,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'iife',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(recentHarness.outputFiles[0].text);
  const recentChatsFixture = [
    { id: 'cur', projectId: 'p-a', title: '当前会话', updatedAt: '2026-12-21T10:00:00Z' },
    { id: 'a1', projectId: 'p-a', title: '同项目旧会话', updatedAt: '2026-12-21T09:00:00Z' },
    { id: 'b1', projectId: 'p-b', title: '别的项目会话', updatedAt: '2026-12-21T11:00:00Z' },
    { id: 'n1', title: '未绑定项目会话', updatedAt: '2026-12-21T12:00:00Z' },
    { id: 'archived', projectId: 'p-a', archived: true, updatedAt: '2026-12-21T13:00:00Z' },
  ];
  assert.deepEqual(
    Array.from(w.__pickRecentChats(recentChatsFixture, 'cur', { id: 'p-a', name: 'test', path: '/tmp/test' })).map((c) => c.id),
    ['a1'],
    '选择项目后「接着上次继续」只能显示该项目的会话',
  );
  assert.deepEqual(
    Array.from(w.__pickRecentChats(recentChatsFixture, 'cur', null)).map((c) => c.id),
    ['n1'],
    '未绑定项目时不应混入项目内会话',
  );
  console.log('new chat home recent scope OK');

  // 会话标题精简函数：只对默认占位标题生效，去掉口头前缀并控制长度。
  const titleHarness = await esbuild.build({
    stdin: {
      contents: `import { deriveChatTitle, shouldAutoTitleChat } from './src/features/bots/chatTitle'; window.__chatTitle = { deriveChatTitle, shouldAutoTitleChat };`,
      resolveDir: front,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'iife',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  w.eval(titleHarness.outputFiles[0].text);
  const { deriveChatTitle, shouldAutoTitleChat } = w.__chatTitle;
  assert.equal(shouldAutoTitleChat({ kind: 'user', title: '对话 4' }), true, '默认占位标题应自动命名');
  assert.equal(shouldAutoTitleChat({ kind: 'user', title: '新对话' }), true, '新对话标题应自动命名');
  assert.equal(shouldAutoTitleChat({ kind: 'user', title: '改过的对话' }), false, '手动改过的标题不应被覆盖');
  assert.equal(shouldAutoTitleChat({ kind: 'main', title: '主对话' }), false, '主对话不应自动改名');
  assert.equal(deriveChatTitle('请帮我修复登录页面的按钮样式问题'), '修复登录页面的按钮样式问题', '应去掉口头前缀并保留精简标题');
  assert.equal(deriveChatTitle(''), '', '空消息不生成标题');
  const longTitle = deriveChatTitle('请帮我设计一个可以每天去 github 上检索增加星最多的项目方案');
  assert([...longTitle].length <= 20 && longTitle.includes('设计') && !longTitle.startsWith('请'), `长消息标题应精简，实际 ${longTitle}`);
  console.log('bot chat title helper OK');
}
test()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(String(e).slice(0, 360), e.stack?.split('\n').slice(1, 3));
    process.exit(1);
  });
