import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import type { DiffFile, TaskEvent, TaskRecord, TaskStatus } from '@xingzhou/protocol';
import { demoConcurrency, demoProjects, desktopTaskEventLimit, desktopTaskHistoryLimit, isActive, type DesktopBridge, type DesktopProject, type TaskCheckEvent, type UndoPreview } from '../shared/desktop';
import { ModelSettingsDialog } from './ModelSettingsDialog';
import { ModelSwitcher } from './ModelSwitcher';
import { TaskBoard } from './board/TaskBoard';
import { ProjectFiles } from './files/ProjectFiles';
import { clip, errorText, time } from './format';
import { Diff, DiscardPrompt, UndoDialog } from './ui';
import './style.css';

declare global { interface Window { desktopTasks: DesktopBridge } }

const api = window.desktopTasks;

const labels: Record<TaskStatus, string> = {
  queued: '排队', running: '运行', waiting_input: '待答复',
  completed: '完成', failed: '失败', cancelled: '已停止', interrupted: '中断',
};

function Status({ status }: { status: TaskStatus }) {
  return <span className={`status ${status}`}><i />{labels[status]}</span>;
}

const icons = {
  new: <><rect x="3" y="3" width="14" height="14" rx="4" /><path d="M7.6 12.4l4.3-4.3a1.4 1.4 0 0 1 2 2l-4.3 4.3-2.3.5z" /></>,
  chevron: <path d="M6 8l4 4 4-4" />,
  filter: <path d="M3.5 6h13M3.5 10h9M3.5 14h5" />,
  search: <><circle cx="9" cy="9" r="5.2" /><path d="M13 13l3.6 3.6" /></>,
  folder: <path d="M2.8 6a2 2 0 0 1 2-2h2.7l1.7 1.9h6a2 2 0 0 1 2 2v6.1a2 2 0 0 1-2 2H4.8a2 2 0 0 1-2-2z" />,
  folderPlus: <><path d="M2.8 6a2 2 0 0 1 2-2h2.7l1.7 1.9h6a2 2 0 0 1 2 2v6.1a2 2 0 0 1-2 2H4.8a2 2 0 0 1-2-2z" /><path d="M10 8.6v4.4M7.8 10.8h4.4" /></>,
  settings: <><circle cx="10" cy="10" r="2.6" /><path d="M10 3.2v1.6M10 15.2v1.6M3.2 10h1.6M15.2 10h1.6M5.2 5.2l1.1 1.1M13.7 13.7l1.1 1.1M14.8 5.2l-1.1 1.1M6.3 13.7l-1.1 1.1" /></>,
};

function Icon({ name }: { name: keyof typeof icons }) {
  return <svg className="ico" viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{icons[name]}</svg>;
}

type Step = { key: number; tool?: string; text: string; state?: 'ok' | 'bad' };
type Block =
  | { kind: 'text'; key: number; text: string }
  | { kind: 'steps'; key: number; steps: Step[] }
  | { kind: 'error'; key: number; text: string };

