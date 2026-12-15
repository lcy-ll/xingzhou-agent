import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { DiffFile, GetTranscriptResponse, TaskEvent, TaskRecord, TaskStatus, TranscriptEvent } from '@xingzhou/protocol';
import { visibleAssistantText } from '../shared/assistant-text';
import { contextBudgetPresets, demoConcurrency, demoProjects, desktopTaskEventLimit, desktopTaskHistoryLimit, emptySidebar, isActive, type ContextBaseline, type DesktopBridge, type DesktopProject, type SidebarLayout, type TaskCheckEvent, type UndoPreview } from '../shared/desktop';
import { ContextUsagePopover, fallbackChatBaseline, fallbackProjectBaseline } from './ContextUsagePopover';
import { ConversationImages, DraftImages, useChatImageDraft } from './ChatImages';
import { TurnNavigation, type ConversationTurnLink } from './TurnNavigation';
import { ModelSettingsDialog, type SettingsTab } from './ModelSettingsDialog';
import { ModelSwitcher } from './ModelSwitcher';
import { applyUiPreferences, loadUiPreferences, saveUiPreferences, type UiPreferences } from './ui-preferences';
import { ComposerContextChips, ComposerTools, buildTaskPrompt, emptyComposerContext } from './ComposerTools';
import { PendingInstructions } from './PendingInstructions';
import { SidebarDialog, SidebarMenu, sidebarMenuAnchor, type SidebarDialogState, type SidebarMenuAnchor } from './SidebarMenu';
import { clip, dateTimeText, errorText, fileName, relativeTime, time } from './format';
import { Markdown } from './Markdown';
import { Diff, UndoDialog, diffStats } from './ui';
import './style.css';

declare global { interface Window { desktopTasks: DesktopBridge } }

const api = window.desktopTasks;
const initialConversation = new URLSearchParams(location.search).get('task');

const labels: Record<TaskStatus, string> = {
  queued: '排队', running: '运行', waiting_input: '待答复',
  completed: '完成', failed: '失败', cancelled: '已停止', interrupted: '中断',
};

function Status({ status }: { status: TaskStatus }) {
  return <span className={`status ${status}`}><i />{labels[status]}</span>;
}

const icons = {
  new: <><rect x="3" y="3" width="14" height="14" rx="4" /><path d="M7.6 12.4l4.3-4.3a1.4 1.4 0 0 1 2 2l-4.3 4.3-2.3.5z" /></>,
  chat: <path d="M6 4h8a3 3 0 0 1 3 3v4a3 3 0 0 1-3 3h-3l-4 3v-3H6a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3z" />,
  chevron: <path d="M6 8l4 4 4-4" />,
  filter: <path d="M3.5 6h13M3.5 10h9M3.5 14h5" />,
  search: <><circle cx="9" cy="9" r="5.2" /><path d="M13 13l3.6 3.6" /></>,
  folder: <path d="M2.8 6a2 2 0 0 1 2-2h2.7l1.7 1.9h6a2 2 0 0 1 2 2v6.1a2 2 0 0 1-2 2H4.8a2 2 0 0 1-2-2z" />,
  folderOpen: <><path d="M3.1 14.6V6a2 2 0 0 1 2-2h2.7l1.8 1.8h4.6a2 2 0 0 1 2 2v1.1" /><path d="M3.2 14.6l2.3-5a1.5 1.5 0 0 1 1.4-.9h9.6a1 1 0 0 1 .9 1.5l-2.1 4.6a2 2 0 0 1-1.8 1.2H4.1a1 1 0 0 1-.9-1.4Z" /></>,
  plus: <path d="M10 5v10M5 10h10" />,
  settings: <><circle cx="10" cy="10" r="2.6" /><path d="M10 3.2v1.6M10 15.2v1.6M3.2 10h1.6M15.2 10h1.6M5.2 5.2l1.1 1.1M13.7 13.7l1.1 1.1M14.8 5.2l-1.1 1.1M6.3 13.7l-1.1 1.1" /></>,
  sail: <path d="M10 2.5v11H3.5L10 2.5Zm3 4.5 3.5 6.5H13M2.5 16h15l-2.1 2H4.6l-2.1-2Z" />,
  review: <><rect x="2.5" y="4" width="15" height="12" rx="2" /><path d="M12 4v12M5.4 8h3.4M5.4 11h3.4" /></>,
  file: <><path d="M5 2.8h6.2l3.8 4v10.4H5zM11.2 2.8v4h3.8" /><path d="M7.5 10h5M7.5 13h3.5" /></>,
  send: <path d="M10 15.8V4.2m-4.8 4.8L10 4.2 14.8 9" />,
  close: <path d="m5.5 5.5 9 9m0-9-9 9" />,
  check: <path d="m4.5 10 3.5 3.5 7.5-7.5" />,
  external: <><path d="M11 4.5h4.5V9" /><path d="M15.5 4.5 9.5 10.5" /><path d="M14 11.5v3a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 4 14.5v-7A1.5 1.5 0 0 1 5.5 6h3" /></>,
};

const openableHtmlPattern = /\.(?:html?|svg)$/i;

function Icon({ name }: { name: keyof typeof icons }) {
  return <svg className="ico" viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{icons[name]}</svg>;
}

type Step = { key: number; tool?: string; text: string; state?: 'ok' | 'bad' };
type Block =
  | { kind: 'user'; key: number; text: string; imageIds?: string[] }
  | { kind: 'text'; key: number; text: string }
  | { kind: 'steps'; key: number; steps: Step[] }
  | { kind: 'error'; key: number; text: string };

function buildBlocks(events: TaskEvent[], finalTerminalSeq?: number): Block[] {
  const blocks: Block[] = [];
  const toolSteps = new Map<string, Step>();
  for (const [index, event] of events.entries()) {
    const last = blocks.at(-1);
    if (event.type === 'user_message') {
      blocks.push({ kind: 'user', key: event.seq, text: event.data.text, imageIds: event.data.imageIds });
      continue;
    }
    if (event.type === 'text_delta') {
      const previous = events[index - 1];
      if (last?.kind === 'text' && previous?.type === 'text_delta' && previous.seq === event.seq - 1) last.text += event.data.text;
      else blocks.push({ kind: 'text', key: event.seq, text: event.data.text });
      continue;
    }
    if (event.type === 'terminal') {
      if (event.data.error && event.seq !== finalTerminalSeq) {
        blocks.push({ kind: 'error', key: event.seq, text: event.data.error });
      }
      continue;
    }
    if (event.type === 'status' || event.type === 'usage') continue;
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
    }
  }
  return blocks.flatMap<Block>(block => {
    if (block.kind !== 'text') return [block];
    const text = visibleAssistantText(block.text);
    return text.trim() ? [{ ...block, text }] : [];
  });
}

