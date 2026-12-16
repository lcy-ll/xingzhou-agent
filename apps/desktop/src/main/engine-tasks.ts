import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, sep } from 'node:path';
import { buildSystemPrompt, createTools, loadProjectInstructions, startTask, toolSpecs, Workspace, type CommandAuthorization, type FileJournal, type ModelAdapter, type RunTaskResult, type TaskSession } from '@xingzhou/engine';
import type { DiffFile, PendingInstruction, TaskEvent, TaskEventData, TaskRecord, TranscriptEvent } from '@xingzhou/protocol';
import { demoProjects, desktopTaskEventLimit, desktopTaskHistoryLimit, emptySidebar, isActive, isTranscriptEvent, type ContextBaseline, type ContextBaselineRequest, type DesktopBridge, type DesktopProject, type DesktopTasks, type SidebarItem, type SidebarLayout, type SidebarTarget, type UndoPreview } from '../shared/desktop';
import { environmentModelSettings, type createModelSettings } from './model-settings';
import { taskJournals } from './task-journals';
import { visibleAssistantText } from '../shared/assistant-text';
import { maxChatImages } from '../shared/chat-images';
import { openTaskStore, type ConversationTurn, type SavedProjectResult, type TaskSnapshot } from './task-store';
import { chatRequest, chatSystemMessage, streamChat } from './standalone-chat';
import { readChatImages, withChatImages, type ChatImages } from './chat-images';
import { webSearchSpec, webSearchTool } from './web-search';

type Project = TaskSnapshot['project'];
type Terminal = TaskEventData['terminal'];
type ProjectUndo = {
  undo?: Pick<RunTaskResult, 'previewUndo' | 'undoDetailed'>;
  undoOutcome?: UndoPreview;
};
type Entry = TaskSnapshot & {
  events: TaskEvent[];
  transcript?: TranscriptEvent[];
  restored?: boolean;
  stopRequested?: boolean;
  session?: Pick<TaskSession, 'cancel'>;
  queuedModel?: ModelAdapter;
  queuedPrompt?: string;
  queuedImageIds?: string[];
  queuedPlanOnly?: boolean;
  queuedMaxContextBytes?: number;
  previousUndos?: Map<Project, ProjectUndo>;
  images?: ChatImages;
} & ProjectUndo;

function noProject(taskId: string): Project {
  return { dir: '', name: '', directoryKey: taskId };
}

function userMessage(text: string, imageIds?: string[]) {
  return imageIds?.length ? { text, imageIds } : { text };
}

function userTurn(content: string, imageIds?: string[]): ConversationTurn {
  return { role: 'user', content, ...(imageIds?.length ? { imageIds } : {}) };
}

const maxConversationMessages = 40;
const maxAssistantSummaryChars = 24_000;

function greetingReply(prompt: string) {
  if (/^(?:你好[呀啊]?|您好|嗨|哈[喽啰])[!！.。?？~～]*$/u.test(prompt)) return '你好！有什么可以帮你？';
  if (/^(?:hi|hello|hey)[!?.~]*$/i.test(prompt)) return 'Hello! How can I help?';
}