function buildBlocks(events: TaskEvent[]): Block[] {
  const blocks: Block[] = [];
  const toolSteps = new Map<string, Step>();
  for (const event of events) {
    const last = blocks.at(-1);
    if (event.type === 'text_delta') {
      if (last?.kind === 'text') last.text += event.data.text;
      else blocks.push({ kind: 'text', key: event.seq, text: event.data.text });
      continue;
    }
    if (event.type === 'terminal') {
      if (event.data.error) blocks.push({ kind: 'error', key: event.seq, text: event.data.error });
      continue;
    }
    if (event.type === 'status') continue;
    let current = blocks.at(-1);
    if (current?.kind !== 'steps') {
      current = { kind: 'steps', key: event.seq, steps: [] };
      blocks.push(current);
    }
    const list = current.steps;
    if (event.type === 'tool_started') {
      const input = event.data.input === undefined ? '' : clip(JSON.stringify(event.data.input), 90);
      const step: Step = { key: event.seq, tool: event.data.tool, text: input };
      toolSteps.set(event.data.toolCallId, step);
      list.push(step);
    } else if (event.type === 'tool_result') {
      const step = toolSteps.get(event.data.toolCallId);
      const output = event.data.error ?? (event.data.output === undefined ? '' : clip(JSON.stringify(event.data.output), 90));
      if (step) { step.state = event.data.error ? 'bad' : 'ok'; step.text = output || step.text; }
      else list.push({ key: event.seq, text: output || '工具执行完成', state: event.data.error ? 'bad' : 'ok' });
    } else if (event.type === 'file_changed') {
      list.push({ key: event.seq, tool: { added: '新增', modified: '修改', deleted: '删除' }[event.data.change], text: event.data.path });
    } else if (event.type === 'check_result') {
      list.push({ key: event.seq, tool: event.data.name, text: event.data.detail ?? (event.data.passed ? '通过' : '失败'), state: event.data.passed ? 'ok' : 'bad' });
    } else if (event.type === 'usage') {
      const tokens = (event.data.inputTokens ?? 0) + (event.data.outputTokens ?? 0);
      list.push({ key: event.seq, tool: '用量', text: `${tokens} tokens${event.data.costUsd ? ` · $${event.data.costUsd.toFixed(4)}` : ''}` });
    }
  }
  return blocks;
}

function logDetail(event: TaskEvent) {
  if (event.type === 'tool_result') {
    if (event.data.error) return clip(event.data.error, 600);
    const output = event.data.output;
    if (output && typeof output === 'object' && 'command' in output && 'summary' in output
      && typeof output.summary === 'string') {
      return clip(output.summary, 6_000) + ('truncated' in output && output.truncated ? '\n命令输出已截断。' : '');
    }
  }
  return clip(JSON.stringify(event.data), 160);
}

function Steps({ steps }: { steps: Step[] }) {
  const failed = steps.filter(step => step.state === 'bad').length;
  return <details className="steps">
    <summary><span>工具过程</span><small>{steps.length} 步{failed > 0 && ` · ${failed} 处失败`}</small></summary>
    <ol>
      {steps.map(step => <li key={step.key} className={step.state ?? ''}>
        <i aria-hidden="true">{step.state === 'ok' ? '✓' : step.state === 'bad' ? '✕' : '·'}</i>
        {step.tool && <code>{step.tool}</code>}
        <span>{step.text}</span>
      </li>)}
    </ol>
  </details>;
}

function Conversation({ task, events }: { task: TaskRecord; events: TaskEvent[] }) {
  const end = useRef<HTMLDivElement>(null);
  const blocks = useMemo(() => buildBlocks(events), [events]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [blocks.length, task.id]);
  return <div className="thread">
    <div className="bubble user">{task.prompt}</div>
    {blocks.map(block => block.kind === 'text'
      ? <p key={block.key} className="bubble assistant">{block.text}</p>
      : block.kind === 'error'
        ? <p key={block.key} className="bubble error" role="alert">{block.text}</p>
        : <Steps key={block.key} steps={block.steps} />)}
    {task.status === 'completed' && <p className="bubble assistant done">已完成。结果见右侧。</p>}
    <div ref={end} />
  </div>;
}

const tabs = ['改动', '检查', '日志'] as const;

type TaskDetail = {
  id: string;
  events: TaskEvent[];
  files: DiffFile[];
  checks?: TaskCheckEvent[];
  firstAvailableSeq: number;
};

const emptyEvents: TaskEvent[] = [];
const emptyFiles: DiffFile[] = [];
const expiredTaskMessage = '所选任务已超出历史保留范围，无法查看详情或撤销。';

function retainedTasks(tasks: TaskRecord[]) {
  let settledDemo = 0;
  // 真实任务已由主进程裁剪，仍在撤销中的终态任务也需要留在列表中。
  return tasks.filter(task => isActive(task.status) || !demoProjects.some(project => project.dir === task.projectDir)
    || ++settledDemo <= desktopTaskHistoryLimit);
}