function logDetail(event: TaskEvent) {
  if (event.type === 'user_message') return clip([
    event.data.text, event.data.imageIds?.length ? `${event.data.imageIds.length} 张图片` : '',
  ].filter(Boolean).join(' · '), 240);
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

function Steps({ steps, defaultOpen }: { steps: Step[]; defaultOpen: boolean }) {
  const failed = steps.filter(step => step.state === 'bad').length;
  return <details className="steps" open={defaultOpen || undefined}>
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

const tabs = ['改动', '检查', '日志'] as const;
type ReviewTab = typeof tabs[number];

function TaskResult({ terminal, files, checks, checksKnown, eventCount, openReview, children }: {
  terminal: Extract<TaskEvent, { type: 'terminal' }>;
  files: DiffFile[];
  checks: TaskCheckEvent[];
  checksKnown: boolean;
  eventCount: number;
  openReview: (tab: ReviewTab) => void;
  children: ReactNode;
}) {
  const changes = useMemo(() => files.reduce((total, file) => {
    const { added, removed } = diffStats(file.diff);
    return { added: total.added + added, removed: total.removed + removed };
  }, { added: 0, removed: 0 }), [files]);
  const passed = checks.filter(check => check.data.passed).length;
  const failed = checks.length - passed;

  return <details open className="task-result" aria-labelledby="task-result-label">
    <summary onClick={event => {
      const result = event.currentTarget.closest('details');
      if (result && !result.open) requestAnimationFrame(() => {
        if (result.open) result.scrollIntoView({ block: 'nearest' });
      });
    }}>
      <Icon name="chevron" />
      <span id="task-result-label">任务结果</span>
      <Status status={terminal.data.status} />
    </summary>
    <div className="task-result-body">
      {terminal.data.error && <p className="bubble error" role="alert">{terminal.data.error}</p>}
      <div className="result-actions">
        <button onClick={() => openReview('改动')}>
          <span>改动文件</span>
          {files.length ? <strong>{files.length} 个文件 <span className="delta"><b>+{changes.added}</b><em>−{changes.removed}</em></span></strong>
            : <strong>无待审查改动</strong>}
        </button>
        <button onClick={() => openReview('检查')}>
          <span>检查记录</span>
          {checks.length ? <strong><span className="result-passed">{passed} 项通过</span>
            {failed > 0 && <span className="result-failed">{failed} 项失败</span>}</strong>
            : <strong>{checksKnown ? '未运行检查' : '无保留检查记录'}</strong>}
        </button>
        <button onClick={() => openReview('日志')}>
          <span>任务日志</span>
          <strong>{eventCount} 条保留事件</strong>
        </button>
      </div>
      {children}
    </div>
  </details>;
}

function Conversation({ task, events, transcript, legacySummary, legacyTruncated, files, checks, checksKnown, projectTerminalSeq, expandToolSteps, openReview, openHtml }: {
  task: TaskRecord; events: TaskEvent[]; files: DiffFile[]; checks: TaskCheckEvent[]; checksKnown: boolean;
  transcript: TranscriptEvent[]; legacySummary?: GetTranscriptResponse['legacySummary']; legacyTruncated?: boolean;
  projectTerminalSeq?: number | null;
  expandToolSteps: boolean; openReview: (tab: ReviewTab, path?: string) => void; openHtml?: (path: string) => void;
}) {
  const thread = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [activeTurn, setActiveTurn] = useState(0);
  const displayEvents = useMemo(() => {
    const bySequence = new Map<number, TaskEvent>();
    for (const event of transcript) bySequence.set(event.seq, event);
    for (const event of events) bySequence.set(event.seq, event);
    return [...bySequence.values()].sort((a, b) => a.seq - b.seq);
  }, [events, transcript]);
  const terminal = useMemo(() => !isActive(task.status)
    ? [...displayEvents].reverse().find(event => event.type === 'terminal') : undefined, [displayEvents, task.status]);
  const resultTerminal = task.projectDir && (projectTerminalSeq === undefined || terminal?.seq === projectTerminalSeq) ? terminal : undefined;
  const blocks = useMemo(() => buildBlocks(displayEvents, resultTerminal?.seq), [displayEvents, resultTerminal?.seq]);
  const turns = useMemo(() => {
    const links: ConversationTurnLink[] = [{ key: 0, prompt: clip(task.prompt || '图片', 110), reply: '' }];
    for (const block of blocks) {
      if (block.kind === 'user') {
        links.push({ key: block.key, prompt: clip(block.text || '图片', 110), reply: '' });
      } else if (block.kind === 'text' || block.kind === 'error') {
        const link = links[links.length - 1];
        link.reply = clip([link.reply, block.text].filter(Boolean).join('\n'), 190);
      }
    }
    return links;
  }, [blocks, task.prompt]);

  function followLatest() {
    if (following.current && thread.current) thread.current.scrollTop = thread.current.scrollHeight;
  }
  useLayoutEffect(followLatest, [displayEvents, files.length, terminal?.seq]);

  function jumpToTurn(key: number) {
    const panel = thread.current;
    const message = panel?.querySelector<HTMLElement>(`[data-turn="${key}"]`);
    if (!panel || !message) return;
    following.current = false;
    const top = panel.scrollTop + message.getBoundingClientRect().top - panel.getBoundingClientRect().top;
    panel.scrollTo({ top: top - 12 });
    setActiveTurn(key);
  }

  function userBubble(key: number, text: string, imageIds?: string[]) {
    return <div key={key} className="bubble user" data-turn={key}>
      {imageIds?.length ? <ConversationImages taskId={task.id} ids={imageIds} onLoad={followLatest} /> : null}
      {text && <div>{text}</div>}
    </div>;
  }
  const fileLinks = files.length > 0 && <div className="file-references" role="group" aria-label="改动文件">
    {files.map(file => {
      const canOpenHtml = !!openHtml && openableHtmlPattern.test(file.path);
      const reviewButton = <button key={file.path} className="file-reference" title={file.path}
        aria-label={`审查 ${file.path}`} onClick={() => openReview('改动', file.path)}>
        <Icon name="file" /><span>{fileName(file.path)}</span>
      </button>;
      if (!canOpenHtml) return reviewButton;
      return <span key={file.path} className="file-reference-group">
        {reviewButton}
        <button className="file-reference-open" title={`用本地浏览器打开 ${file.path}`}
          aria-label={`本地打开 ${file.path}`} onClick={() => openHtml(file.path)}>
          <Icon name="external" /><span>本地打开</span>
        </button>
      </span>;
    })}
  </div>;

  return <div className="thread-frame">
    <TurnNavigation turns={turns} current={activeTurn} jump={jumpToTurn} />
    <div className="thread" ref={thread} onScroll={event => {
      const panel = event.currentTarget;
      following.current = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 64;
      const cutoff = panel.getBoundingClientRect().top + 30;
      let current = 0;
      for (const message of panel.querySelectorAll<HTMLElement>('[data-turn]')) {
        if (message.getBoundingClientRect().top > cutoff) break;
        current = Number(message.dataset.turn);
      }
      setActiveTurn(current);
    }}>
      <div className="thread-content">
        {userBubble(0, task.prompt, task.promptImageIds)}
        {legacyTruncated && (legacySummary?.length ? <details className="steps legacy-conversation">
          <summary>升级前保留的对话摘要</summary>
          <p className="empty">这个任务的部分早期原文曾随旧日志裁剪。</p>
          {legacySummary.map(({ role, content }, index) => role === 'assistant'
            ? <Markdown key={index} className="bubble assistant" text={visibleAssistantText(content)} />
            : <p key={index} className="bubble user">{content}</p>)}
        </details> : <p className="empty">这个任务的部分早期对话在升级前已随旧日志裁剪。</p>)}
        {blocks.map(block => block.kind === 'user'
          ? userBubble(block.key, block.text, block.imageIds)
          : block.kind === 'text'
            ? <Markdown key={block.key} className="bubble assistant" text={block.text} />
            : block.kind === 'error'
              ? <p key={block.key} className="bubble error" role="alert">{block.text}</p>
              : <Steps key={block.key} steps={block.steps} defaultOpen={expandToolSteps} />)}
        {resultTerminal ? <TaskResult terminal={resultTerminal} files={files} checks={checks} checksKnown={checksKnown}
          eventCount={events.length} openReview={openReview}>{fileLinks}</TaskResult> : fileLinks}
      </div>
    </div>
  </div>;
}

let clockNow = Date.now();
let clockTimer: ReturnType<typeof setInterval> | undefined;
const clockListeners = new Set<() => void>();

function subscribeMinuteClock(listener: () => void) {
  clockListeners.add(listener);
  if (!clockTimer) {
    clockNow = Date.now();
    clockTimer = setInterval(() => {
      clockNow = Date.now();
      for (const notify of clockListeners) notify();
    }, 60_000);
  }
  return () => {
    clockListeners.delete(listener);
    if (!clockListeners.size && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = undefined;
    }
  };
}

const useMinuteClock = () => useSyncExternalStore(subscribeMinuteClock, () => clockNow);

function TaskList({ tasks, selectedId, disabled, open, layout, contextMenu, showPaths = false }: {
  tasks: TaskRecord[]; selectedId?: string; disabled: boolean; open: (taskId: string) => void; showPaths?: boolean;
  layout: SidebarLayout; contextMenu?: (anchor: SidebarMenuAnchor) => void;
}) {
  const now = useMinuteClock();
  return <div className="task-list">
    {tasks.map(task => {
      const item = layout.conversations[task.id];
      const name = item?.name ?? (task.prompt || '图片');
      const lastChatAt = task.updatedAt || task.createdAt;
      const lastChatText = lastChatAt ? relativeTime(lastChatAt, now) : '';
      const lastChatFull = lastChatAt ? dateTimeText(lastChatAt) : '';
      return <button key={task.id} className={`${selectedId === task.id ? 'chosen' : ''}${item?.unread ? ' unread' : ''}`}
        aria-pressed={selectedId === task.id} disabled={disabled} onClick={() => open(task.id)}
        onContextMenu={contextMenu && (event => contextMenu(sidebarMenuAnchor(event, { kind: 'conversation', id: task.id })))}>
        <span className="task-title" title={showPaths && task.projectDir ? `${name}\n${task.projectDir}` : name}>{name}</span>
        {lastChatText && <time className="task-time" dateTime={lastChatAt} data-time={lastChatText}
          title={`上次聊天：${lastChatFull}`} aria-label={`上次聊天 ${lastChatText}`} />}
        {item?.unread && <i className="dot unread-dot" aria-label="未读" />}
        {isActive(task.status) && <i className={`dot ${task.status}`} aria-hidden="true" />}
      </button>;
    })}
  </div>;
}

const projectPreviewLimit = 4;

function ProjectGroup({ project, current, expanded, tasks, selectedId, disabled, activate, toggle, taskList, contextMenu }: {
  project: DesktopProject;
  current: boolean;
  expanded: boolean;
  tasks: TaskRecord[];
  selectedId?: string;
  disabled: boolean;
  activate: () => void;
  toggle: () => void;
  taskList: (tasks: TaskRecord[]) => ReactNode;
  contextMenu?: (anchor: SidebarMenuAnchor) => void;
}) {
  const contentId = useId();
  const [showAll, setShowAll] = useState(false);
  const visible = showAll ? tasks : tasks.slice(0, projectPreviewLimit);
  const selectedTask = tasks.find(task => task.id === selectedId);
  if (!showAll && selectedTask && !visible.includes(selectedTask)) visible[projectPreviewLimit - 1] = selectedTask;

  return <div className="project-group">
    <button className="project-button" title={project.dir} disabled={disabled} aria-pressed={current} onClick={activate}
      onContextMenu={contextMenu && (event => contextMenu(sidebarMenuAnchor(event, { kind: 'project', id: project.dir })))}>
      <Icon name={expanded && tasks.length ? 'folderOpen' : 'folder'} /><span className="task-title">{project.name}</span>
    </button>
    {tasks.length > 0 && <button type="button" className="project-toggle" disabled={disabled} aria-expanded={expanded}
      aria-controls={contentId} aria-label={`${expanded ? '收起' : '展开'}${project.name}的会话`} onClick={toggle}>
      <Icon name="chevron" />
    </button>}
    <div id={contentId} className="project-conversations" hidden={!expanded || !tasks.length}>
      {expanded && tasks.length > 0 && taskList(visible)}
      {expanded && tasks.length > projectPreviewLimit && <button className="project-more" type="button" disabled={disabled}
        onClick={() => setShowAll(all => !all)}>{showAll ? '收起更多会话' : `查看全部 ${tasks.length} 个会话`}</button>}
    </div>
  </div>;
}

function ChatProjectPicker({ project, projectDir, projects, busy, active, choose, browse }: {
  project?: DesktopProject;
  projectDir?: string;
  projects: DesktopProject[];
  busy: boolean;
  active: boolean;
  choose: (item?: DesktopProject) => void;
  browse: () => void;
}) {
  const optionsId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const keyword = query.trim().toLowerCase();
  const matches = projects.filter(item => item.name.toLowerCase().includes(keyword) || item.dir.toLowerCase().includes(keyword));
  const noProject = '不在项目中工作';
  const label = project?.name ?? '选择项目';

  useEffect(() => {
    if (busy || active) setOpen(false);
  }, [busy, active]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  return <div className="chat-project-picker" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
  }} onKeyDown={event => {
    if (open && event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      close();
    }
  }}>
    <button ref={trigger} type="button" className="chat-project-trigger" disabled={busy || active} aria-expanded={open}
      aria-controls={open ? optionsId : undefined} aria-label={`聊天项目：${label}`}
      title={active ? '当前回复结束后可以切换项目' : project?.dir} onClick={() => { setQuery(''); setOpen(!open); }}>
      <Icon name="folder" /><span>{label}</span><Icon name="chevron" />
    </button>
    {open && !busy && !active && <div id={optionsId} className="chat-project-options" role="group" aria-label="选择聊天项目">
      <input autoFocus value={query} aria-label="搜索项目" placeholder="搜索项目"
        onChange={event => setQuery(event.target.value)} onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault();
        }} />
      <div className="chat-project-list">
        {matches.map(item => <button key={item.dir} type="button" title={item.dir}
          aria-pressed={item.dir === project?.dir} onClick={() => { close(); choose(item); }}>
          <Icon name="folder" /><span>{item.name}</span>{item.dir === project?.dir && <Icon name="check" />}
        </button>)}
        {!matches.length && <p className="empty">{keyword ? '没有匹配的项目' : '还没有项目'}</p>}
      </div>
      <button type="button" onClick={() => { close(); browse(); }}>
        <Icon name="plus" /><span>选择项目文件夹…</span>
      </button>
      <button type="button" aria-pressed={!projectDir} onClick={() => { close(); choose(); }}>
        <Icon name="chat" /><span>{noProject}</span>{!projectDir && <Icon name="check" />}
      </button>
    </div>}
  </div>;
}