function clipSummary(text: string, maxChars: number) {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

function retainConversation(turns: ConversationTurn[]) {
  if (turns.length <= maxConversationMessages) return turns;
  const [goal] = turns;
  return [goal, ...turns.slice(1 - maxConversationMessages)];
}

function cleanConversation(turns: ConversationTurn[]) {
  return turns.flatMap(turn => {
    if (typeof turn.content !== 'string') return [];
    if (turn.role === 'user') return turn.content.trim() || turn.imageIds?.length ? [turn] : [];
    if (turn.role !== 'assistant') return [];
    const content = visibleAssistantText(turn.content);
    return content.trim() ? [{ ...turn, content }] : [];
  });
}

function recoverUnfinishedConversation(task: TaskSnapshot, events: TranscriptEvent[]) {
  const turns: ConversationTurn[] = task.conversation?.length
    ? cleanConversation(task.conversation) : [userTurn(task.record.prompt, task.record.promptImageIds)];
  let assistant = '';
  function flushAssistant() {
    const text = visibleAssistantText(assistant);
    if (text.trim()) turns.push({ role: 'assistant', content: clipSummary(text, maxAssistantSummaryChars) });
    assistant = '';
  }
  for (const event of events) {
    if (event.type === 'text_delta') assistant += event.data.text;
    else if (event.type === 'user_message') {
      flushAssistant();
      turns.push(userTurn(event.data.text, event.data.imageIds));
    }
  }
  flushAssistant();
  return retainConversation(turns);
}

function reconstructConversation(task: Entry): ConversationTurn[] {
  if (Array.isArray(task.conversation)) {
    return cleanConversation(task.conversation);
  }
  const turns: ConversationTurn[] = [];
  let userText = task.record.prompt;
  let userImageIds = task.record.promptImageIds;
  let assistantText = '';
  let lastError = '';
  const flush = () => {
    if (!userText.trim() && !userImageIds?.length) return;
    turns.push(userTurn(userText.trim(), userImageIds));
    const reply = visibleAssistantText(assistantText).trim() || (lastError ? `（本轮未完成：${lastError}）` : '（本轮已结束。）');
    turns.push({ role: 'assistant', content: clipSummary(reply, maxAssistantSummaryChars) });
  };
  for (const event of task.events) {
    if (event.type === 'user_message') {
      flush();
      userText = event.data.text;
      userImageIds = event.data.imageIds;
      assistantText = '';
      lastError = '';
    } else if (event.type === 'text_delta') {
      assistantText += event.data.text;
    } else if (event.type === 'terminal' && event.data.error) {
      lastError = event.data.error;
    }
  }
  flush();
  return retainConversation(turns);
}

function summarizeAssistantTurn(result: RunTaskResult, terminal?: Terminal): string {
  const parts: string[] = [];
  const body = result.text.trim();
  if (body) parts.push(clipSummary(body, maxAssistantSummaryChars));
  if (result.diff.length > 0) {
    parts.push(`本轮改动文件：${result.diff.map(file => file.path).join('、')}`);
  }
  if (result.checks.length > 0) {
    parts.push(`检查结果：${result.checks.map(check => `${check.name}(${check.passed ? '通过' : '失败'})`).join('、')}`);
  }
  if (terminal && terminal.status !== 'completed') {
    parts.push(`本轮状态：${terminal.status}${terminal.error ? `（${terminal.error}）` : ''}`);
  }
  return parts.length > 0 ? parts.join('\n') : '（本轮已结束，无文本输出。）';
}

function mergeDiffs(existing: DiffFile[], incoming: DiffFile[]): DiffFile[] {
  if (incoming.length === 0) return existing;
  const byPath = new Map(existing.map(file => [file.path, file]));
  for (const file of incoming) byPath.set(file.path, file);
  return [...byPath.values()];
}

const unavailable = (reason: string): UndoPreview => ({ kind: 'unavailable', reason });

/**
 * 首次启动（还没有 projects.json）时默认绑定的项目目录。
 * 只在这个目录仍然有效时才绑定；用户一旦有过绑定记录（包括把项目全部解绑得到的空列表），
 * 就以 projects.json 为准，不再自动补回默认目录。
 */
const defaultProjectDir = '/Users/lcy/code/xingzhou-agent';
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

function sanitizeContextBytes(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return undefined;
  return Math.max(32 * 1024, Math.min(512 * 1024, value));
}

export function createEngineTasks(env: NodeJS.ProcessEnv, options: {
  projectsFile?: string; tasksFile?: string; modelSettings?: Pick<ReturnType<typeof createModelSettings>, 'active' | 'status'>;
} = {}) {
  const modelSettings = options.modelSettings ?? (() => {
    const { model, modelIssue, providers, activeProviderId, taskModel } = environmentModelSettings(env);
    return { active: () => taskModel, status: () => ({ model, modelIssue, providers, activeProviderId }) };
  })();
  const commandNames = env[commandConfigName]?.split(',').map(name => name.trim());
  const allowAnyCommand = commandNames === undefined;
  const commandIssue = commandNames?.some(name => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name))
    ? `${commandConfigName} 必须是逗号分隔的可执行文件名（如 node,npm,git,tsc），不要填写空项、路径或参数。修正后重启桌面端。`
    : null;
  const authorization: CommandAuthorization = {
    allowAnyCommand,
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
  const configuredTokenLimit = Number(env.XINGZHOU_DESKTOP_MAX_TASK_TOKENS);
  const maxTaskTokens = Number.isSafeInteger(configuredTokenLimit) && configuredTokenLimit > 0
    ? configuredTokenLimit
    : null;
  const projects = new Map<string, Project>();
  const tasks = new Map<string, Entry>();
  const occupied = new Map<string, { project: Project; taskSlot: boolean; taskId?: string; done: Promise<unknown> }>();
  const journalCleanups = new Set<Promise<void>>();
  const projectsFile = options.projectsFile;
  let projectWrites = Promise.resolve();
  const journals = options.tasksFile ? taskJournals(options.tasksFile) : undefined;
  let closing = false;
  let store: ReturnType<typeof openTaskStore> | undefined;
  let storeIssue: Error | undefined;
  let sidebar = emptySidebar;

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
      sidebar = store.loadSidebar();
      for (const loaded of store.load()) {
        const task: Entry = { ...loaded, restored: true, events: loaded.events.slice(-eventLimit) };
        tasks.set(task.record.id, task);
        if (isActive(task.record.status)) {
          task.conversation = recoverUnfinishedConversation(task, store.unfinishedTranscript(task.record.id));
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
  function persistProjects() {
    if (!projectsFile) return projectWrites;
    projectWrites = projectWrites.then(async () => {
      try {
        await mkdir(dirname(projectsFile), { recursive: true });
        const temporary = `${projectsFile}.tmp`;
        await writeFile(temporary, `${JSON.stringify({ version: 1, projects: [...projects.keys()] }, null, 2)}\n`, 'utf8');
        await rename(temporary, projectsFile);
      } catch {
        // 绑定关系在内存里仍然有效，这里不打断当前操作。
      }
    });
    return projectWrites;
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
      const item = sidebar.conversations[task.record.id];
      if (occupiedTaskIds.has(task.record.id) || isActive(task.record.status) || !task.project.dir
          || task.previousProjects?.some(result => !result.project.dir) || item?.pinned || item?.archived) continue;
      if (++settled > historyLimit) expired.push(task.record.id);
    }
    if (!expired.length) return;
    return removeTasks(expired);
  }

  function removeTasks(ids: string[]) {
    const conversations = { ...sidebar.conversations };
    for (const id of ids) delete conversations[id];
    const layout = { ...sidebar, conversations };
    let deleted = new Set<string>();
    writeStore(opened => { deleted = new Set(opened.prune(ids, layout)); });
    if (storeIssue) return;
    sidebar = layout;
    const removals: Promise<void>[] = [];
    for (const id of ids) {
      const task = tasks.get(id);
      tasks.delete(id);
      if (journals && task && deleted.has(id)) {
        for (const result of [task, ...(task.previousProjects ?? [])]) {
          if (typeof result.journalKey === 'string') {
            removals.push(journals.remove({ ...result, record: task.record }, result.journalKey));
          }
        }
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

  function saveTaskImages(task: Entry, images: ChatImages, ...events: TaskEvent[]) {
    if (!store && Object.keys(images).length) task.images = { ...task.images, ...images };
    writeStore(opened => opened.save(task, events, undefined, { add: images }));
  }

  function getImages(task: Entry, ids: readonly string[]): ChatImages {
    return store?.images(task.record.id, ids)
      ?? Object.fromEntries(ids.flatMap(id => task.images?.[id] ? [[id, task.images[id]]] : []));
  }

  function appendEvent<K extends keyof TaskEventData>(task: Entry, type: K, data: TaskEventData[K]) {
    const at = new Date().toISOString();
    const event = { taskId: task.record.id, seq: ++task.lastSeq, at, type, data } as TaskEvent;
    if (task.events.length === eventLimit) task.events.shift();
    task.events.push(event);
    if (!store && isTranscriptEvent(event)) (task.transcript ??= []).push(event);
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

  function finish(task: Entry, terminal: Terminal, greeting?: string) {
    const reply = greeting ? appendEvent(task, 'text_delta', { text: greeting }) : undefined;
    const status = setStatus(task, terminal.status);
    task.queuedModel = undefined;
    task.queuedPrompt = undefined;
    task.queuedImageIds = undefined;
    task.queuedPlanOnly = undefined;
    task.queuedMaxContextBytes = undefined;
    const end = appendEvent(task, 'terminal', terminal);
    if (task.project.dir) {
      task.projectTerminalSeq = reply ? task.projectTerminalSeq ?? null : end.seq;
      task.resultRevision++;
    }
    if (reply) saveTask(task, reply, status, end);
    else saveTask(task, status, end);
  }

  async function executeChat(task: Entry, model: ModelAdapter, input: ConversationTurn, maxContextBytes?: number) {
    const controller = new AbortController();
    task.session = { cancel: () => controller.abort() };
    const conversation = [...reconstructConversation(task)];
    let outgoing = [input];
    let partial = '';
    let terminal: Terminal = { status: 'completed' };
    const pending = () => task.record.pendingInstructions ?? [];
    try {
      while (true) {
        if (task.stopRequested) controller.abort();
        controller.signal.throwIfAborted();
        const waiting = pending();
        const instructions = waiting.map(({ text, imageIds }) => userTurn(text, imageIds));
        const userMessages = [...outgoing, ...instructions];
        const messages = chatRequest(conversation, userMessages, maxContextBytes);
        if (waiting.length) {
          task.record.pendingInstructions = undefined;
          const events = waiting.map(({ text, imageIds }) => appendEvent(task, 'user_message', userMessage(text, imageIds)));
          writeStore(opened => opened.save(task, events));
          requireTaskStorage();
        }
        conversation.push(...outgoing, ...instructions);
        outgoing = [];
        await streamChat(model, messages, {
          signal: controller.signal, maxContextBytes, userMessages: userMessages.length,
          hasPending: () => pending().length > 0,
          emit: event => {
            if (event.type === 'text_delta') partial += event.data.text;
            saveTask(task, appendEvent(task, event.type, event.data));
            requireTaskStorage();
          },
        });
        controller.signal.throwIfAborted();
        if (partial.trim()) conversation.push({ role: 'assistant', content: clipSummary(partial, maxAssistantSummaryChars) });
        partial = '';
        if (!pending().length) break;
      }
    } catch (error) {
      conversation.push(...outgoing);
      if (partial.trim()) conversation.push({ role: 'assistant', content: clipSummary(partial, maxAssistantSummaryChars) });
      terminal = controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')
        ? { status: 'cancelled' } : { status: 'failed', error: error instanceof Error ? error.message : String(error) };
    } finally {
      task.session = undefined;
      task.conversation = retainConversation(conversation);
      finish(task, terminal);
    }
  }

  async function execute(task: Entry, activeModel: ModelAdapter, input: ConversationTurn, planOnly?: boolean, maxContextBytes?: number) {
    const priorMessages = reconstructConversation(task);
    const appliedInstructions: ConversationTurn[] = [];
    const remember = (assistant: string) => retainConversation([
      ...priorMessages,
      input,
      ...appliedInstructions,
      { role: 'assistant', content: assistant },
    ]);
    try {
      const workspace = await openProject(task.project);
      let checks;
      if (checkFile && !planOnly) {
        const { rel, abs } = await workspace.resolve(checkFile);
        if (!/\.(?:js|cjs|mjs)$/i.test(rel)) throw new Error('XINGZHOU_DESKTOP_CHECK_JS 必须指向项目内的 JavaScript 文件。');
        await workspace.assertRealContained(abs, rel);
        checks = [{ name: `JavaScript 语法检查 · ${rel}`, command: 'node', args: ['--check', '--', rel] }];
      }
      if (task.stopRequested) {
        finish(task, { status: 'cancelled' });
        return;
      }

      let persistentJournal: FileJournal | undefined;
      if (journals) {
        if (typeof task.journalKey === 'string') {
          persistentJournal = await journals.open(task, task.journalKey);
        } else {
          const backup = await journals.create(task);
          task.journalKey = backup.key;
          persistentJournal = backup.journal;
          saveTask(task);
          requireTaskStorage();
        }
      }
      if (task.stopRequested) {
        finish(task, { status: 'cancelled' });
        return;
      }

      let terminal: Terminal | undefined;
      const session = startTask({
        journal: persistentJournal,
        taskId: task.record.id,
        projectDir: workspace.root,
        prompt: input.content,
        promptImageIds: input.imageIds,
        priorMessages,
        steering: {
          pending: () => task.record.pendingInstructions,
          apply(instructions) {
            task.record.pendingInstructions = undefined;
            const events = instructions.map(({ text, imageIds }) => {
              appliedInstructions.push(userTurn(text, imageIds));
              return appendEvent(task, 'user_message', userMessage(text, imageIds));
            });
            saveTask(task, ...events);
            requireTaskStorage();
          },
        },
        planOnly,
        model: activeModel,
        readOnlyTools: [webSearchTool],
        authorization,
        limits: { maxTaskTokens, ...(maxContextBytes ? { maxContextBytes } : {}) },
        checks,
        retainEvents: false,
        onEvent(event) {
          if (event.type === 'terminal') terminal = event.data;
          else if (event.type !== 'status' && !storeIssue) {
            saveTask(task, appendEvent(task, event.type, event.data));
          }
        },
      });
      task.session = session;
      const result = await session.done;
      const finalTerminal: Terminal = terminal ?? { status: 'failed', error: '引擎没有返回任务结束事件。' };
      task.files = mergeDiffs(task.files, result.diff);
      if (result.diff.length) task.resultRevision++;
      if (!persistentJournal) {
        task.undo = { previewUndo: result.previewUndo, undoDetailed: result.undoDetailed };
      }
      task.conversation = remember(summarizeAssistantTurn(result, finalTerminal));
      finish(task, finalTerminal);
    } catch (error) {
      const errorText = error instanceof Error ? error.message : String(error);
      const finalTerminal: Terminal = task.stopRequested
        ? { status: 'cancelled' }
        : { status: 'failed', error: errorText };
      task.conversation = remember(`本轮未完成：${finalTerminal.status === 'cancelled' ? '任务已取消' : errorText}`);
      finish(task, finalTerminal);
    } finally {
      task.session = undefined;
    }
  }

  function sameDirectory(left: Project, right: Project) {
    return left.directoryKey === right.directoryKey || (!!left.dir && left.dir === right.dir);
  }

  function containsDirectory(parent: string, child: string) {
    const path = relative(parent, child);
    return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
  }

  function directoriesOverlap(left: Project, right: Project) {
    return sameDirectory(left, right) || (!!left.dir && !!right.dir
      && (containsDirectory(left.dir, right.dir) || containsDirectory(right.dir, left.dir)));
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
      const turnPrompt = task.queuedPrompt ?? task.record.prompt;
      const input = userTurn(turnPrompt, task.queuedImageIds);
      const planOnly = task.queuedPlanOnly;
      const maxContextBytes = task.queuedMaxContextBytes;
      const greeting = !input.imageIds?.length && !task.record.pendingInstructions?.length && greetingReply(turnPrompt);
      if (greeting) {
        task.conversation = retainConversation([
          ...reconstructConversation(task), input, { role: 'assistant', content: greeting },
        ]);
        finish(task, { status: 'completed' }, greeting);
        if (storeIssue) return;
        void trimHistory();
        continue;
      }
      // 已经排队的任务优先于后到的重叠任务，避免父目录一直被新子任务占住。
      if (directoryBusy(task.project) || waiting.some(project => directoriesOverlap(project, task.project))) {
        waiting.push(task.project);
        continue;
      }
      saveTask(task, setStatus(task, 'running'));
      if (storeIssue) return;
      task.queuedModel = undefined;
      task.queuedPrompt = undefined;
      task.queuedImageIds = undefined;
      task.queuedPlanOnly = undefined;
      task.queuedMaxContextBytes = undefined;
      const attachedModel = withChatImages(model, ids => getImages(task, ids));
      const run = task.record.kind === 'chat'
        ? () => executeChat(task, attachedModel, input, maxContextBytes)
        : () => execute(task, attachedModel, input, planOnly, maxContextBytes);
      void occupy(task.project, true, run, task.record.id);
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

  function startConversation(prompt: string, workspace?: { dir: string; planOnly?: boolean }, maxContextBytes?: number, images?: string[]) {
    if (closing) throw new Error('桌面端正在退出。');
    requireTaskStorage();
    if (workspace && commandIssue) throw new Error(commandIssue);
    const model = modelSettings.active();
    if (!model) throw new Error(modelSettings.status().modelIssue ?? '模型未配置。');
    const project = workspace && projects.get(workspace.dir);
    if (workspace && !project) throw new Error('请先选择项目目录。');
    const attachments = readChatImages(images);
    const imageIds = Object.keys(attachments);
    if (typeof prompt !== 'string' || (!prompt.trim() && !imageIds.length)) throw new Error('请填写消息或添加图片。');
    const id = `task_${randomUUID()}`;
    const now = new Date().toISOString();
    const trimmed = prompt.trim();
    const record: TaskRecord = {
      id, kind: project ? undefined : 'chat', projectDir: project?.dir ?? '', prompt: trimmed,
      ...(imageIds.length ? { promptImageIds: imageIds } : {}),
      status: 'queued', workspaceDir: project?.dir ?? '', createdAt: now, updatedAt: now,
    };
    const task: Entry = {
      project: project ?? noProject(id), record, queuedModel: model,
      queuedPrompt: trimmed, queuedImageIds: imageIds, queuedPlanOnly: workspace?.planOnly === true,
      queuedMaxContextBytes: sanitizeContextBytes(maxContextBytes),
      conversation: [], events: [], lastSeq: 0, files: [], resultRevision: 0,
    };
    tasks.set(id, task);
    saveTaskImages(task, attachments, setStatus(task, 'queued'));
    dispatch();
    requireTaskStorage();
    return { task: record };
  }

  const operations: DesktopTasks = {
    async startChat({ prompt, maxContextBytes, images }) {
      return startConversation(prompt, undefined, maxContextBytes, images);
    },
    async startTask({ projectDir, prompt, planOnly, maxContextBytes, images }) {
      return startConversation(prompt, { dir: projectDir, planOnly }, maxContextBytes, images);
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
    async getTranscript({ taskId, afterSeq, limit = 100 }) {
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isSafeInteger(limit) || limit < 1) {
        throw new Error('对话分页参数无效。');
      }
      const task = find(taskId);
      const pageSize = Math.min(limit, 200);
      const batch = store?.transcript(taskId, afterSeq, pageSize + 1)
        ?? (task.transcript ?? []).filter(event => event.seq > afterSeq).slice(0, pageSize + 1);
      const events = batch.slice(0, pageSize);
      return {
        events, nextSeq: events.at(-1)?.seq ?? afterSeq, hasMore: batch.length > pageSize,
        legacyTruncated: task.legacyTranscriptTruncated,
        legacySummary: afterSeq === 0 ? task.legacyConversation ?? undefined : undefined,
      };
    },
    async getDiff({ taskId }) {
      const { project, files, latestCheck, resultRevision, projectTerminalSeq } = find(taskId);
      return { files, checks: latestCheck ? [latestCheck] : [], resultRevision, projectDir: project.dir, projectTerminalSeq };
    },
    async cancelTask({ taskId }) {
      const task = find(taskId);
      const cleanup = cancel(task);
      dispatch();
      await cleanup;
      requireTaskStorage();
      return { task: task.record };
    },
    async replyToTask({ taskId, message, planOnly, expectedProjectDir, maxContextBytes, images }) {
      if (closing) throw new Error('桌面端正在退出。');
      requireTaskStorage();
      const task = find(taskId);
      const attachments = readChatImages(images);
      const imageIds = Object.keys(attachments);
      if (typeof message !== 'string' || (!message.trim() && !imageIds.length)) throw new Error('请填写追问指令或添加图片。');
      if (expectedProjectDir !== undefined && expectedProjectDir !== task.project.dir) {
        throw new Error('会话的项目已切换，请确认当前项目后重新发送。');
      }
      const bound = projects.get(task.project.dir);
      if (task.record.kind !== 'chat' && (!bound || bound.directoryKey !== task.project.directoryKey)) {
        throw new Error('项目已解绑或目录已更换，无法继续此任务。');
      }
      const text = message.trim();
      const pending = task.record.pendingInstructions ?? [];
      const instruction = { id: randomUUID(), ...userMessage(text, imageIds) };
      if (isActive(task.record.status)) {
        task.record.pendingInstructions = [...pending, instruction];
        task.record.updatedAt = new Date().toISOString();
        saveTaskImages(task, attachments);
        requireTaskStorage();
        return { task: task.record };
      }

      if (task.record.kind !== 'chat' && commandIssue) throw new Error(commandIssue);
      const model = modelSettings.active();
      if (!model) throw new Error(modelSettings.status().modelIssue ?? '模型未配置。');
      if ([...occupied.values()].some(item => item.taskId === taskId)) throw new Error('该任务尚未释放项目目录，请稍后再试。');
      task.conversation = reconstructConversation(task);
      task.stopRequested = false;
      task.queuedModel = model;
      const [first, ...remaining] = pending;
      task.queuedPrompt = first?.text ?? text;
      task.queuedImageIds = first ? first.imageIds : imageIds;
      task.record.pendingInstructions = first ? [...remaining, instruction] : undefined;
      task.queuedPlanOnly = planOnly === true;
      task.queuedMaxContextBytes = sanitizeContextBytes(maxContextBytes);
      task.undoOutcome = undefined;
      const userEvent = appendEvent(task, 'user_message', userMessage(task.queuedPrompt, task.queuedImageIds));
      const statusEvent = setStatus(task, 'queued');
      saveTaskImages(task, attachments, userEvent, statusEvent);
      dispatch();
      requireTaskStorage();
      return { task: task.record };
    },
    async updatePendingInstruction({ taskId, instructionId, text }) {
      if (closing) throw new Error('桌面端正在退出。');
      const task = find(taskId);
      const pending = task.record.pendingInstructions;
      const target = pending?.find(instruction => instruction.id === instructionId);
      if (!pending || !target) throw new Error('这条指令已发送或已移除。');
      if (text !== undefined && (typeof text !== 'string' || (!text.trim() && !target.imageIds?.length))) throw new Error('请填写补充指令。');
      const next: PendingInstruction[] = [];
      for (const instruction of pending) {
        if (instruction.id !== instructionId) next.push(instruction);
        else if (text !== undefined) next.push({ ...instruction, text: text.trim() });
      }
      task.record.pendingInstructions = next.length ? next : undefined;
      task.record.updatedAt = new Date().toISOString();
      saveTask(task);
      requireTaskStorage();
      return { task: task.record };
    },
    async previewUndo({ taskId }) {
      const task = find(taskId);
      if (task.record.kind === 'chat') return unavailable('请先选择要审查的项目。');
      if (directoryBusy(task.project, sameDirectory)) return unavailable('该项目正在运行任务或写入文件，请稍后重试。');
      const resultRevision = task.resultRevision;
      const access = await undoAccess(task);
      const result = 'kind' in access ? access : await preview(access);
      if (task.resultRevision !== resultRevision) return unavailable('会话的项目或改动已更新，请重新预览。');
      return result.kind === 'ready' ? { ...result, resultRevision } : result;
    },
    async undoTask({ taskId, expectedResultRevision }) {
      const task = find(taskId);
      if (expectedResultRevision !== undefined && expectedResultRevision !== task.resultRevision) {
        return { taskId, undone: false };
      }
      if (task.record.kind === 'chat' || closing || isActive(task.record.status) || directoryBusy(task.project) || queuedOverlap(task.project)) return { taskId, undone: false };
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

  async function setConversationProject({ taskId, projectDir }: Parameters<DesktopBridge['setConversationProject']>[0]) {
    const task = find(taskId);
    const project = projectDir === null ? noProject(taskId) : boundProject(projectDir);
    if (project.dir && (project.dir !== task.project.dir || project.directoryKey !== task.project.directoryKey)) {
      await projectWorkspace(project);
      if (projects.get(project.dir)?.directoryKey !== project.directoryKey) throw new Error('项目目录已变更，请重新选择。');
    }
    if (closing) throw new Error('桌面端正在退出。');
    if (find(taskId) !== task) throw new Error('会话已更新，请重试。');
    if (project.dir === task.project.dir && project.directoryKey === task.project.directoryKey) return { task: task.record };
    if (isActive(task.record.status) || [...occupied.values()].some(item => item.taskId === taskId)) {
      throw new Error('请在当前回复或撤销操作结束后切换项目。');
    }

    const previousProjects = [...(task.previousProjects ?? [])];
    const previousIndex = previousProjects.findIndex(result =>
      result.project.dir === project.dir && result.project.directoryKey === project.directoryKey);
    const [next] = previousIndex < 0 ? [] : previousProjects.splice(previousIndex, 1);
    const { files, latestCheck, journalId, journalKey, projectTerminalSeq, undo, undoOutcome } = task;
    const saved: SavedProjectResult = {
      project: task.project, files, latestCheck, journalId, journalKey,
      projectTerminalSeq: projectTerminalSeq === undefined && task.project.dir ? task.lastSeq : projectTerminalSeq,
      pendingInstructions: task.record.pendingInstructions,
    };
    previousProjects.push(saved);
    const previousUndos = new Map(task.previousUndos);
    if (undo || undoOutcome) previousUndos.set(task.project, { undo, undoOutcome });
    const nextUndo = next && previousUndos.get(next.project);
    if (next) previousUndos.delete(next.project);

    const changed: Entry = {
      ...task, project: next?.project ?? project, files: next?.files ?? [], latestCheck: next?.latestCheck,
      journalId: next ? next.journalId : project.dir ? `task_${randomUUID()}` : undefined, journalKey: next?.journalKey,
      projectTerminalSeq: next?.projectTerminalSeq ?? null, previousProjects, previousUndos,
      undo: nextUndo?.undo, undoOutcome: nextUndo?.undoOutcome, resultRevision: task.resultRevision + 1,
      record: {
        ...task.record, projectDir: project.dir, workspaceDir: project.dir, kind: project.dir ? undefined : 'chat',
        pendingInstructions: next?.pendingInstructions, updatedAt: new Date().toISOString(),
      },
    };
    saveTask(changed);
    requireTaskStorage();
    Object.assign(task, changed);
    return { task: task.record };
  }

  function checkSidebarTarget(target: SidebarTarget) {
    if (target.kind === 'project') boundProject(target.id);
    else if (target.kind === 'conversation') find(target.id);
    else throw new Error('侧栏项目类型无效。');
  }

  function sidebarName(name: string) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 || /[\r\n]/.test(name)) {
      throw new Error('请输入 1–100 字的名称。');
    }
    return name.trim();
  }

  function saveSidebar(layout: SidebarLayout) {
    if (closing) throw new Error('桌面端正在退出。');
    requireTaskStorage();
    writeStore(opened => opened.saveSidebar(layout));
    requireTaskStorage();
    sidebar = layout;
    return sidebar;
  }

  function placeSidebarItem(layout: SidebarLayout, target: SidebarTarget, changes: SidebarItem): SidebarLayout {
    const group = target.kind === 'project' ? 'projects' : 'conversations';
    return { ...layout, [group]: { ...layout[group], [target.id]: { ...layout[group][target.id], ...changes } } };
  }

  function readTranscript(task: Entry) {
    return store?.transcript(task.record.id, 0, -1) ?? task.transcript ?? [];
  }

  function displayName(task: Entry) {
    return sidebar.conversations[task.record.id]?.name ?? (task.record.prompt.split('\n')[0].slice(0, 100) || '图片');
  }

  function projectList() {
    return [...projects.values()].map(({ name, dir }) => ({ name, dir }));
  }

  return {
    operations,
    async getChatImages({ taskId, ids }: Parameters<DesktopBridge['getChatImages']>[0]) {
      if (!Array.isArray(ids) || ids.length > maxChatImages || ids.some(id => typeof id !== 'string' || id.length > 64)) {
        throw new Error('图片引用无效。');
      }
      return getImages(find(taskId), ids);
    },
    async getSidebar(): ReturnType<DesktopBridge['getSidebar']> {
      requireTaskStorage();
      return { layout: sidebar, projects: projectList() };
    },
    async updateSidebarItem({ kind, id, changes }: Parameters<DesktopBridge['updateSidebarItem']>[0]) {
      const target = { kind, id };
      checkSidebarTarget(target);
      const update: SidebarItem = {};
      if (changes.name !== undefined) update.name = sidebarName(changes.name);
      if (typeof changes.pinned === 'boolean') update.pinned = changes.pinned;
      if (kind === 'conversation') {
        if (typeof changes.unread === 'boolean') update.unread = changes.unread;
        if (typeof changes.archived === 'boolean') update.archived = changes.archived;
      }
      if (changes.sectionId !== undefined) {
        if (changes.sectionId !== null && !sidebar.sections.some(section => section.id === changes.sectionId)) throw new Error('分区不存在。');
        update.sectionId = changes.sectionId;
      }
      return saveSidebar(placeSidebarItem(sidebar, target, update));
    },
    async createSidebarSection({ kind, id, name }: Parameters<DesktopBridge['createSidebarSection']>[0]) {
      const target = { kind, id };
      checkSidebarTarget(target);
      const title = sidebarName(name);
      if (sidebar.sections.some(section => section.name === title)) throw new Error('已经有同名分区。');
      const section = { id: randomUUID(), name: title };
      const layout = { ...sidebar, sections: [...sidebar.sections, section] };
      return saveSidebar(placeSidebarItem(layout, target, { sectionId: section.id }));
    },
    async archiveProjectChats({ dir }: { dir: string }) {
      boundProject(dir);
      const conversations = { ...sidebar.conversations };
      for (const task of tasks.values()) {
        if (task.record.projectDir === dir) conversations[task.record.id] = { ...conversations[task.record.id], archived: true };
      }
      return saveSidebar({ ...sidebar, conversations });
    },
    async forkConversation({ taskId }: { taskId: string }) {
      if (closing) throw new Error('桌面端正在退出。');
      const source = find(taskId);
      const id = `task_${randomUUID()}`;
      const now = new Date().toISOString();
      const record: TaskRecord = {
        ...source.record, id, status: 'completed', pendingInstructions: undefined, createdAt: now, updatedAt: now,
      };
      const transcript = readTranscript(source);
      const lastTerminal = [...transcript].reverse().find(event => event.type === 'terminal')?.seq ?? 0;
      const conversation = isActive(source.record.status)
        ? recoverUnfinishedConversation(source, transcript.filter(event => event.seq > lastTerminal))
        : reconstructConversation(source);
      const task: Entry = {
        project: record.kind === 'chat' ? { ...source.project, directoryKey: id } : source.project,
        record, conversation, events: [], lastSeq: 0, files: [], resultRevision: 0,
        images: source.images,
        legacyTranscriptTruncated: source.legacyTranscriptTruncated, legacyConversation: source.legacyConversation,
      };
      const events: TaskEvent[] = transcript.map(event => appendEvent(task, event.type, event.data));
      events.push(setStatus(task, 'completed'), appendEvent(task, 'terminal', { status: 'completed' }));
      const layout = placeSidebarItem(sidebar, { kind: 'conversation', id }, {
        name: `${displayName(source).slice(0, 96)}（分支）`, sectionId: sidebar.conversations[taskId]?.sectionId,
      });
      writeStore(opened => opened.save(task, events, layout, { copyFrom: taskId }));
      requireTaskStorage();
      sidebar = layout;
      tasks.set(id, task);
      await trimHistory();
      return { task: record };
    },
    async deleteConversation({ taskId }: { taskId: string }) {
      if (closing) throw new Error('桌面端正在退出。');
      const task = find(taskId);
      if (isActive(task.record.status) || [...occupied.values()].some(item => item.taskId === taskId)) {
        throw new Error('会话仍在运行，请先停止并等待任务结算。');
      }
      await removeTasks([taskId]);
      requireTaskStorage();
    },
    conversationTitle(taskId: string) {
      return displayName(find(taskId));
    },
    conversationMarkdown(taskId: string) {
      const task = find(taskId);
      const userEntry = (text: string, imageIds?: string[]) => [
        '## 用户', text, imageIds?.length ? `（${imageIds.length} 张图片）` : '',
      ].filter(Boolean).join('\n\n');
      const parts = [`# ${displayName(task)}`, userEntry(task.record.prompt, task.record.promptImageIds)];
      if (task.legacyConversation?.length) {
        const summary = cleanConversation(task.legacyConversation).map(turn => `**${turn.role === 'user' ? '用户' : '助手'}**\n\n${turn.content}`);
        parts.push(`## 升级前保留的对话摘要\n\n${summary.join('\n\n')}`);
      }
      let assistant = '';
      const flushAssistant = () => {
        const text = visibleAssistantText(assistant);
        if (text.trim()) parts.push(`## 助手\n\n${text}`);
        assistant = '';
      };
      for (const event of readTranscript(task)) {
        if (event.type === 'text_delta') assistant += event.data.text;
        else {
          flushAssistant();
          if (event.type === 'user_message') parts.push(userEntry(event.data.text, event.data.imageIds));
        }
      }
      flushAssistant();
      return `${parts.join('\n\n')}\n`;
    },
    async revealableProject(dir: string) {
      return (await projectWorkspace(boundProject(dir))).root;
    },
    async getSettings(): ReturnType<DesktopBridge['getSettings']> {
      return {
        concurrency, ...modelSettings.status(), commandIssue, allowAnyCommand,
        allowedCommands: [...authorization.allowedCommands], projects: projectList(),
      };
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
    async getContextBaseline(request: ContextBaselineRequest = {}): Promise<ContextBaseline> {
      const planOnly = request?.planOnly === true;
      if (!request?.projectDir) {
        return {
          mode: 'chat',
          systemPromptBytes: Buffer.byteLength(JSON.stringify(chatSystemMessage)),
          projectRulesBytes: 0,
          projectRulesFile: null,
          toolSchemasBytes: Buffer.byteLength(JSON.stringify([webSearchSpec])),
          toolCount: 1,
          planOnly: false,
        };
      }
      const tools = createTools({ planOnly, readOnlyTools: [webSearchTool] });
      const specs = toolSpecs(tools);
      const toolSchemasBytes = Buffer.byteLength(JSON.stringify(specs));
      const bound = projects.get(request.projectDir);
      let projectInstructions: Awaited<ReturnType<typeof loadProjectInstructions>> = null;
      let rootDir = request.projectDir;
      if (bound) {
        try {
          const workspace = await openProject(bound);
          rootDir = workspace.root;
          projectInstructions = await loadProjectInstructions(workspace);
        } catch {
          // 项目目录暂时不可读时仍返回基础提示词与工具定义大小
        }
      }
      const basePrompt = buildSystemPrompt(tools, rootDir, null);
      const planSuffix = planOnly
        ? '\n\n本轮为只读计划。先调查相关文件，再给出实施步骤和验收办法。不要声称已写入文件或已运行检查。'
        : '';
      const fullPrompt = buildSystemPrompt(tools, rootDir, projectInstructions) + planSuffix;
      const baseBytes = Buffer.byteLength(JSON.stringify({ role: 'system', content: basePrompt + planSuffix }));
      const fullBytes = Buffer.byteLength(JSON.stringify({ role: 'system', content: fullPrompt }));
      return {
        mode: 'project',
        systemPromptBytes: baseBytes,
        projectRulesBytes: Math.max(0, fullBytes - baseBytes),
        projectRulesFile: projectInstructions?.file ?? null,
        toolSchemasBytes,
        toolCount: tools.length,
        planOnly,
      };
    },
    hasProject(dir: string) {
      return projects.has(dir);
    },
    loadProjects,
    loadTasks,
    setConversationProject,
    async shutdown() {
      closing = true;
      for (const task of tasks.values()) cancel(task);
      await Promise.allSettled([...occupied.values()].map(({ done }) => done));
      await projectWrites;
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