function Review({ events, files, checks: savedChecks, firstAvailableSeq }: Omit<TaskDetail, 'id'>) {
  const [tab, setTab] = useState<typeof tabs[number]>('改动');
  const checks = useMemo(() => savedChecks ?? events.filter(event => event.type === 'check_result'), [savedChecks, events]);
  const counts = { 改动: files.length, 检查: checks.length, 日志: events.length };
  return <>
    <div className="tabs" aria-label="结果视图">
      {tabs.map(label => <button key={label} aria-pressed={label === tab} onClick={() => setTab(label)}>
        {label}<small>{counts[label]}</small>
      </button>)}
    </div>
    <div className="tab-body">
      {tab === '改动' && <Diff files={files} empty="这个任务没有文件改动。" />}
      {tab === '检查' && (checks.length ? <ul className="checks">{checks.map(event =>
        <li key={event.seq}><i className={event.data.passed ? 'ok' : 'bad'} aria-hidden="true">{event.data.passed ? '✓' : '✕'}</i>
          <div><strong>{event.data.name}</strong><span>{event.data.passed ? '通过' : '失败'}</span>
            {event.data.detail && <p>{event.data.detail}</p>}</div></li>
      )}</ul> : <p className="empty">{!savedChecks && firstAvailableSeq > 1 ? '保留的事件中没有检查结果。' : '这个任务没有运行检查。'}</p>)}
      {tab === '日志' && (events.length ? <ol className="log">{events.map(event =>
        <li key={event.seq}><time dateTime={event.at}>{time(event.at)}</time><code>{event.type}</code>
          <span>{logDetail(event)}</span></li>
      )}</ol> : <p className="empty">暂无事件。</p>)}
    </div>
  </>;
}