type TaskDetail = {
  id: string;
  events: TaskEvent[];
  transcript: TranscriptEvent[];
  legacyTruncated?: boolean;
  legacySummary?: GetTranscriptResponse['legacySummary'];
  files: DiffFile[];
  checks?: TaskCheckEvent[];
  resultProjectDir?: string;
  projectTerminalSeq?: number | null;
  firstAvailableSeq: number;
};

const emptyEvents: TaskEvent[] = [];
const emptyTranscript: TranscriptEvent[] = [];
const emptyFiles: DiffFile[] = [];
const emptyChecks: TaskCheckEvent[] = [];
const expiredTaskMessage = '所选任务已超出历史保留范围，无法查看详情或撤销。';

function retainedTasks(tasks: TaskRecord[]) {
  let settledDemo = 0;
  // 真实任务已由主进程裁剪，仍在撤销中的终态任务也需要留在列表中。
  return tasks.filter(task => isActive(task.status) || !demoProjects.some(project => project.dir === task.projectDir)
    || ++settledDemo <= desktopTaskHistoryLimit);
}

function Review({ events, files, checks, checksKnown, tab, onTabChange, path, onPathChange }: {
  events: TaskEvent[]; files: DiffFile[]; checks: TaskCheckEvent[]; checksKnown: boolean;
  tab: ReviewTab; onTabChange: (tab: ReviewTab) => void;
  path?: string; onPathChange: (path: string) => void;
}) {
  const counts = { 改动: files.length, 检查: checks.length, 日志: events.length };
  return <>
    <div className="tabs" aria-label="结果视图">
      {tabs.map(label => <button key={label} aria-pressed={label === tab} onClick={() => onTabChange(label)}>
        {label}<small>{counts[label]}</small>
      </button>)}
    </div>
    <div className="tab-body">
      {tab === '改动' && <Diff files={files} empty="这个任务没有文件改动。" selectedPath={path} onPathChange={onPathChange} />}
      {tab === '检查' && (checks.length ? <ul className="checks">{checks.map(event =>
        <li key={event.seq}><i className={event.data.passed ? 'ok' : 'bad'} aria-hidden="true">{event.data.passed ? '✓' : '✕'}</i>
          <div><strong>{event.data.name}</strong><span>{event.data.passed ? '通过' : '失败'}</span>
            {event.data.detail && <p>{event.data.detail}</p>}</div></li>
      )}</ul> : <p className="empty">{checksKnown ? '这个任务没有运行检查。' : '保留的事件中没有检查结果。'}</p>)}
      {tab === '日志' && (events.length ? <ol className="log">{events.map(event =>
        <li key={event.seq}><time dateTime={event.at}>{time(event.at)}</time><code>{event.type}</code>
          <span>{logDetail(event)}</span></li>
      )}</ol> : <p className="empty">暂无事件。</p>)}
    </div>
  </>;
}

