import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, sep } from 'node:path';
import { startTask, Workspace, type CommandAuthorization, type ModelAdapter, type RunTaskResult, type TaskSession } from '@xingzhou/engine';
import type { DiffFile, TaskEvent, TaskEventData, TaskRecord } from '@xingzhou/protocol';
import { demoProjects, desktopTaskEventLimit, desktopTaskHistoryLimit, isActive, type DesktopBridge, type DesktopProject, type DesktopTasks, type UndoPreview } from '../shared/desktop';
import { environmentModelSettings, type createModelSettings } from './model-settings';
import { taskJournals } from './task-journals';
import { openTaskStore, type TaskSnapshot } from './task-store';

type Project = TaskSnapshot['project'];
type Terminal = TaskEventData['terminal'];
type Entry = TaskSnapshot & {
  events: TaskEvent[];
  restored?: boolean;
  stopRequested?: boolean;
  session?: TaskSession;
  queuedModel?: ModelAdapter;
  undo?: Pick<RunTaskResult, 'previewUndo' | 'undoDetailed'>;
  undoOutcome?: UndoPreview;
};

const unavailable = (reason: string): UndoPreview => ({ kind: 'unavailable', reason });

/**
 * 首次启动（还没有 projects.json）时默认绑定的项目目录。
 * 只在这个目录仍然有效时才绑定；用户一旦有过绑定记录（包括把项目全部解绑得到的空列表），
 * 就以 projects.json 为准，不再自动补回默认目录。
 */
const defaultProjectDir = '/Users/lcy/code/xingzhou-agent';
const defaultAllowedCommands = ['node', 'npm', 'git', 'tsc'];
const commandConfigName = 'XINGZHOU_DESKTOP_ALLOWED_COMMANDS';

async function identifyDirectory(dir: string) {
  const workspace = await Workspace.open(dir);
  const info = await stat(workspace.root, { bigint: true });
  if (!info.isDirectory()) throw new Error('项目路径已不是目录。');
  return { workspace, directoryKey: `${info.dev}:${info.ino}` };
}

async function openProject({ dir, directoryKey }: Project) {
  const current = await identifyDirectory(dir);
  if (current.directoryKey !== directoryKey || current.workspace.root !== dir) {
    throw new Error('项目目录已更换，请重新选择项目目录。');
  }
  return current.workspace;
}

function positiveLimit(value: string | undefined, fallback: number) {
  const limit = Number(value);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : fallback;
}