function App() {
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const focusRequest = useRef(false);
  const [focusTick, setFocusTick] = useState(0);
  const [mode, setMode] = useState<'real' | 'demo'>('real');
  const [realDir, setRealDir] = useState('');
  const [demoDir, setDemoDir] = useState(demoProjects[0].dir);
  const [settings, setSettings] = useState<Awaited<ReturnType<DesktopBridge['getSettings']>>>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const taskUpdates = useRef(0);
  const [selection, setSelection] = useState<string | null | undefined>(undefined);
  const automaticSelection = useRef<{ projectDir: string; id: string } | undefined>(undefined);
  const [detail, setDetail] = useState<TaskDetail>();
  const [historyNotice, setHistoryNotice] = useState('');
  const [prompt, setPrompt] = useState('');
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [listError, setListError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [undoPreview, setPreview] = useState<{ id: string; value: UndoPreview }>();
  const [lastUndone, setLastUndone] = useState<string>();
  const [view, setView] = useState<'chat' | 'board' | 'files'>('chat');
  const [fileDraftDirty, setFileDraftDirty] = useState(false);
  const [fileDraftPrompt, setFileDraftPrompt] = useState<{ message: string; action: () => void }>();
  const [menuOpen, setMenuOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [onlyActive, setOnlyActive] = useState(false);
  const demo = mode === 'demo';
  const projects = demo ? demoProjects : settings?.projects ?? [];
  const project = projects.find(item => item.dir === (demo ? demoDir : realDir));
  const modeTasks = tasks.filter(task => demoProjects.some(item => item.dir === task.projectDir) === demo);
  const visibleTasks = modeTasks.filter(task => task.projectDir === project?.dir);
  const keyword = query.trim().toLowerCase();
  const recentTasks = modeTasks.filter(task => (!onlyActive || isActive(task.status))
    && (!keyword || task.prompt.toLowerCase().includes(keyword)));
  const chosenTask = modeTasks.find(task => task.id === selection);
  const selectionExpired = typeof selection === 'string' && !chosenTask;
  const selected = selection === null ? undefined : chosenTask ?? visibleTasks[0];
  const id = selected?.id;
  const detailId = view === 'chat' ? id : undefined;
  const current = detail?.id === detailId ? detail : undefined;
  const events = current?.events ?? emptyEvents;
  const files = current?.files ?? emptyFiles;
  const firstAvailableSeq = current?.firstAvailableSeq ?? 1;
  const preview = undoPreview && tasks.some(task => task.id === undoPreview.id) ? undoPreview : undefined;
  const running = modeTasks.filter(task => task.status === 'running' || task.status === 'waiting_input').length;
  const queued = modeTasks.filter(task => task.status === 'queued').length;
  const realTaskIssue = settings?.commandIssue ?? settings?.modelIssue;
  const canSend = !!project && (demo || realTaskIssue === null);

  useEffect(() => {
    void api.getSettings().then(response => {
      setSettings(response);
      setRealDir(response.projects[0]?.dir ?? '');
    }).catch(error => setSettingsError(errorText(error)));
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const updates = taskUpdates.current;
      try {
        const response = await api.listTasks({});
        if (!cancelled && updates === taskUpdates.current) {
          const next = retainedTasks(response.tasks);
          setTasks(previous => previous.length === next.length && previous.every((task, index) =>
            task.id === next[index].id && task.updatedAt === next[index].updatedAt && task.status === next[index].status)
            ? previous : next);
          setListError('');
        }
      } catch (error) {
        if (!cancelled) setListError(errorText(error));
      }
      if (!cancelled) timer = setTimeout(refresh, 350);
    }
    void refresh();
    return () => { cancelled = true; clearTimeout(timer); };
  }, []);

  useEffect(() => {
    const previous = automaticSelection.current;
    const projectDir = project?.dir;
    automaticSelection.current = selection === undefined && projectDir && id ? { projectDir, id } : undefined;
    if (selectionExpired) {
      setSelection(undefined);
      setReply('');
      setHistoryNotice(expiredTaskMessage);
    } else if (selection === undefined && previous && projectDir === previous.projectDir
        && !tasks.some(task => task.id === previous.id)) {
      setHistoryNotice(expiredTaskMessage);
    }
  }, [selection, selectionExpired, project?.dir, id, tasks]);

  useEffect(() => {
    if (undoPreview && !preview) {
      setPreview(undefined);
      setError('');
      setHistoryNotice(expiredTaskMessage);
    }
  }, [undoPreview, preview]);

  useEffect(() => {
    setDetail(undefined);
    setDetailError('');
    if (!detailId) return;
    const taskId = detailId;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    let afterSeq = 0;
    let resultRevision: number | undefined;
    let snapshot: TaskDetail = { id: taskId, events: emptyEvents, files: emptyFiles, firstAvailableSeq: 1 };
    let loaded = false;
    async function refresh() {
      let more = false;
      try {
        const history = await api.getEvents({ taskId, afterSeq, limit: 100 });
        if (cancelled) return;
        const received = history.events.filter(event => event.seq > afterSeq);
        const nextSeq = Math.max(afterSeq, history.nextSeq);
        const first = Math.max(snapshot.firstAvailableSeq, history.firstAvailableSeq ?? 1, nextSeq - desktopTaskEventLimit + 1);
        // 演示适配器没有结果版本号，仍可用新事件触发 diff 更新。
        const refreshResult = !loaded || (history.resultRevision === undefined
          ? received.length > 0 : resultRevision !== history.resultRevision);
        const result = refreshResult ? await api.getDiff({ taskId }) : undefined;
        if (cancelled) return;
        if (received.length || first !== snapshot.firstAvailableSeq || result) {
          snapshot = {
            id: taskId,
            events: received.length || first !== snapshot.firstAvailableSeq
              ? [...snapshot.events, ...received].filter(event => event.seq >= first) : snapshot.events,
            files: result?.files ?? snapshot.files,
            checks: result?.checks ?? snapshot.checks,
            firstAvailableSeq: first,
          };
          setDetail(snapshot);
        }
        loaded = true;
        resultRevision = result?.resultRevision ?? history.resultRevision;
        afterSeq = nextSeq;
        more = history.hasMore ?? false;
        setDetailError('');
      } catch (error) {
        if (!cancelled) setDetailError(errorText(error));
      }
      if (!cancelled) timer = setTimeout(refresh, more ? 0 : 350);
    }
    void refresh();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [detailId]);

  // 看板和文件视图里输入框还没挂载，所以「新任务」的焦点请求要等这次渲染提交之后再落。
  // 草稿在提问期间被保存或撤销掉了，问题也就不存在了。
  useEffect(() => { if (!fileDraftDirty) setFileDraftPrompt(undefined); }, [fileDraftDirty]);

  useEffect(() => {
    if (!focusRequest.current) return;
    focusRequest.current = false;
    const input = promptInput.current;
    if (!input || input.disabled) return;
    input.focus();
    const end = input.value.length;
    input.setSelectionRange(end, end);
  }, [focusTick]);

  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await operation(); } catch (error) { setError(errorText(error)); } finally { setBusy(false); }
  }

  function updateTask(task: TaskRecord) {
    taskUpdates.current++;
    setTasks(previous => retainedTasks(previous.some(item => item.id === task.id)
      ? previous.map(item => item.id === task.id ? task : item) : [task, ...previous]));
  }

  function select(taskId: string | null | undefined) {
    setSelection(taskId);
    setHistoryNotice('');
    setReply('');
    setError('');
  }

  // 文件编辑器只在「文件」视图里挂着：离开视图、换项目、换模式、解绑都会丢掉没保存的草稿。
  // 这些入口一律先经过这里：有草稿就先问，点了「放弃修改」才执行原来的动作。
  const draftMessages = {
    view: '当前文件有未保存的修改，离开文件视图后会丢失。',
    task: '当前文件有未保存的修改，回到对话后会丢失。',
    project: '当前文件有未保存的修改，切换项目后会丢失。',
    mode: '当前文件有未保存的修改，切换模式后会丢失。',
    unbind: '当前文件有未保存的修改，解绑当前项目后会丢失。',
  };
  function keepFileDraft(message: string, action: () => void) {
    if (view === 'files' && fileDraftDirty) setFileDraftPrompt({ message, action });
    else action();
  }

  function switchProject(item: DesktopProject) {
    if (demo) setDemoDir(item.dir);
    else setRealDir(item.dir);
    select(undefined);
    setPrompt('');
  }

  function changeMode(next: 'real' | 'demo') {
    if (mode === next) return;
    keepFileDraft(draftMessages.mode, () => { setMode(next); select(undefined); setPrompt(''); });
  }

  // 新任务：清掉当前选中、切回对话视图，等输入框挂载后把光标放到末尾，可以直接打字。
  function startNewTask() {
    keepFileDraft(draftMessages.task, () => {
      select(null);
      setView('chat');
      focusRequest.current = true;
      setFocusTick(tick => tick + 1);
    });
  }

  function startNewTaskUnchecked() {
    select(null);
    setView('chat');
    focusRequest.current = true;
    setFocusTick(tick => tick + 1);
  }

  // 侧栏「最近」与看板都列全部项目的任务：跨项目时先把当前项目切过去，再回到对话视图看详情。
  function openTask(taskId: string) {
    const task = modeTasks.find(item => item.id === taskId);
    if (!task) return;
    const owner = projects.find(item => item.dir === task.projectDir);
    const show = () => {
      if (owner && owner.dir !== project?.dir) switchProject(owner);
      select(taskId);
      setView('chat');
    };
    keepFileDraft(draftMessages.task, show);
  }

  function stopFromBoard(taskId: string) {
    void run(async () => {
      const { task } = await api.cancelTask({ taskId });
      updateTask(task);
    });
  }

  function submit(event?: FormEvent) {
    event?.preventDefault();
    if (busy || !project || !canSend || !prompt.trim()) return;
    void run(async () => {
      const { task } = await api.startTask({ projectDir: project.dir, prompt });
      updateTask(task);
      select(task.id);
      setPrompt('');
    });
  }

  function sendReply(event: FormEvent) {
    event.preventDefault();
    if (busy || !id || !reply.trim()) return;
    const taskId = id;
    void run(async () => {
      const { task } = await api.replyToTask({ taskId, message: reply });
      updateTask(task);
      setReply('');
    });
  }

  return <div className={`shell ${view === 'board' ? 'board-view' : view === 'files' ? 'files-view' : ''}`}>
    <aside className="sidebar" aria-label="项目与任务">
      <div className="brand" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setMenuOpen(false); }}>
        <span className="brand-dir">{project?.dir ?? '尚未选择真实目录'}</span>
        <button className="brand-name" aria-haspopup="menu" aria-expanded={menuOpen} title={project?.dir ?? '尚未选择真实目录'}
          onClick={() => setMenuOpen(open => !open)}>行舟<Icon name="chevron" /></button>
        <div className="brand-tools">
          <button className="icon" aria-pressed={onlyActive} onClick={() => setOnlyActive(value => !value)}
            aria-label="只看未结束的任务" title="只看未结束的任务"><Icon name="filter" /></button>
          <button className="icon" aria-pressed={searching} onClick={() => { setSearching(value => !value); setQuery(''); }}
            aria-label="搜索任务" title="搜索任务"><Icon name="search" /></button>
        </div>
        <div className="brand-menu" role="menu" hidden={!menuOpen}>
          <button role="menuitemradio" aria-checked={!demo} className={!demo ? 'chosen' : ''} disabled={busy}
            onClick={() => { changeMode('real'); setMenuOpen(false); }}>真实执行</button>
          <button role="menuitemradio" aria-checked={demo} className={demo ? 'chosen' : ''} disabled={busy}
            onClick={() => { changeMode('demo'); setMenuOpen(false); }}>演示模式</button>
          <p>{project?.dir ?? '尚未选择真实目录'}</p>
        </div>
      </div>
      {searching && <input className="side-search" value={query} autoFocus aria-label="搜索任务标题" placeholder="搜索任务标题"
        onChange={event => setQuery(event.target.value)}
        onKeyDown={event => { if (event.key === 'Escape') { setSearching(false); setQuery(''); } }} />}
      <nav className="nav-primary">
        <button className="nav-item" disabled={busy} onClick={startNewTask}>
          <Icon name="new" />新任务
        </button>
      </nav>
      <nav className="projects" aria-label="项目">
        <h2>项目</h2>
        {projects.map(item => <button key={item.dir} title={item.dir} disabled={busy} className={project?.dir === item.dir ? 'chosen' : ''}
          aria-pressed={project?.dir === item.dir} onClick={() => keepFileDraft(draftMessages.project, () => switchProject(item))}>
          <Icon name="folder" />{item.name}
        </button>)}
        {!demo && <button className="bind" disabled={busy || !settings} onClick={() => void run(async () => {
          const candidate = await api.chooseProject();
          if (!candidate) return;
          // 选目录本身不绑定：点了「继续编辑」就什么都不发生，确认放弃后才绑定、落盘并切换过去。
          const bind = async () => {
            const chosen = await api.addProject({ token: candidate.token });
            setSettings(previous => !previous || previous.projects.some(item => item.dir === chosen.dir) ? previous
              : { ...previous, projects: [...previous.projects, chosen] });
            switchProject(chosen);
          };
          // 没有草稿时留在这次 run 里等绑定完成，期间侧栏入口保持禁用；有草稿则等用户确认后再跑。
          if (view === 'files' && fileDraftDirty) keepFileDraft(draftMessages.project, () => void run(bind));
          else await bind();
        })}><Icon name="folderPlus" />＋ 选择项目目录</button>}
        {!demo && project && <button className="unbind" disabled={busy} title={project.dir} onClick={() => keepFileDraft(draftMessages.unbind, () => void run(async () => {
          const { projects: remaining } = await api.removeProject({ dir: project.dir });
          setSettings(previous => previous ? { ...previous, projects: remaining } : previous);
          select(undefined);
          setPrompt('');
          setRealDir(remaining[0]?.dir ?? '');
        }))}>解绑当前项目</button>}
      </nav>
      <section className="recent">
        <h2>最近</h2>
        <div className="task-list">
          {recentTasks.map(task => <button key={task.id} className={id === task.id ? 'chosen' : ''} title={`${task.prompt}\n${task.projectDir}`}
            aria-pressed={id === task.id} disabled={busy} onClick={() => openTask(task.id)}>
            <span className="task-title">{task.prompt}</span>
            {(task.status === 'running' || task.status === 'waiting_input' || task.status === 'queued')
              && <i className={`dot ${task.status}`} aria-hidden="true" />}
          </button>)}
          {recentTasks.length === 0 && <p className="empty">{modeTasks.length ? '没有匹配的任务' : '还没有任务'}</p>}
        </div>
      </section>
      <footer className="sidebar-foot">
        <div className="views" role="group" aria-label="视图">
          <button className={view === 'chat' ? 'chosen' : ''} aria-pressed={view === 'chat'} onClick={() => (view === 'files' ? keepFileDraft(draftMessages.view, () => setView('chat')) : setView('chat'))}>对话</button>
          <button className={view === 'board' ? 'chosen' : ''} aria-pressed={view === 'board'}
            onClick={() => (view === 'files' ? keepFileDraft(draftMessages.view, () => setView('board')) : setView('board'))}>
            看板<small>{modeTasks.length}</small>
          </button>
          <button className={view === 'files' ? 'chosen' : ''} aria-pressed={view === 'files'} onClick={() => setView('files')}>文件</button>
        </div>
        <button className="ghost settings-button" aria-haspopup="dialog" disabled={!settings}
          onClick={() => setSettingsOpen(true)}>
          <span className="settings-button-label"><Icon name="settings" />设置</span>
          <span className={`settings-button-status ${settings?.modelIssue ? 'warn' : ''}`} title={settings?.model.name || ''}>
            {settings ? settings.modelIssue ? '待配置' : (settings.model.name || '已配置') : '加载中'}
          </span>
        </button>
        <div className="foot-stat"><span>执行 {running} / {demo ? demoConcurrency : settings?.concurrency ?? '—'}</span>{queued > 0 && <span>排队 {queued}</span>}</div>
      </footer>
      {view === 'files' && (error || settingsError) && <p role="alert" className="bubble error sidebar-error">{error || settingsError}</p>}
      {fileDraftPrompt && <DiscardPrompt message={fileDraftPrompt.message} stay={() => setFileDraftPrompt(undefined)}
        discard={() => { const { action } = fileDraftPrompt; setFileDraftPrompt(undefined); action(); }} />}
    </aside>

    {view === 'files' ? <main className="files-pane" aria-label="项目文件">
      <ProjectFiles project={project} demo={demo} onDirtyChange={setFileDraftDirty} />
    </main> : view === 'board' ? <main className="board-pane" aria-label="任务看板">
      <TaskBoard key={mode} tasks={modeTasks} projects={projects} demo={demo} busy={busy} onOpen={openTask} onStop={stopFromBoard} onNew={startNewTaskUnchecked} />
      {(listError || settingsError || error) && <p role="alert" className="bubble error board-error">{listError || settingsError || error}</p>}
    </main> : <>
    <main className="center" aria-label="指令与进度">
      {selected ? <>
        <header className="task-head-bar">
          <div><h1>{selected.prompt}</h1><p>{demo ? '模拟结果 · ' : ''}{selected.id} · {selected.workspaceDir}</p></div>
          <div className="actions">
            <Status status={selected.status} />
            {isActive(selected.status) && <button className="ghost danger" disabled={busy} onClick={() => void run(async () => {
              const { task } = await api.cancelTask({ taskId: selected.id });
              updateTask(task);
            })}>停止</button>}
          </div>
        </header>
        <Conversation task={selected} events={events} />
        {selected.status === 'waiting_input' && <form className="reply" onSubmit={sendReply}>
          <label htmlFor="reply">任务在等你答复</label>
          <div><input id="reply" value={reply} disabled={busy} onChange={event => setReply(event.target.value)} placeholder="输入答复后回车" />
            <button className="primary" disabled={busy || !reply.trim()}>发送</button></div>
        </form>}
      </> : <div className="blank">
        <h1>交代一件事</h1>
        <p>{demo ? '体验模拟任务、答复和检查结果。' : project ? `新任务会归属到「${project.name}」，并在这个目录里直接修改文件。` : '请从左侧选择要操作的项目目录。'}</p>
      </div>}
      <form className="composer" onSubmit={submit}>
        <textarea ref={promptInput} id="prompt" rows={2} value={prompt} disabled={busy || !canSend}
          onChange={event => setPrompt(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); } }}
          placeholder="例如：给任务队列加上排队位置提示，并跑一下相关测试" />
        <div className="composer-foot">
          <div className="composer-meta">
            {!demo && settings && <ModelSwitcher settings={settings} disabled={busy}
              onChange={next => setSettings(previous => previous && { ...previous, ...next })}
              onOpenSettings={() => setSettingsOpen(true)} />}
            <span className="composer-hint">{!demo && realTaskIssue ? realTaskIssue : canSend
              ? demo ? 'Enter 发送 · Shift+Enter 换行' : `授权命令 ${settings?.allowedCommands.join('、')}`
              : '请选择真实项目目录。'}</span>
          </div>
          <button className="primary" disabled={busy || !canSend || !prompt.trim()}>发送</button>
        </div>
      </form>
      {(selectionExpired || historyNotice) && <p role="status" className="empty">{expiredTaskMessage}</p>}
      {(listError || settingsError || (error && !preview)) && <p role="alert" className="bubble error">{listError || settingsError || error}</p>}
    </main>

    <aside className="review" aria-label="执行结果">
      {selected ? <>
        <header className="review-head">
          <h2>结果</h2>
          {(demo ? selected.status === 'completed' && files.length > 0 : !isActive(selected.status)) && <button className="ghost" disabled={busy} onClick={() => void run(async () => {
            setPreview({ id: selected.id, value: await api.previewUndo({ taskId: selected.id }) });
          })}>撤销改动</button>}
        </header>
        {!demo && lastUndone === selected.id && <p role="status" className="empty">已撤销此任务的改动。</p>}
        {detailError && <p role="alert" className="bubble error">{detailError}</p>}
        {firstAvailableSeq > 1 && <p role="status" className="empty">早期事件已裁剪，当前从第 {firstAvailableSeq} 条事件开始。</p>}
        <Review key={id} events={events} files={files} checks={current?.checks} firstAvailableSeq={firstAvailableSeq} />
      </> : <p className="empty">选择任务后，这里显示改动、检查和日志。</p>}
    </aside>
    </>}

    {settingsOpen && settings && <ModelSettingsDialog settings={settings}
      onChange={next => setSettings(previous => previous && { ...previous, ...next })}
      close={() => setSettingsOpen(false)} />}

    {preview && <UndoDialog preview={preview.value} busy={busy} error={error} close={() => { setPreview(undefined); setError(''); }}
      confirm={() => void run(async () => {
        const result = await api.undoTask({ taskId: preview.id });
        if (!result.undone) {
          setPreview({ id: preview.id, value: await api.previewUndo({ taskId: preview.id }) });
          throw new Error('撤销未全部完成，请查看当前撤销状态。');
        }
        setLastUndone(preview.id);
        setPreview(undefined);
      })} />}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