function App() {
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const reviewToggle = useRef<HTMLButtonElement>(null);
  const focusRequest = useRef(false);
  const [focusTick, setFocusTick] = useState(0);
  const [mode, setMode] = useState<'real' | 'demo'>('real');
  // null 表示主动清除项目，空字符串仍可在项目加载后带入默认目录。
  const [realDir, setRealDir] = useState<string | null>('');
  const [demoDir, setDemoDir] = useState(demoProjects[0].dir);
  const [settings, setSettings] = useState<Awaited<ReturnType<DesktopBridge['getSettings']>>>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | undefined>(undefined);
  const [preferences, setPreferences] = useState<UiPreferences>(() => loadUiPreferences());
  const [settingsError, setSettingsError] = useState('');
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [tasksLoaded, setTasksLoaded] = useState(false);
  const taskUpdates = useRef(0);
  const [selection, setSelection] = useState<string | null | undefined>(initialConversation ?? undefined);
  const initialOwner = useRef(initialConversation);
  const [projectExpansion, setProjectExpansion] = useState<Record<string, boolean>>({});
  const [layout, setLayout] = useState(emptySidebar);
  const layoutUpdates = useRef(0);
  const [sideMenu, setSideMenu] = useState<SidebarMenuAnchor>();
  const [sideDialog, setSideDialog] = useState<SidebarDialogState>();
  const [sideNotice, setSideNotice] = useState('');
  const automaticSelection = useRef<{ projectDir: string; id: string } | undefined>(undefined);
  const [detail, setDetail] = useState<TaskDetail>();
  const [historyNotice, setHistoryNotice] = useState('');
  const [prompt, setPrompt] = useState('');
  const imageDraft = useChatImageDraft();
  const [composerContext, setComposerContext] = useState(emptyComposerContext);
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [listError, setListError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [undoPreview, setPreview] = useState<{ id: string; value: UndoPreview }>();
  const [lastUndone, setLastUndone] = useState<string>();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewSelection, setReviewSelection] = useState<{ taskId: string; tab: ReviewTab; path?: string }>();
  const [contextBaseline, setContextBaseline] = useState<ContextBaseline>(fallbackProjectBaseline);
  const [menuOpen, setMenuOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [onlyActive, setOnlyActive] = useState(false);
  const demo = mode === 'demo';
  const projects = demo ? demoProjects : (settings?.projects ?? []).map(item => ({ ...item, name: layout.projects[item.dir]?.name ?? item.name }))
    .sort((a, b) => Number(!!layout.projects[b.dir]?.pinned) - Number(!!layout.projects[a.dir]?.pinned));
  const project = projects.find(item => item.dir === (demo ? demoDir : realDir));
  const modeTasks = tasks.filter(task => demoProjects.some(item => item.dir === task.projectDir) === demo);
  const visibleTasks = modeTasks.filter(task => task.projectDir === project?.dir && !layout.conversations[task.id]?.archived);
  const keyword = query.trim().toLowerCase();
  const matchingTasks = modeTasks.filter(task => (!onlyActive || isActive(task.status))
    && (!keyword || (layout.conversations[task.id]?.name ?? task.prompt).toLowerCase().includes(keyword)))
    .sort((a, b) => Number(!!layout.conversations[b.id]?.pinned) - Number(!!layout.conversations[a.id]?.pinned)
      || b.updatedAt.localeCompare(a.updatedAt));
  const recentTasks = matchingTasks.filter(task => !layout.conversations[task.id]?.archived);
  const unsectionedTasks = matchingTasks.filter(task => !layout.conversations[task.id]?.archived && !layout.conversations[task.id]?.sectionId);
  const archivedTasks = matchingTasks.filter(task => layout.conversations[task.id]?.archived);
  const chosenTask = modeTasks.find(task => task.id === selection);
  const selectionExpired = tasksLoaded && typeof selection === 'string' && !chosenTask;
  const selected = selection === null ? undefined : chosenTask ?? visibleTasks[0];
  const id = selected?.id;
  const withoutProject = selected ? !selected.projectDir : !project && !demo;
  const selectedTitle = selected && (layout.conversations[selected.id]?.name ?? (selected.prompt || '图片'));
  const conversationProject = withoutProject ? undefined : selected ? projects.find(item => item.dir === selected.projectDir) : project;
  const conversationProjectName = conversationProject?.name ?? (selected?.projectDir || '未选项目');
  const selectionGrouped = !!selected && (!!layout.conversations[selected.id]?.sectionId
    || (!!conversationProject && projectExpanded(conversationProject.dir)));
  const reviewVisible = !!selected && !withoutProject && reviewOpen;
  const reviewTarget = reviewSelection?.taskId === id ? reviewSelection : undefined;
  const detailId = id;
  const current = detail?.id === detailId ? detail : undefined;
  const events = current?.events ?? emptyEvents;
  const matchingResult = demo || current?.resultProjectDir === selected?.projectDir;
  const files = (matchingResult && current?.files) || emptyFiles;
  const firstAvailableSeq = current?.firstAvailableSeq ?? 1;
  const savedChecks = matchingResult ? current?.checks : emptyChecks;
  const checks = useMemo(() => savedChecks ?? events.filter(event => event.type === 'check_result'), [savedChecks, events]);
  const checksKnown = savedChecks !== undefined || firstAvailableSeq === 1;
  const preview = undoPreview && tasks.some(task => task.id === undoPreview.id) ? undoPreview : undefined;
  const conversationError = listError || settingsError || (!reviewVisible && detailError) || (!preview && error);
  const running = modeTasks.filter(task => task.status === 'running' || task.status === 'waiting_input').length;
  const queued = modeTasks.filter(task => task.status === 'queued').length;
  const realTaskIssue = withoutProject ? settings?.modelIssue : settings?.commandIssue ?? settings?.modelIssue;
  const commandHint = settings?.allowAnyCommand ? '可运行本机命令' : `授权命令 ${settings?.allowedCommands.join('、') ?? ''}`;
  const followUpTarget = demo ? undefined : selected;
  const followUpActive = !!followUpTarget && isActive(followUpTarget.status);
  const canSend = (withoutProject || !!conversationProject) && (followUpActive || demo || realTaskIssue === null);
  const activeContextPreset = contextBudgetPresets.find(item => item.id === preferences.contextPreset) ?? contextBudgetPresets[1];
  const contextProjectDir = !demo && !withoutProject ? conversationProject?.dir : undefined;

  useEffect(() => {
    applyUiPreferences(preferences);
    saveUiPreferences(preferences);
  }, [preferences]);

  useEffect(() => {
    if (withoutProject) {
      setContextBaseline(fallbackChatBaseline);
      if (demo) return;
    } else if (demo) {
      setContextBaseline({
        ...fallbackProjectBaseline,
        toolCount: composerContext.planOnly ? 3 : 8,
        toolSchemasBytes: composerContext.planOnly ? 1_200 : 3_200,
        planOnly: composerContext.planOnly,
      });
      return;
    }
    let cancelled = false;
    void api.getContextBaseline({ projectDir: contextProjectDir, planOnly: composerContext.planOnly })
      .then(next => { if (!cancelled) setContextBaseline(next); })
      .catch(() => {
        if (!cancelled) setContextBaseline(withoutProject ? fallbackChatBaseline : fallbackProjectBaseline);
      });
    return () => { cancelled = true; };
  }, [demo, withoutProject, contextProjectDir, composerContext.planOnly]);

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
      const revision = layoutUpdates.current;
      try {
        const next = await api.getSidebar();
        if (!cancelled && revision === layoutUpdates.current) {
          setLayout(previous => JSON.stringify(previous) === JSON.stringify(next.layout) ? previous : next.layout);
          setSettings(previous => !previous || JSON.stringify(previous.projects) === JSON.stringify(next.projects)
            ? previous : { ...previous, projects: next.projects });
        }
      } catch { /* 任务列表会显示共享数据库错误。 */ }
      if (!cancelled) timer = setTimeout(refresh, 600);
    }
    void refresh();
    return () => { cancelled = true; clearTimeout(timer); };
  }, []);

  useEffect(() => {
    if (!sideNotice) return;
    const timer = setTimeout(() => setSideNotice(''), 2400);
    return () => clearTimeout(timer);
  }, [sideNotice]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const updates = taskUpdates.current;
      try {
        const response = await api.listTasks({});
        if (!cancelled && updates === taskUpdates.current) {
          const next = retainedTasks(response.tasks);
          setTasksLoaded(true);
          setTasks(previous => previous.length === next.length && previous.every((task, index) =>
            task.id === next[index].id && task.updatedAt === next[index].updatedAt && task.status === next[index].status
            && task.projectDir === next[index].projectDir
            && JSON.stringify(task.pendingInstructions) === JSON.stringify(next[index].pendingInstructions))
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
    if (!initialOwner.current || !settings || !chosenTask || chosenTask.id !== initialOwner.current) return;
    initialOwner.current = null;
    if (settings.projects.some(item => item.dir === chosenTask.projectDir)) setRealDir(chosenTask.projectDir);
  }, [settings, chosenTask]);

  useEffect(() => {
    if (!settings || realDir === null || settings.projects.some(item => item.dir === realDir)) return;
    if (realDir && selection === null) {
      setRealDir(null);
      setComposerContext(emptyComposerContext);
    } else {
      setRealDir(settings.projects[0]?.dir ?? '');
    }
  }, [settings, realDir, selection]);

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
    setComposerContext(emptyComposerContext);
    setReviewSelection(undefined);
    setLastUndone(undefined);
  }, [conversationProject?.dir]);

  useEffect(() => {
    setDetail(undefined);
    setDetailError('');
    if (!detailId) return;
    const taskId = detailId;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    let afterSeq = 0;
    let transcriptSeq = 0;
    let transcriptHasMore = false;
    let resultRevision: number | undefined;
    let snapshot: TaskDetail = { id: taskId, events: emptyEvents, transcript: emptyTranscript, files: emptyFiles, firstAvailableSeq: 1 };
    let loaded = false;
    async function refresh() {
      let more = false;
      try {
        const history = await api.getEvents({ taskId, afterSeq, limit: 100 });
        if (cancelled) return;
        const received = history.events.filter(event => event.seq > afterSeq);
        const nextSeq = Math.max(afterSeq, history.nextSeq);
        const first = Math.max(snapshot.firstAvailableSeq, history.firstAvailableSeq ?? nextSeq - desktopTaskEventLimit + 1);
        // 演示适配器没有结果版本号，仍可用新事件触发 diff 更新。
        const refreshResult = !loaded || (history.resultRevision === undefined
          ? received.length > 0 : resultRevision !== history.resultRevision);
        const refreshTranscript = !loaded || received.length > 0 || transcriptHasMore;
        const [result, transcript] = await Promise.all([
          refreshResult ? api.getDiff({ taskId }) : undefined,
          refreshTranscript ? api.getTranscript({ taskId, afterSeq: transcriptSeq, limit: 100 }) : undefined,
        ]);
        if (cancelled) return;
        if (received.length || first !== snapshot.firstAvailableSeq || result || transcript?.events.length) {
          snapshot = {
            id: taskId,
            events: received.length || first !== snapshot.firstAvailableSeq
              ? [...snapshot.events, ...received].filter(event => event.seq >= first) : snapshot.events,
            files: result?.files ?? snapshot.files,
            checks: result?.checks ?? snapshot.checks,
            resultProjectDir: result ? result.projectDir : snapshot.resultProjectDir,
            projectTerminalSeq: result ? result.projectTerminalSeq : snapshot.projectTerminalSeq,
            transcript: transcript?.events.length ? [...snapshot.transcript, ...transcript.events] : snapshot.transcript,
            legacyTruncated: transcript?.legacyTruncated ?? snapshot.legacyTruncated,
            legacySummary: transcript?.legacySummary ?? snapshot.legacySummary,
            firstAvailableSeq: first,
          };
          setDetail(snapshot);
        }
        loaded = true;
        resultRevision = result?.resultRevision ?? history.resultRevision;
        afterSeq = nextSeq;
        if (transcript) {
          transcriptSeq = transcript.nextSeq;
          transcriptHasMore = transcript.hasMore;
        }
        more = !!history.hasMore || transcriptHasMore;
        setDetailError('');
      } catch (error) {
        if (!cancelled) setDetailError(errorText(error));
      }
      if (!cancelled) timer = setTimeout(refresh, more ? 0 : 350);
    }
    void refresh();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [detailId]);

  // 切到新聊天或追问后聚焦输入框。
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

  function saveLayout(next: SidebarLayout) {
    layoutUpdates.current++;
    setLayout(next);
  }

  function closeSideMenu(restoreFocus = true) {
    if (restoreFocus) sideMenu?.origin.focus();
    setSideMenu(undefined);
  }

  function select(taskId: string | null | undefined) {
    setSelection(taskId);
    setHistoryNotice('');
    setReply('');
    setError('');
  }

  function projectExpanded(dir: string) {
    return projectExpansion[dir] ?? (project?.dir === dir);
  }

  function setProjectExpanded(dir: string, expanded: boolean) {
    setProjectExpansion(previous => previous[dir] === expanded ? previous : { ...previous, [dir]: expanded });
  }

  function switchProject(item: DesktopProject) {
    if (demo) setDemoDir(item.dir);
    else setRealDir(item.dir);
    setProjectExpanded(item.dir, true);
    select(undefined);
    setPrompt('');
    imageDraft.reset();
    setComposerContext(emptyComposerContext);
  }

  function chooseDraftProject(item?: DesktopProject) {
    if (item?.dir !== project?.dir) setComposerContext(emptyComposerContext);
    setRealDir(item?.dir ?? null);
    if (item) setProjectExpanded(item.dir, true);
    select(null);
  }

  async function changeChatProject(item?: DesktopProject) {
    if (!selected) {
      chooseDraftProject(item);
      return;
    }
    const { task } = await api.setConversationProject({ taskId: selected.id, projectDir: item?.dir ?? null });
    updateTask(task);
    select(task.id);
    setRealDir(item?.dir ?? null);
    if (item) setProjectExpanded(item.dir, true);
    setPreview(undefined);
  }

  function chooseProject(onChoose: (item: DesktopProject) => void | Promise<void>) {
    void run(async () => {
      const candidate = await api.chooseProject();
      if (!candidate) return;
      const chosen = await api.addProject({ token: candidate.token });
      layoutUpdates.current++;
      setSettings(previous => !previous || previous.projects.some(item => item.dir === chosen.dir) ? previous
        : { ...previous, projects: [...previous.projects, chosen] });
      await onChoose(chosen);
    });
  }

  function changeMode(next: 'real' | 'demo') {
    if (mode === next) return;
    setMode(next);
    select(undefined);
    setPrompt('');
    imageDraft.reset();
    setComposerContext(emptyComposerContext);
  }

  function startNewChat() {
    if (selected) {
      setPrompt('');
      imageDraft.reset();
      setComposerContext(emptyComposerContext);
    }
    select(null);
    setReviewOpen(false);
    focusRequest.current = true;
    setFocusTick(tick => tick + 1);
  }

  // 侧栏「最近」列全部项目的任务：跨项目时先把当前项目切过去，再打开对话详情。
  function openTask(taskId: string) {
    const task = modeTasks.find(item => item.id === taskId);
    if (!task) return;
    showTask(task);
  }

  function showTask(task: TaskRecord) {
    const taskId = task.id;
    const owner = projects.find(item => item.dir === task.projectDir);
    if (owner && owner.dir !== project?.dir) switchProject(owner);
    else if (owner) setProjectExpanded(owner.dir, true);
    if ((task.kind === 'chat') !== withoutProject) setPrompt('');
    if (taskId !== id) {
      imageDraft.reset();
      setComposerContext(emptyComposerContext);
    }
    select(taskId);
    if (!demo && layout.conversations[taskId]?.unread) {
      void api.updateSidebarItem({ kind: 'conversation', id: taskId, changes: { unread: false } })
        .then(saveLayout, cause => setError(errorText(cause)));
    }
  }

  async function removeProject(dir: string) {
    const { projects: remaining } = await api.removeProject({ dir });
    layoutUpdates.current++;
    setSettings(previous => previous ? { ...previous, projects: remaining } : previous);
    if (dir === project?.dir) {
      if (selection === null) {
        chooseDraftProject();
      } else {
        if (!withoutProject) {
          select(undefined);
          setPrompt('');
          imageDraft.reset();
          setComposerContext(emptyComposerContext);
        }
        setRealDir(remaining[0]?.dir ?? '');
      }
    }
  }

  function toggleReview() {
    setReviewOpen(!reviewVisible);
  }

  function chooseReview(tab: ReviewTab, path = reviewTarget?.path) {
    if (id) setReviewSelection({ taskId: id, tab, path });
  }

  function stopTask(taskId: string) {
    void run(async () => {
      const { task } = await api.cancelTask({ taskId });
      updateTask(task);
    });
  }

  function submit(event?: FormEvent) {
    event?.preventDefault();
    if (busy || !canSend || imageDraft.reading || (!prompt.trim() && !imageDraft.images.length)) return;
    const text = withoutProject ? prompt.trim() : buildTaskPrompt(prompt, composerContext);
    const { planOnly } = composerContext;
    const images = imageDraft.images.length ? imageDraft.images : undefined;
    void run(async () => {
      if (followUpTarget) {
        const { task } = await api.replyToTask({
          taskId: followUpTarget.id,
          message: text,
          planOnly,
          expectedProjectDir: followUpTarget.projectDir,
          maxContextBytes: activeContextPreset.bytes,
          images,
        });
        updateTask(task);
        if (lastUndone === task.id) setLastUndone(undefined);
      } else if (withoutProject) {
        const { task } = await api.startChat({ prompt: text, maxContextBytes: activeContextPreset.bytes, images });
        updateTask(task);
        select(task.id);
      } else if (project) {
        const { task } = await api.startTask({
          projectDir: project.dir,
          prompt: text,
          planOnly,
          maxContextBytes: activeContextPreset.bytes,
          images,
        });
        updateTask(task);
        select(task.id);
      }
      setPrompt('');
      imageDraft.reset();
      setComposerContext(previous => ({ ...previous, references: [] }));
      if (followUpActive) {
        focusRequest.current = true;
        setFocusTick(tick => tick + 1);
      }
    });
  }

  function sendReply(event: FormEvent) {
    event.preventDefault();
    if (busy || !id || !reply.trim()) return;
    void run(async () => {
      const { task } = await api.replyToTask({
        taskId: id,
        message: reply,
        expectedProjectDir: selected?.projectDir,
        maxContextBytes: activeContextPreset.bytes,
      });
      updateTask(task);
      setReply('');
    });
  }

  function taskList(items: TaskRecord[], showPaths = false, highlightSelection = true) {
    return <TaskList tasks={items} selectedId={highlightSelection ? id : undefined} disabled={busy} open={openTask} layout={layout}
      contextMenu={demo ? undefined : setSideMenu} showPaths={showPaths} />;
  }

  function projectRow(item: DesktopProject) {
    const currentProject = project?.dir === item.dir;
    const expanded = projectExpanded(item.dir);
    const items = unsectionedTasks.filter(task => task.projectDir === item.dir);
    const toggle = () => setProjectExpanded(item.dir, !expanded);
    return <ProjectGroup key={item.dir} project={item} current={currentProject} expanded={expanded} tasks={items}
      selectedId={id} disabled={busy} taskList={taskList} contextMenu={demo ? undefined : setSideMenu} toggle={toggle}
      activate={() => {
        if (currentProject && !withoutProject) {
          if (items.length) toggle();
          return;
        }
        switchProject(item);
      }} />;
  }

  const sideTask = sideMenu?.kind === 'conversation' ? modeTasks.find(task => task.id === sideMenu.id) : undefined;
  const sideProject = sideMenu?.kind === 'project' ? projects.find(item => item.dir === sideMenu.id) : undefined;

  return <div className={`shell chat-view${reviewVisible ? ' with-review' : ''}`}>
    <aside className="sidebar" aria-label="项目与任务">
      <div className="brand" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setMenuOpen(false); }}>
        <span className="brand-dir">{project?.dir ?? '尚未选择真实目录'}</span>
        <button className="brand-name" aria-haspopup="menu" aria-expanded={menuOpen} title={project?.dir ?? '尚未选择真实目录'}
          onClick={() => setMenuOpen(open => !open)}><i className="brand-mark"><Icon name="sail" /></i>行舟<Icon name="chevron" /></button>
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
      <nav className="nav-primary" aria-label="快捷入口">
        <button className="nav-item new-chat" disabled={busy} onClick={startNewChat}
          aria-current={!selected ? 'page' : undefined}>
          <Icon name="new" />新聊天
        </button>
        <button className="nav-item" disabled={busy || !selected || withoutProject} aria-pressed={reviewVisible} onClick={toggleReview}
          title={selected ? '查看任务的改动、检查和日志' : '先选择一个任务'}>
          <Icon name="review" />代码审查
        </button>
      </nav>
      <div className="side-scroll">
        <nav className="projects sidebar-block" aria-label="项目">
          <div className="sidebar-block-head">
            <h2>项目</h2>
            {!demo && <button className="icon project-add" disabled={busy || !settings} onClick={() => chooseProject(switchProject)}
              aria-label="选择项目目录" title="选择项目目录"><Icon name="plus" /></button>}
          </div>
          {projects.filter(item => !layout.projects[item.dir]?.sectionId).map(projectRow)}
          {!projects.length && <p className="empty">还没有项目</p>}
        </nav>
        {!demo && layout.sections.map(section => {
          const sectionProjects = projects.filter(item => layout.projects[item.dir]?.sectionId === section.id);
          const sectionTasks = matchingTasks.filter(task => {
            const item = layout.conversations[task.id];
            return item?.sectionId === section.id && !item.archived;
          });
          return (sectionProjects.length > 0 || sectionTasks.length > 0) && <section className="projects sidebar-block sidebar-section" key={section.id}>
            <h2>{section.name}</h2>{sectionProjects.map(projectRow)}{taskList(sectionTasks, true)}
          </section>;
        })}
        <section className="sidebar-block recent">
          <h2>最近</h2>
          {taskList(recentTasks, true, !selectionGrouped)}
          {!recentTasks.length && <p className="empty">{modeTasks.length ? '没有近期会话' : '还没有会话'}</p>}
        </section>
        {!demo && archivedTasks.length > 0 && <details className="archived-chats">
          <summary>已归档 <span>{archivedTasks.length}</span></summary>{taskList(archivedTasks, true)}
        </details>}
      </div>
      <footer className="sidebar-foot">
        <div className="sidebar-foot-row">
          <button className="ghost settings-button" aria-haspopup="dialog" disabled={!settings}
            title={settings?.modelIssue ? '设置（模型尚未配置）' : '设置'}
            onClick={() => { setSettingsTab(undefined); setSettingsOpen(true); }}>
            <Icon name="settings" />
            <span>设置</span>
            {settings?.modelIssue && <i className="settings-warn-dot" aria-hidden="true" />}
          </button>
          {(running > 0 || queued > 0) && (
            <div className="foot-stat"><span>执行 {running} / {demo ? demoConcurrency : settings?.concurrency ?? '—'}</span>{queued > 0 && <span>排队 {queued}</span>}</div>
          )}
        </div>
      </footer>
    </aside>

    <main className="center" aria-label="指令与进度">
        <header className="task-head-bar">
          <div className="task-heading">
            <div className="task-location" title={conversationProject?.dir ?? selected?.projectDir}>
              <Icon name={withoutProject ? 'chat' : 'folder'} /><span>{conversationProjectName}</span>
            </div>
            {selected && <h1 title={`${selectedTitle}\n${selected.id}${selected.workspaceDir ? ` · ${selected.workspaceDir}` : ''}`}>{selectedTitle}</h1>}
            {demo && <span className="mode-label">{selected ? '模拟结果' : '演示模式'}</span>}
          </div>
          <div className="actions">
            {selected && <Status status={selected.status} />}
            {selected && isActive(selected.status) && <button className="ghost danger" disabled={busy} onClick={() => stopTask(selected.id)}>停止</button>}
            {!withoutProject && <button ref={reviewToggle} className="icon toolbar-icon" disabled={busy || !selected} aria-label="切换代码审查" title="切换代码审查"
              aria-controls="task-review" aria-expanded={reviewVisible} onClick={toggleReview}><Icon name="review" /></button>}
          </div>
        </header>
        {selected ? <>
          <Conversation key={selected.id} task={selected} events={events} transcript={current?.transcript ?? emptyTranscript}
            legacySummary={current?.legacySummary} legacyTruncated={current?.legacyTruncated} files={files} checks={checks} checksKnown={checksKnown}
            projectTerminalSeq={matchingResult ? current?.projectTerminalSeq : null}
            expandToolSteps={preferences.expandToolSteps}
            openHtml={!demo && conversationProject ? (path => void run(() => api.openHtmlFile({ projectDir: conversationProject.dir, path }))) : undefined}
            openReview={(tab, path) => {
            chooseReview(tab, path);
            setReviewOpen(true);
          }} />
          {selected.status === 'waiting_input' && <form className="reply" onSubmit={sendReply}>
            <label htmlFor="reply">任务在等你答复</label>
            <div><input id="reply" value={reply} disabled={busy} onChange={event => setReply(event.target.value)} placeholder="输入答复后回车" />
              <button className="primary" disabled={busy || !reply.trim()}>发送</button></div>
          </form>}
        </> : <div className="blank">
          <div className="blank-mark"><Icon name="sail" /></div>
          <h1>新聊天</h1>
          <p>{demo ? '体验模拟任务、答复和检查结果。' : withoutProject ? '直接提问、讨论想法或起草内容。'
            : composerContext.planOnly ? '本轮将在项目中做只读分析。' : '行舟可以读取和修改所选项目中的文件。'}</p>
        </div>}
        {followUpTarget && <PendingInstructions key={followUpTarget.id} instructions={followUpTarget.pendingInstructions ?? []}
          update={async (instructionId, text) => {
            const { task } = await api.updatePendingInstruction({ taskId: followUpTarget.id, instructionId, text });
            updateTask(task);
          }} />}
        <form className="composer" onSubmit={submit}>
          {!demo && <ChatProjectPicker key={id} project={conversationProject} projectDir={selected?.projectDir ?? project?.dir}
            projects={projects} busy={busy || !settings} active={followUpActive}
            choose={item => void run(() => changeChatProject(item))} browse={() => chooseProject(changeChatProject)} />}
          {!withoutProject && <ComposerContextChips value={composerContext} onChange={setComposerContext} disabled={busy} />}
          <DraftImages images={imageDraft.images} remove={imageDraft.remove} disabled={busy} />
          {imageDraft.error && <p className="draft-image-error" role="alert">{imageDraft.error}</p>}
          <textarea ref={promptInput} id="prompt" aria-label="聊天消息" rows={2} value={prompt} disabled={busy || !canSend}
            onChange={event => setPrompt(event.target.value)}
            onPaste={demo ? undefined : imageDraft.paste}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              const shouldSend = preferences.sendKey === 'mod-enter'
                ? event.key === 'Enter' && (event.metaKey || event.ctrlKey)
                : event.key === 'Enter' && !event.shiftKey;
              if (shouldSend) {
                event.preventDefault();
                submit();
              }
            }}
            placeholder={withoutProject ? (selected ? '继续聊天' : '给行舟发消息') : followUpActive
              ? '补充指令，发送后先进入待处理队列'
              : composerContext.planOnly ? '例如：分析任务队列，给出改动计划和验收办法'
                : followUpTarget ? '继续追问或补充修改要求，点左侧「新聊天」开启新对话'
                  : '例如：给任务队列加上排队位置提示，并跑一下相关测试'} />
          <div className="composer-foot">
            {!withoutProject && <ComposerTools key={conversationProject?.dir} value={composerContext} onChange={setComposerContext}
              projectDir={!demo ? conversationProject?.dir : undefined} disabled={busy || !conversationProject} planLocked={followUpActive} />}
            <span className="composer-hint">{withoutProject ? (realTaskIssue || (followUpActive && '当前回复结束后会继续处理排队消息')) : followUpActive ? '当前工具完成后，Agent 会按补充指令继续'
              : !demo && realTaskIssue ? realTaskIssue
                : canSend
                  ? composerContext.planOnly ? '本轮只读 · 可调查和制定计划'
                    : demo ? (preferences.sendKey === 'mod-enter' ? '⌘/Ctrl+Enter 发送 · Enter 换行' : 'Enter 发送 · Shift+Enter 换行')
                      : `${followUpTarget ? '继续当前对话 · ' : ''}${commandHint}`
                  : '请选择真实项目目录。'}</span>
            {!demo && settings && <ModelSwitcher settings={settings} disabled={busy}
              onChange={next => setSettings(previous => previous && { ...previous, ...next })}
              onOpenSettings={() => { setSettingsTab('model'); setSettingsOpen(true); }} />}
            <ContextUsagePopover
              baseline={contextBaseline}
              preset={preferences.contextPreset}
              onPresetChange={contextPreset => setPreferences(previous => ({ ...previous, contextPreset }))}
              task={selected}
              events={events}
              transcript={current?.transcript ?? emptyTranscript}
              legacySummary={current?.legacySummary}
              draftPrompt={prompt}
              modelContextWindow={settings?.providers
                .find(item => item.id === settings.activeProviderId || item.active)
                ?.models.find(item => item.id === settings.model.name)?.contextWindow}
              disabled={busy}
            />
            <button className="primary send-task" aria-label="发送消息"
              title={preferences.sendKey === 'mod-enter' ? '发送消息（⌘/Ctrl+Enter）' : '发送消息（Enter）'}
              disabled={busy || !canSend || imageDraft.reading || (!prompt.trim() && !imageDraft.images.length)}>
              发送<Icon name="send" />
            </button>
          </div>
        </form>
        {(selectionExpired || historyNotice) && <p role="status" className="empty">{expiredTaskMessage}</p>}
        {conversationError && <p role="alert" className="bubble error">{conversationError}</p>}
      </main>

      <aside id="task-review" className="review" aria-label="执行结果" hidden={!reviewVisible}>
        {selected ? <>
          <header className="review-head">
            <h2>代码审查</h2>
            <div className="actions">
              {(demo ? selected.status === 'completed' && files.length > 0 : !isActive(selected.status)) && <button className="ghost" disabled={busy} onClick={() => void run(async () => {
                setPreview({ id: selected.id, value: await api.previewUndo({ taskId: selected.id }) });
              })}>撤销改动</button>}
              <button className="icon toolbar-icon" aria-label="关闭代码审查" title="关闭代码审查" onClick={() => {
                setReviewOpen(false);
                reviewToggle.current?.focus();
              }}><Icon name="close" /></button>
            </div>
          </header>
          {!demo && lastUndone === selected.id && <p role="status" className="empty">已撤销此任务的改动。</p>}
          {detailError && <p role="alert" className="bubble error">{detailError}</p>}
          {firstAvailableSeq > 1 && <p role="status" className="empty">早期事件已裁剪，当前从第 {firstAvailableSeq} 条事件开始。</p>}
          <Review events={events} files={files} checks={checks} checksKnown={checksKnown}
            tab={reviewTarget?.tab ?? '改动'} onTabChange={chooseReview} path={reviewTarget?.path}
            onPathChange={path => chooseReview('改动', path)} />
        </> : null}
      </aside>

    {sideMenu && (sideTask || sideProject) && <SidebarMenu key={`${sideMenu.kind}:${sideMenu.id}`} anchor={sideMenu} layout={layout}
      name={sideProject?.name ?? layout.conversations[sideMenu.id]?.name ?? (sideTask?.prompt.split('\n')[0] || '图片')}
      item={(sideProject ? layout.projects : layout.conversations)[sideMenu.id] ?? {}}
      running={!!sideTask && isActive(sideTask.status)} api={api} close={closeSideMenu} run={run} saveLayout={saveLayout}
      dialog={setSideDialog} removeProject={dir => setSideDialog({
        title: '移除项目', detail: `将从侧栏移除「${sideProject?.name}」并解除目录绑定。`, danger: true,
        confirm: () => removeProject(dir),
      })}
      deleted={taskId => {
        taskUpdates.current++;
        setTasks(previous => previous.filter(task => task.id !== taskId));
        if (taskId === id) select(null);
        setSideNotice('会话已删除');
      }} open={task => { updateTask(task); showTask(task); }} notify={setSideNotice} />}
    {sideDialog && <SidebarDialog request={sideDialog} close={() => setSideDialog(undefined)} />}
    {sideNotice && <p role="status" className="sidebar-notice">{sideNotice}</p>}

    {settingsOpen && settings && <ModelSettingsDialog settings={settings} initialTab={settingsTab}
      preferences={preferences} onPreferencesChange={setPreferences}
      onChange={next => setSettings(previous => previous && { ...previous, ...next })}
      close={() => setSettingsOpen(false)} />}

    {preview && <UndoDialog preview={preview.value} busy={busy} error={error} close={() => { setPreview(undefined); setError(''); }}
      confirm={() => void run(async () => {
        const result = await api.undoTask({ taskId: preview.id,
          expectedResultRevision: preview.value.kind === 'ready' ? preview.value.resultRevision : undefined });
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
