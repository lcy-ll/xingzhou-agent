import { app, BrowserWindow, clipboard, dialog, ipcMain, safeStorage, shell, type IpcMainInvokeEvent } from 'electron';
import { execFileSync } from 'node:child_process';
import { realpath, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { delimiter, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { channels, demoProjects, type DesktopBridge } from '../shared/desktop';
import { webUrl } from '../shared/web-search';
import { createEngineTasks } from './engine-tasks';
import { createModelSettings } from './model-settings';
import { createMockTasks } from './mock';
import { createProjectFiles } from './project-files';

const demo = createMockTasks();
const userData = app.getPath('userData');
const rendererFile = join(__dirname, 'index.html');
const rendererUrl = pathToFileURL(rendererFile).href;
const modelSettings = createModelSettings(userData, {
  // Linux's async API can use a fallback without an OS secret service.
  available: () => ['darwin', 'win32'].includes(process.platform)
    ? safeStorage.isAsyncEncryptionAvailable() : Promise.resolve(false),
  encrypt: key => safeStorage.encryptStringAsync(key),
  decrypt: ciphertext => safeStorage.decryptStringAsync(ciphertext),
}, process.env);
delete process.env.XINGZHOU_MODEL_API_KEY;
const real = createEngineTasks(process.env, {
  modelSettings,
  projectsFile: join(userData, 'projects.json'),
  tasksFile: join(userData, 'tasks.sqlite'),
});
// 最近一次选中的目录只能通过它的一次性令牌被绑定；用掉或重新选择后旧令牌失效。
const chosenDirectories = new Map<number, { token: string; path: string }>();

const files = createProjectFiles(real, userData);
const windows = new Map<BrowserWindow, string>();
let quitState: 'open' | 'closing' | 'ready' = 'open';

const isDemoProject = (dir: string) => demoProjects.some(project => project.dir === dir);
const taskAdapter = (id: string) => typeof id === 'string' && id.startsWith('XZ-') ? demo : real.operations;
const adapter: DesktopBridge = {
  async openWebLink(request) {
    const url = request && webUrl(request.url);
    if (!url) throw new Error('只能打开有效的网页链接。');
    await shell.openExternal(url.href);
  },
  getChatImages: real.getChatImages,
  getSettings: real.getSettings,
  getContextBaseline: request => real.getContextBaseline(request),
  getSidebar: real.getSidebar,
  updateSidebarItem: real.updateSidebarItem,
  createSidebarSection: real.createSidebarSection,
  archiveProjectChats: real.archiveProjectChats,
  forkConversation: real.forkConversation,
  deleteConversation: real.deleteConversation,
  startChat: real.operations.startChat,
  setConversationProject: real.setConversationProject,
  async revealProject({ dir }) {
    const error = await shell.openPath(await real.revealableProject(dir));
    if (error) throw new Error('文件管理器无法打开这个项目目录。');
  },
  async openConversationWindow({ taskId }) {
    if (quitState !== 'open') throw new Error('桌面端正在退出。');
    await real.updateSidebarItem({ kind: 'conversation', id: taskId, changes: { unread: false } });
    openWindow(taskId);
  },
  async exportConversation({ taskId }, owner?: BrowserWindow) {
    if (!owner) throw new Error('窗口已关闭。');
    const name = real.conversationTitle(taskId).replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').slice(0, 80);
    const markdown = real.conversationMarkdown(taskId);
    const { canceled, filePath } = await dialog.showSaveDialog(owner, {
      title: '导出聊天记录', defaultPath: `${name || '聊天记录'}.md`, filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (canceled || !filePath) return false;
    await writeFile(filePath, markdown, 'utf8');
    return true;
  },
  async copyConversation({ taskId, part }) {
    const name = real.conversationTitle(taskId);
    if (part === 'name') clipboard.writeText(name);
    else if (part === 'id') clipboard.writeText(taskId);
    else if (part === 'transcript') clipboard.writeText(real.conversationMarkdown(taskId));
    else throw new Error('复制内容无效。');
  },
  saveModelSettings: modelSettings.save,
  saveModelProvider: modelSettings.saveProvider,
  activateModelProvider: modelSettings.activateProvider,
  deleteModelProvider: modelSettings.deleteProvider,
  revealModelProviderKey: modelSettings.revealProviderKey,
  testModelConnection: modelSettings.testConnection,
  selectModel: modelSettings.select,
  clearModelSettings: modelSettings.clear,
  listModels: modelSettings.listModels,
  async chooseProject(_request?: undefined, owner?: BrowserWindow) {
    if (!owner) throw new Error('窗口已关闭。');
    const result = await dialog.showOpenDialog(owner, { title: '选择真实项目目录', properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths[0]) return null;
    // 只选出候选目录：绑定会落盘，要等用户确认放弃草稿之后才做（见渲染层）。
    // 路径留在主进程，渲染层只拿到令牌，不能拿它绑定任意目录。
    const path = result.filePaths[0];
    const token = randomUUID();
    if (owner.isDestroyed()) return null;
    chosenDirectories.set(owner.id, { token, path });
    return { token, dir: await realpath(path) };
  },
  async addProject(request, owner?: BrowserWindow) {
    const chosenDirectory = owner && chosenDirectories.get(owner.id);
    if (!chosenDirectory || !request || chosenDirectory.token !== request.token) {
      throw new Error('这次选择的项目目录已失效，请重新选择。');
    }
    const path = chosenDirectory.path;
    if (owner) chosenDirectories.delete(owner.id);
    return real.addProject(path);
  },
  async removeProject(request) {
    return { projects: await real.removeProject(request.dir) };
  },
  listFiles: request => files.listFiles(request),
  readFile: request => files.readFile(request),
  async openHtmlFile(request) {
    const file = await files.resolveOpenableHtml(request);
    const error = await shell.openPath(file);
    if (error) throw new Error(`无法在本地打开文件：${error}`);
  },
  previewSave: request => files.previewSave(request),
  saveFile: request => files.saveFile(request),
  latestFileSave: request => files.latestFileSave(request),
  previewFileUndo: request => files.previewFileUndo(request),
  undoFileSave: request => files.undoFileSave(request),
  startTask: request => (isDemoProject(request.projectDir) ? demo : real.operations).startTask(request),
  async listTasks(request) {
    if (request.projectDir !== undefined) return (isDemoProject(request.projectDir) ? demo : real.operations).listTasks(request);
    const [actual, examples] = await Promise.all([real.operations.listTasks(request), demo.listTasks(request)]);
    return { tasks: [...actual.tasks, ...examples.tasks] };
  },
  getEvents: request => taskAdapter(request.taskId).getEvents(request),
  getTranscript: request => taskAdapter(request.taskId).getTranscript(request),
  updatePendingInstruction: request => taskAdapter(request.taskId).updatePendingInstruction(request),
  getDiff: request => taskAdapter(request.taskId).getDiff(request),
  cancelTask: request => taskAdapter(request.taskId).cancelTask(request),
  replyToTask: request => taskAdapter(request.taskId).replyToTask(request),
  previewUndo: request => taskAdapter(request.taskId).previewUndo(request),
  undoTask: request => taskAdapter(request.taskId).undoTask(request),
};

function windowForRequest(event: IpcMainInvokeEvent): BrowserWindow {
  const frame = event.senderFrame;
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || !frame || frame !== window.webContents.mainFrame || frame.url !== windows.get(window)) {
    throw new Error('请求来源无效。');
  }
  return window;
}

function handle<K extends keyof DesktopBridge>(key: K) {
  const operation = adapter[key] as (request: Parameters<DesktopBridge[K]>[0], window: BrowserWindow) => Promise<unknown>;
  ipcMain.handle(channels[key], (event, request: Parameters<DesktopBridge[K]>[0]) => {
    const window = windowForRequest(event);
    if ((key === 'getSettings' || key === 'clearModelSettings') && request !== undefined) {
      throw new Error('此模型配置操作不接受参数。');
    }
    if (key === 'getSidebar' && request !== undefined) throw new Error('侧栏读取不接受参数。');
    return operation(request, window);
  });
}

// 自动化回归可以在隐藏窗口里跑：Electron 仍创建真实 BrowserWindow 和完整的
// main/preload/renderer 链路，但不显示窗口、不占 Dock，避免在用户桌面弹窗。
// 仅当测试夹具显式设置 XINGZHOU_TEST_HIDDEN=1 时生效，正常启动不受影响。
const hiddenTestWindow = process.env.XINGZHOU_TEST_HIDDEN === '1';
const packagedWindowProbe = app.isPackaged && hiddenTestWindow && process.env.XINGZHOU_TEST_WINDOW_STATE === '1';

/**
 * macOS 从 Finder 双击启动 .app 时不会加载用户 shell 配置（~/.zshrc 等），
 * 导致 Homebrew / nvm / fnm 安装的 node、npm、tsc 不在 PATH 里。
 * 仅在非隐藏测试的 macOS 图形启动下补齐可信的绝对路径条目，不覆盖现有前置目录。
 */
function ensureMacGuiPath() {
  if (process.platform !== 'darwin' || hiddenTestWindow || (!app.isPackaged && process.env.TERM)) return;
  const current = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  const extras: string[] = [];
  const shell = process.env.SHELL && isAbsolute(process.env.SHELL) ? process.env.SHELL : '/bin/zsh';
  try {
    const shellPath = execFileSync(shell, ['-lc', 'printf %s "$PATH"'], {
      timeout: 1_500,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    extras.push(...shellPath.split(delimiter).filter(isAbsolute));
  } catch {
    // 忽略 shell 读取超时或失败，退回到常见本机工具路径。
  }
  extras.push('/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin');
  const merged = [...new Set([...current, ...extras])];
  if (merged.length > 0) process.env.PATH = merged.join(delimiter);
}
ensureMacGuiPath();

function openWindow(taskId?: string) {
  const window = new BrowserWindow({
    title: '行舟',
    width: 1440, height: 900, minWidth: 980, minHeight: 650,
    backgroundColor: '#181818',
    show: !hiddenTestWindow,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      additionalArguments: packagedWindowProbe ? ['--xingzhou-test-window-state'] : [],
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  const url = new URL(rendererUrl);
  if (taskId) url.searchParams.set('task', taskId);
  windows.set(window, url.href);
  const windowId = window.id;
  window.on('closed', () => { windows.delete(window); chosenDirectories.delete(windowId); });
  void window.loadFile(rendererFile, taskId ? { query: { task: taskId } } : undefined);
}

void app.whenReady().then(async () => {
  // 同一 userData 只允许一个主进程调度，否则第二个实例会误判第一个的活动任务。
  if (!app.requestSingleInstanceLock()) {
    app.exit(0);
    return;
  }
  if (hiddenTestWindow) app.dock?.hide();
  await Promise.all([real.loadTasks(), real.loadProjects(), modelSettings.load()]);
  (Object.keys(channels) as (keyof DesktopBridge)[]).forEach(handle);
  if (packagedWindowProbe) {
    ipcMain.handle('test:window-state', event => {
      const target = windowForRequest(event);
      return { visible: target.isVisible(), minimized: target.isMinimized() };
    });
  }
  openWindow();
  app.on('activate', () => { if (!windows.size) openWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', event => {
  if (quitState === 'ready') return;
  event.preventDefault();
  if (quitState === 'closing') return;
  quitState = 'closing';
  void Promise.all([real.shutdown(), modelSettings.close()]).then(() => { quitState = 'ready'; app.quit(); });
});