export function createEngineTasks(env: NodeJS.ProcessEnv, options: {
  projectsFile?: string; tasksFile?: string; modelSettings?: Pick<ReturnType<typeof createModelSettings>, 'active' | 'status'>;
} = {}) {
  const modelSettings = options.modelSettings ?? (() => {
    const { model, modelIssue, taskModel } = environmentModelSettings(env);
    return { active: () => taskModel, status: () => ({ model, modelIssue }) };
  })();
  const commandNames = env[commandConfigName]?.split(',').map(name => name.trim()) ?? defaultAllowedCommands;
  const commandIssue = commandNames.every(name => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name))
    ? null
    : `${commandConfigName} 必须是逗号分隔的可执行文件名（如 node,npm,git,tsc），不要填写空项、路径或参数。修正后重启桌面端。`;
  const authorization: CommandAuthorization = {
    allowedCommands: commandIssue ? [] : [...new Set(commandNames)],
    deniedPatterns: [
      // 拦截前置 Git 全局选项，防止跳过引擎对子命令的检查。
      String.raw`^git\s+-(?!(?:-version|-help|h)$)`,
      // 只允许本地脚本入口，npm 的发布、安装等命令也接受缩写。
      String.raw`^npm\s+(?!(?:(?:run|run-script|test)(?:\s|$)|(?:--version|-v|--help|-h)$))`,
      // eval/print 也可以跟在其他 Node 选项后。
      String.raw`^node(?:\s+(?!--(?:\s|$))\S+)*\s+(?:-[ep]\S*|--(?:eval|print)(?:=\S*)?)(?:\s|$)`,
    ],
  };
  const configured = Number(env.XINGZHOU_DESKTOP_CONCURRENCY);
  const concurrency = Number.isSafeInteger(configured) && configured > 0 ? configured : 3;
  const checkFile = env.XINGZHOU_DESKTOP_CHECK_JS?.trim();
  const historyLimit = positiveLimit(env.XINGZHOU_DESKTOP_TASK_HISTORY_LIMIT, desktopTaskHistoryLimit);
  const eventLimit = positiveLimit(env.XINGZHOU_DESKTOP_TASK_EVENT_LIMIT, desktopTaskEventLimit);
  const projects = new Map<string, Project>();
  const tasks = new Map<string, Entry>();
  const occupied = new Map<string, { project: Project; taskSlot: boolean; taskId?: string; done: Promise<unknown> }>();
  const journalCleanups = new Set<Promise<void>>();
  const projectsFile = options.projectsFile;
  const journals = options.tasksFile ? taskJournals(options.tasksFile) : undefined;
  let closing = false;
  let store: ReturnType<typeof openTaskStore> | undefined;
  let storeIssue: Error | undefined;

  function requireTaskStorage() {
    if (storeIssue) throw storeIssue;
    if (options.tasksFile && !store) throw new Error('任务数据库尚未打开。');
  }

  function reportStoreFailure(error: unknown) {
    console.error('任务数据库失败', error);
    storeIssue = new Error('任务数据库不可用，已停止真实任务的读写。请检查磁盘权限、可用空间或数据库文件后重启。');
    for (const task of tasks.values()) {
      if (task.record.status !== 'running') continue;
      task.stopRequested = true;
      task.session?.cancel();
    }
  }

  function writeStore(write: (opened: NonNullable<typeof store>) => void) {
    if (!store || storeIssue) return;
    try {
      write(store);
    } catch (error) {
      reportStoreFailure(error);
    }
  }

  async function loadTasks() {
    if (!options.tasksFile) return;
    try {
      store = openTaskStore(options.tasksFile, eventLimit);
      for (const loaded of store.load()) {
        const task: Entry = { ...loaded, restored: true, events: loaded.events.slice(-eventLimit) };
        tasks.set(task.record.id, task);
        if (isActive(task.record.status)) {
          finish(task, { status: 'interrupted', error: '上次退出时任务尚未结算，已中断。任务不会自动重跑，退出前的文件改动可能仍然存在。' });
        } else if (loaded.events.length > eventLimit) {
          saveTask(task);
        }
        if (storeIssue) return;
      }
      await trimHistory();
    } catch (error) {
      reportStoreFailure(error);
    }
  }

  async function register(path: string): Promise<DesktopProject> {
    const { workspace, directoryKey } = await identifyDirectory(path);
    const dir = workspace.root;
    if (demoProjects.some(project => project.dir === dir)) throw new Error('此目录路径保留给演示，请选择其他项目目录。');
    const name = basename(dir) || dir;
    projects.set(dir, { dir, name, directoryKey });
    return { name, dir };
  }

  /** 绑定列表落盘（原子替换）；失败只影响下次启动，不影响本次会话。 */
  async function persistProjects() {
    if (!projectsFile) return;
    try {
      await mkdir(dirname(projectsFile), { recursive: true });
      const temporary = `${projectsFile}.tmp`;
      await writeFile(temporary, `${JSON.stringify({ version: 1, projects: [...projects.keys()] }, null, 2)}\n`, 'utf8');
      await rename(temporary, projectsFile);
    } catch {
      // 绑定关系在内存里仍然有效，这里不打断当前操作。
    }
  }

  /**
   * 启动时恢复上次绑定的项目；已不存在、已不是目录或保留给演示的条目直接跳过。
   * 仅在持久化文件不存在（真正的首次启动）时补绑默认项目目录。
   */
  async function loadProjects() {
    if (!projectsFile) return;
    let text: string;
    try {
      text = await readFile(projectsFile, 'utf8');
    } catch (error) {
      // 文件不存在 = 首次启动；其他读取失败（权限等）按不可用处理，不猜用户意图。
      if ((error as { code?: unknown }).code === 'ENOENT') await bindDefaultProject();
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    // 结构不符合约定（不是对象、projects 不是数组）同样按损坏处理：以空列表启动，不写盘。
    const listed = (parsed as { projects?: unknown } | null)?.projects;
    if (!Array.isArray(listed)) return;
    for (const dir of listed) {
      if (typeof dir !== 'string' || !dir) continue;
      try {
        await register(dir);
      } catch {
        // 目录已失效：跳过这一条，其余照常恢复。
      }
    }
  }

  /** 首次启动补绑默认项目目录；目录失效或保留给演示时静默跳过，也不落盘空配置。 */
  async function bindDefaultProject() {
    if (projects.size > 0 || projects.has(defaultProjectDir)) return;
    try {
      await register(defaultProjectDir);
    } catch {
      return;
    }
    await persistProjects();
  }

  function find(taskId: string) {
    requireTaskStorage();
    const task = tasks.get(taskId);
    if (!task) throw new Error('任务不存在或已超出历史保留范围，无法查看详情或撤销。');
    return task;
  }

  function trimHistory() {
    const occupiedTaskIds = new Set([...occupied.values()].map(({ taskId }) => taskId));
    const expired: string[] = [];
    let settled = 0;
    for (const task of [...tasks.values()].reverse()) {
      if (occupiedTaskIds.has(task.record.id) || isActive(task.record.status)) continue;
      if (++settled > historyLimit) expired.push(task.record.id);
    }
    if (!expired.length) return;
    let deleted = new Set<string>();
    writeStore(opened => { deleted = new Set(opened.prune(expired)); });
    if (storeIssue) return;
    const removals: Promise<void>[] = [];
    for (const id of expired) {
      const task = tasks.get(id);
      tasks.delete(id);
      if (journals && task && typeof task.journalKey === 'string' && deleted.has(id)) {
        removals.push(journals.remove(task, task.journalKey));
      }
    }
    if (!removals.length) return;
    const done = Promise.all(removals).then(() => { journalCleanups.delete(done); });
    journalCleanups.add(done);
    return done;
  }

  function saveTask(task: Entry, ...events: TaskEvent[]) {
    writeStore(opened => opened.save(task, events));
  }

  function appendEvent<K extends keyof TaskEventData>(task: Entry, type: K, data: TaskEventData[K]) {
    const at = new Date().toISOString();
    const event = { taskId: task.record.id, seq: ++task.lastSeq, at, type, data } as TaskEvent;
    if (task.events.length === eventLimit) task.events.shift();
    task.events.push(event);
    // 桌面当前每个任务最多配置一项语法检查。检查页也要能显示已离开事件窗口的结果。
    if (event.type === 'check_result') {
      task.latestCheck = event;
      task.resultRevision++;
    }
    task.record.updatedAt = at;
    return event;
  }

  function setStatus(task: Entry, status: TaskRecord['status']) {
    task.record.status = status;
    return appendEvent(task, 'status', { status });
  }

  function finish(task: Entry, terminal: Terminal) {
    const status = setStatus(task, terminal.status);
    task.queuedModel = undefined;
    const end = appendEvent(task, 'terminal', terminal);
    saveTask(task, status, end);
  }

  async function execute(task: Entry, activeModel: ModelAdapter) {
    try {
      const workspace = await openProject(task.project);
      let checks;
      if (checkFile) {
        const { rel, abs } = await workspace.resolve(checkFile);
        if (!/\.(?:js|cjs|mjs)$/i.test(rel)) throw new Error('XINGZHOU_DESKTOP_CHECK_JS 必须指向项目内的 JavaScript 文件。');
        await workspace.assertRealContained(abs, rel);
        checks = [{ name: `JavaScript 语法检查 · ${rel}`, command: 'node', args: ['--check', '--', rel] }];
      }
      if (task.stopRequested) {
        finish(task, { status: 'cancelled' });
        return;
      }

      const backup = await journals?.create(task);
      if (backup) {
        task.journalKey = backup.key;
        saveTask(task);
        requireTaskStorage();
      }
      if (task.stopRequested) {
        finish(task, { status: 'cancelled' });
        return;
      }

      let terminal: Terminal | undefined;
      task.session = startTask({
        journal: backup?.journal,
        taskId: task.record.id,
        projectDir: workspace.root,
        prompt: task.record.prompt,
        model: activeModel,
        authorization,
        checks,
        retainEvents: false,
        onEvent(event) {
          if (event.type === 'terminal') terminal = event.data;
          else if (event.type !== 'status' && !storeIssue) {
            saveTask(task, appendEvent(task, event.type, event.data));
          }
        },
      });
      const result = await task.session.done;
      task.files = result.diff;
      if (task.files.length) task.resultRevision++;
      if (!backup) task.undo = { previewUndo: result.previewUndo, undoDetailed: result.undoDetailed };
      finish(task, terminal ?? { status: 'failed', error: '引擎没有返回任务结束事件。' });
    } catch (error) {
      finish(task, task.stopRequested ? { status: 'cancelled' } : {
        status: 'failed', error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      task.session = undefined;
    }
  }

  function sameDirectory(left: Project, right: Project) {
    return left.directoryKey === right.directoryKey || left.dir === right.dir;
  }

  function containsDirectory(parent: string, child: string) {
    const path = relative(parent, child);
    return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
  }

  function directoriesOverlap(left: Project, right: Project) {
    return sameDirectory(left, right) || containsDirectory(left.dir, right.dir) || containsDirectory(right.dir, left.dir);
  }

  function directoryBusy(project: Project, conflicts = directoriesOverlap) {
    for (const { project: active } of occupied.values()) {
      if (conflicts(project, active)) return true;
    }
    return false;
  }

  function queuedOverlap(project: Project) {
    return [...tasks.values()].some(task => task.record.status === 'queued' && directoriesOverlap(task.project, project));
  }

  function occupy<T>(project: Project, taskSlot: boolean, run: () => Promise<T>, taskId?: string): Promise<T> {
    // 先同步登记占用与完成承诺，退出时才能等待所有已获准的操作。
    const done = Promise.resolve().then(run).finally(() => {
      occupied.delete(project.directoryKey);
      const cleanup = trimHistory();
      dispatch();
      return cleanup;
    });
    occupied.set(project.directoryKey, { project, taskSlot, taskId, done });
    return done;
  }

  function dispatch() {
    if (closing || storeIssue) return;
    let running = [...occupied.values()].filter(({ taskSlot }) => taskSlot).length;
    const waiting: Project[] = [];
    for (const task of tasks.values()) {
      if (running >= concurrency) break;
      const model = task.queuedModel;
      if (task.record.status !== 'queued' || !model) continue;
      // 已经排队的任务优先于后到的重叠任务，避免父目录一直被新子任务占住。
      if (directoryBusy(task.project) || waiting.some(project => directoriesOverlap(project, task.project))) {
        waiting.push(task.project);
        continue;
      }
      saveTask(task, setStatus(task, 'running'));
      if (storeIssue) return;
      task.queuedModel = undefined;
      void occupy(task.project, true, () => execute(task, model), task.record.id);
      running++;
    }
  }

  function cancel(task: Entry) {
    if (task.record.status === 'queued') {
      finish(task, { status: 'cancelled' });
      return trimHistory();
    }
    if (task.record.status === 'running' && !task.stopRequested) {
      task.stopRequested = true;
      task.session?.cancel();
    }
  }

  async function undoProjectIssue(project: Project): Promise<string | undefined> {
    const isBound = () => projects.has(project.dir);
    if (!isBound()) return '项目已解绑，无法撤销。';
    try {
      await openProject(project);
      if (!isBound()) return '项目已解绑，无法撤销。';
      if (projects.get(project.dir)?.directoryKey !== project.directoryKey) return '项目目录已更换，无法撤销。';
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async function undoAccess(task: Entry): Promise<NonNullable<Entry['undo']> | UndoPreview> {
    if (isActive(task.record.status)) return unavailable('任务尚未结束，无法撤销。');
    if (task.undoOutcome) return task.undoOutcome;
    if (!task.undo && task.journalKey === undefined) {
      return unavailable(task.restored ? '此历史任务没有持久备份，只能查看结果，无法撤销。' : '此任务没有可撤销的改动。');
    }
    const issue = await undoProjectIssue(task.project);
    if (issue) return unavailable(issue);
    if (task.undo) return task.undo;
    try {
      if (typeof task.journalKey !== 'string' || !journals) throw new Error();
      const workspace = await openProject(task.project);
      const journal = await journals.open(task, task.journalKey);
      return { previewUndo: () => journal.previewUndo(workspace), undoDetailed: () => journal.undoDetailed(workspace) };
    } catch {
      return unavailable('任务备份或改动清单缺失、损坏或无法安全读取，无法撤销。');
    }
  }

  async function preview(undo: NonNullable<Entry['undo']>): Promise<UndoPreview> {
    const result = await undo.previewUndo();
    const files = result.files.filter(file => file.diff).map(({ path, diff }) => ({ path, diff }));
    if (result.status === 'conflicts') return {
      kind: 'conflict', files, conflicts: result.conflicts.map(({ path, reason }) => ({ path, reason })),
    };
    if (result.status === 'ready' && files.length) return { kind: 'ready', files };
    return unavailable(result.status === 'already_undone' ? '此任务的改动已撤销。' : '此任务没有可撤销的改动。');
  }

  async function applyUndo(task: Entry) {
    const undo = await undoAccess(task);
    if ('kind' in undo || (await preview(undo)).kind !== 'ready') return false;
    // 预览期间目录可能被移动或替换，写入前再次核验目录身份。
    if (await undoProjectIssue(task.project)) return false;
    requireTaskStorage();
    const report = await undo.undoDetailed().catch((error: unknown) => {
      if (!task.journalKey) throw error;
      throw new Error('撤销无法继续，请重新预览确认当前文件和任务备份状态。');
    });
    const undone = report.restored.length > 0 && report.conflicts.length === 0;
    task.files = undone ? [] : task.files.filter(file => !report.restored.includes(file.path));
    if (report.restored.length) task.resultRevision++;
    task.undoOutcome = report.conflicts.length
      ? { kind: 'conflict', files: [], conflicts: report.conflicts.map(({ path, reason }) => ({ path, reason })) }
      : unavailable(undone ? '此任务的改动已撤销。' : '没有文件被撤销。');
    task.undo = undefined;
    saveTask(task);
    requireTaskStorage();
    return undone;
  }

  const operations: DesktopTasks = {
    async startTask({ projectDir, prompt }) {
      if (closing) throw new Error('桌面端正在退出。');
      requireTaskStorage();
      if (commandIssue) throw new Error(commandIssue);
      const model = modelSettings.active();
      if (!model) throw new Error(modelSettings.status().modelIssue ?? '模型未配置。');
      const project = projects.get(projectDir);
      if (!project || typeof prompt !== 'string' || !prompt.trim()) throw new Error('请先选择项目目录并填写指令。');
      const id = `task_${randomUUID()}`;
      const now = new Date().toISOString();
      const record: TaskRecord = { id, projectDir, prompt: prompt.trim(), status: 'queued', workspaceDir: projectDir, createdAt: now, updatedAt: now };
      const task: Entry = { project, record, queuedModel: model, events: [], lastSeq: 0, files: [], resultRevision: 0 };
      tasks.set(id, task);
      saveTask(task, setStatus(task, 'queued'));
      dispatch();
      requireTaskStorage();
      return { task: record };
    },
    async listTasks({ projectDir }) {
      requireTaskStorage();
      return { tasks: [...tasks.values()].map(task => task.record).filter(task => projectDir === undefined || task.projectDir === projectDir).reverse() };
    },
    async getEvents({ taskId, afterSeq, limit }) {
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error('事件序号必须为非负整数。');
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
        throw new Error('事件分页上限必须为正整数。');
      }
      const { events, lastSeq, resultRevision } = find(taskId);
      const firstAvailableSeq = lastSeq - events.length + 1;
      const offset = Math.max(0, afterSeq - firstAvailableSeq + 1);
      const page = events.slice(offset, offset + (limit ?? events.length));
      const nextSeq = page.at(-1)?.seq ?? afterSeq;
      return { events: page, nextSeq, firstAvailableSeq, hasMore: nextSeq < lastSeq, resultRevision };
    },
    async getDiff({ taskId }) {
      const { files, latestCheck, resultRevision } = find(taskId);
      return { files, checks: latestCheck ? [latestCheck] : [], resultRevision };
    },
    async cancelTask({ taskId }) {
      const task = find(taskId);
      const cleanup = cancel(task);
      dispatch();
      await cleanup;
      requireTaskStorage();
      return { task: task.record };
    },
    async replyToTask({ taskId }) {
      find(taskId);
      throw new Error('真实引擎暂不支持任务中途答复。请在新任务中补充指令。');
    },
    async previewUndo({ taskId }) {
      const task = find(taskId);
      if (directoryBusy(task.project, sameDirectory)) return unavailable('该项目正在运行任务或写入文件，请稍后重试。');
      const access = await undoAccess(task);
      return 'kind' in access ? access : preview(access);
    },
    async undoTask({ taskId }) {
      const task = find(taskId);
      if (closing || isActive(task.record.status) || directoryBusy(task.project) || queuedOverlap(task.project)) return { taskId, undone: false };
      return { taskId, undone: await occupy(task.project, true, () => applyUndo(task), taskId) };
    },
  };

  function boundProject(dir: string) {
    const project = projects.get(dir);
    if (!project) throw new Error('请先在左侧绑定这个项目目录，再浏览或编辑文件。');
    return project;
  }

  async function projectWorkspace(project: Project): Promise<Workspace> {
    try {
      return await openProject(project);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason.includes('请重新选择项目目录')) throw error;
      throw new Error(`项目目录已失效，请重新选择项目目录。（${reason}）`);
    }
  }

  return {
    operations,
    async getSettings(): ReturnType<DesktopBridge['getSettings']> {
      return { concurrency, ...modelSettings.status(), commandIssue, allowedCommands: [...authorization.allowedCommands], projects: [...projects.values()].map(({ name, dir }) => ({ name, dir })) };
    },
    async addProject(path: string): Promise<DesktopProject> {
      const project = await register(path);
      await persistProjects();
      return project;
    },
    /** 只解绑，不动磁盘上的任何文件；有任务还在执行时拒绝。 */
    async removeProject(dir: string): Promise<DesktopProject[]> {
      const project = projects.get(dir);
      if (!project) throw new Error('这个项目没有绑定。');
      const busy = [...tasks.values()].some(task => task.project.dir === dir && isActive(task.record.status));
      if (busy) throw new Error('该项目还有任务在执行，请先停止任务再解绑。');
      if (directoryBusy(project, sameDirectory)) throw new Error('该项目正在写入文件，请稍后再解绑。');
      projects.delete(dir);
      await persistProjects();
      return [...projects.values()].map(({ name, dir: projectDir }) => ({ name, dir: projectDir }));
    },
    /**
     * 受校验的项目 workspace 入口：文件浏览、编辑、保存与撤销都只从这里取得 Workspace。
     * 以绑定记录的规范化路径和 dev:ino 复核目录身份；已解绑、目录失效或原路径已换成
     * 另一个目录时拒绝，并提示重新选择。
     */
    async projectWorkspace(dir: string): Promise<Workspace> {
      return projectWorkspace(boundProject(dir));
    },
    async withProjectWrite<T>(dir: string, write: (workspace: Workspace, directoryKey: string) => Promise<T>): Promise<T> {
      if (closing) throw new Error('桌面端正在退出。');
      const project = boundProject(dir);
      if (directoryBusy(project)) throw new Error('该项目或其父子目录正在运行任务或写入文件，请稍后重试。');
      if (queuedOverlap(project)) throw new Error('该项目或其父子目录已有任务排队，请等待任务结束后重试。');
      return occupy(project, false, async () => {
        const workspace = await projectWorkspace(project);
        if (projects.get(dir)?.directoryKey !== project.directoryKey) throw new Error('项目目录已更换，请重新选择项目目录。');
        return write(workspace, project.directoryKey);
      });
    },
    hasProject(dir: string) {
      return projects.has(dir);
    },
    loadProjects,
    loadTasks,
    async shutdown() {
      closing = true;
      for (const task of tasks.values()) cancel(task);
      await Promise.allSettled([...occupied.values()].map(({ done }) => done));
      await Promise.allSettled(journalCleanups);
      try {
        store?.close();
      } catch (error) {
        reportStoreFailure(error);
      } finally {
        store = undefined;
      }
    },
  };
}
