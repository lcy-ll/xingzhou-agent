/** 集中状态管理 Hook：协议 v1 状态同步、35ms 流式合批、待发指令队列、工具步骤与项目管理。 */

import { useChatExport } from './useChatExport';
import { useOutputFiles } from './useOutputFiles';
import { useProjects } from './useProjects';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ProtocolError,
  engineCall,
  engineHello,
  loadUiPrefs,
  notifyNative,
  restartEngine,
  saveUiPrefs,
  subscribeEngineEvents,
} from '../bridge';
import { supportsReasoningTier } from '../types';
import type {
  ApprovalDecision,
  PermissionMode,
  ApprovalRequest,
  ChatRecord,
  CommandOutput,
  ComposerContext,
  ContextUsage,
  DraftImage,
  FileDiff,
  HelloResult,
  MessageRecord,
  ModelInfo,
  Notice,
  PendingInstructionItem,
  ProjectRecord,
  ReasoningTier,
  RetryDraft,
  SideQuoteContext,
  TaskActivity,
  TaskEvent,
  TaskInfo,
  TaskResult,
  ToolStepRecord,
  UiPrefs,
  WebSource,
} from '../types';
import { useSettings } from './useSettings';
import { useTasks } from './useTasks';
import { useChats } from './useChats';
import { restoreRetryContent } from '../retryDraft';
import { applyThemeMode } from '../theme';

const EMPTY_IMAGES: DraftImage[] = [];
const EMPTY_PENDING: PendingInstructionItem[] = [];
const NEW_CHAT_KEY = '__new__';

interface RetrySession {
  taskId: string;
  scenario?: string;
  previous: { text: string; images: DraftImage[]; context: ComposerContext };
}

/** 输入框空的上下文默认值。 */
export const EMPTY_COMPOSER_CONTEXT: ComposerContext = {
  references: [],
  goal: '',
  planOnly: false,
  quote: '',
};

/** 界面外观与交互偏好的默认配置。 */
export const DEFAULT_UI_PREFS: UiPrefs = {
  theme: 'system',
  fontSize: 13,
  codeFontSize: 12,
  readingWidth: 780,
  sendKey: 'enter',
  expandToolSteps: false,
  fullAccess: false,
  notifications: true,
  reasoningEffort: '',
};

/** 判断任务状态是否仍处于排队或运行中的活跃阶段。 */
function isTaskActive(status?: string): boolean {
  return status === 'queued' || status === 'running';
}

/** 将引用文本、用户输入、任务目标与项目文件引用组装为最终发送给引擎的提示词。 */
export function buildPromptWithContext(rawText: string, ctx: ComposerContext): string {
  const parts: string[] = [];
  if (ctx.quote?.trim()) {
    const quotedLines = ctx.quote
      .trim()
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    parts.push(quotedLines);
  }
  const trimmed = rawText.trim();
  if (trimmed) parts.push(trimmed);
  if (ctx.goal.trim()) {
    parts.push(`任务目标：${ctx.goal.trim()}`);
  }
  if (ctx.references.length > 0) {
    const lines = ctx.references.map(
      (ref) => `- ${ref.kind === 'directory' ? '文件夹' : '文件'} ${JSON.stringify(ref.path)}`,
    );
    parts.push(['任务引用（项目相对路径，请按需通过文件工具读取）：', ...lines].join('\n'));
  }
  return parts.join('\n\n');
}

/** 将字号、阅读宽度与主题模式同步写入文档根元素 CSS 变量。 */
function applyPrefsToDocument(prefs: UiPrefs): void {
  const root = document.documentElement;
  root.style.setProperty('--ui-font-size', `${prefs.fontSize}px`);
  root.style.setProperty('--code-font-size', `${prefs.codeFontSize}px`);
  root.style.setProperty('--reading-width-pref', `${prefs.readingWidth}px`);
  applyThemeMode(prefs.theme);
}

/** 桌面端核心状态总控 Hook：维护引擎连接、会话/项目/任务数据与所有用户交互动作。 */
export function useEngine() {
  const [hello, setHello] = useState<HelloResult | null>(null);
  const [connected, setConnected] = useState(false);
  const [bootstrapped, setBootstrapped] = useState(false);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [chats, setChats] = useState<ChatRecord[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const chatListRef = useRef(chats);
  chatListRef.current = chats;
  const creatingChatRef = useRef(false);

  const [messagesByChat, setMessagesByChat] = useState<Record<string, MessageRecord[]>>({});
  const messagesByChatRef = useRef(messagesByChat);
  messagesByChatRef.current = messagesByChat;
  const { activityByTask, setActivityByTask, flushDeltas, scheduleDelta } = useTasks(setMessagesByChat);
  const [tasksById, setTasksById] = useState<Record<string, TaskInfo>>({});
  const [resultsByTask, setResultsByTask] = useState<Record<string, TaskResult>>({});
  const [toolStatusByChat, setToolStatusByChat] = useState<Record<string, { name: string; status: string } | null>>({});
  const [toolStepsByTask, setToolStepsByTask] = useState<Record<string, ToolStepRecord[]>>({});
  const [pendingApprovalByTask, setPendingApprovalByTask] = useState<Record<string, ApprovalRequest | null>>({});
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [activeModelId, setActiveModelId] = useState<string | null>(null);
  const [savedReasoning, setReasoningOverride] = useState<ReasoningTier>('');
  const selectedModel = models.find((model) => model.id === activeModelId);
  const reasoningOverride = supportsReasoningTier(selectedModel, savedReasoning) ? savedReasoning : '';
  const [draftTextByChat, setDraftTextByChat] = useState<Record<string, string>>({});
  const [draftImagesByChat, setDraftImagesByChat] = useState<Record<string, DraftImage[]>>({});
  const [contextByChat, setContextByChat] = useState<Record<string, ComposerContext>>({});
  const [retryByChat, setRetryByChat] = useState<Record<string, RetrySession>>({});
  const [pendingByChat, setPendingByChat] = useState<Record<string, PendingInstructionItem[]>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const [uiPrefs, setUiPrefs] = useState<UiPrefs>(DEFAULT_UI_PREFS);
  const [composerFocusSeq, setComposerFocusSeq] = useState(0);
  const [sideChatId, setSideChatId] = useState<string | null>(null);
  const [sideActiveTaskId, setSideActiveTaskId] = useState<string | null>(null);
  const [sideQuote, setSideQuote] = useState<SideQuoteContext | null>(null);
  const sideChatIdRef = useRef<string | null>(null);
  const sideQuoteSentRef = useRef(false);
  sideChatIdRef.current = sideChatId;

  const activeChatRef = useRef<string | null>(null);
  const preferredChatRef = useRef<string | null>(null);
  const chatLoadGenRef = useRef(0);
  const lastSeqRef = useRef<Record<string, number>>({});
  const tasksRef = useRef<Record<string, TaskInfo>>({});
  const helloRef = useRef<HelloResult | null>(null);
  const pendingRef = useRef<Record<string, PendingInstructionItem[]>>({});
  const uiPrefsRef = useRef<UiPrefs>(DEFAULT_UI_PREFS);
  const pendingApprovalRef = useRef<Record<string, ApprovalRequest | null>>({});
  const noticeTimerRef = useRef<number | null>(null);
  const imageCacheRef = useRef<Map<string, string>>(new Map());
  const retryRequestRef = useRef(0);
  const sendingDraftRef = useRef(new Set<string>());
  const composerStateRef = useRef({ draftTextByChat, draftImagesByChat, contextByChat, retryByChat });
  const dispatchDirectRef = useRef<
    ((chatId: string, text: string, images: DraftImage[], ctx: ComposerContext, scenario?: string, retryTaskId?: string) => Promise<boolean>) | null
  >(null);

  activeChatRef.current = activeChatId;
  tasksRef.current = tasksById;
  helloRef.current = hello;
  pendingRef.current = pendingByChat;
  uiPrefsRef.current = uiPrefs;
  pendingApprovalRef.current = pendingApprovalByTask;
  composerStateRef.current = { draftTextByChat, draftImagesByChat, contextByChat, retryByChat };

  /** 在顶部通知条显示提示消息，非持久通知 4.5 秒后自动消失。 */
  const raiseNotice = useCallback((level: Notice['level'], message: string, persistent = false) => {
    setNotice({ level, message, persistent });
    if (noticeTimerRef.current) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    if (!persistent) {
      noticeTimerRef.current = window.setTimeout(() => {
        setNotice((prev) => (prev && !prev.persistent ? null : prev));
      }, 4500);
    }
  }, []);

  /** 立即关闭当前顶部通知条并清理自动消失定时器。 */
  const dismissNotice = useCallback(() => {
    if (noticeTimerRef.current) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setNotice(null);
  }, []);

  /** 将协议错误或运行时异常按严重级别转为中文通知提示。 */
  const reportError = useCallback(
    (err: unknown) => {
      if (err instanceof ProtocolError) {
        const warnCodes = new Set([
          'busy',
          'model_image_unsupported',
          'project_required',
          'undo_conflict',
          'model_not_configured',
        ]);
        raiseNotice(warnCodes.has(err.code) ? 'warn' : 'error', err.message);
      } else if (err instanceof Error) {
        raiseNotice('error', err.message);
      } else {
        raiseNotice('error', '操作失败，请稍后重试。');
      }
    },
    [raiseNotice],
  );

  /** 拉取并缓存指定任务的执行产物（文件 diff、搜索来源、用量与命令输出）。 */
  const fetchTaskResult = useCallback(async (taskId: string) => {
    try {
      const res = await engineCall<TaskResult>('task.result', { taskId });
      if (res && res.taskId) {
        setResultsByTask((prev) => ({ ...prev, [res.taskId]: res }));
        return res;
      }
    } catch {
      // ignore
    }
  }, []);

  /** 从引擎刷新单条会话元数据并同步到侧栏列表。 */
  const refreshChat = useCallback(async (chatId: string) => {
    try {
      const updated = await engineCall<ChatRecord>('chat.get', { chatId });
      if (updated && updated.id && !updated.hidden) {
        setChats((prev) => {
          const exists = prev.some((c) => c.id === updated.id);
          return exists ? prev.map((c) => (c.id === updated.id ? updated : c)) : [updated, ...prev];
        });
      }
    } catch {
      // ignore
    }
  }, []);

  /** 订阅指定任务的增量事件流，若遇事件断层（event_gap）则自动拉取快照恢复。 */
  const subscribeTask = useCallback(async (taskId: string, afterSeq: number) => {
    try {
      await engineCall('task.subscribe', { taskId, afterSeq });
    } catch (err) {
      if (err instanceof ProtocolError && err.code === 'event_gap') {
        const task = tasksRef.current[taskId];
        if (task) {
          void recoverTaskSnapshot(task.chatId, taskId, true);
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 通过 task.get 恢复任务最新状态、助手消息、挂起审批与产物，并在活跃时重新订阅。 */
  const recoverTaskSnapshot = useCallback(
    async (chatId: string, taskId: string, subscribeIfActive: boolean) => {
      try {
        const snap = await engineCall<{
          task: TaskInfo;
          assistantMessage: MessageRecord;
          lastSeq: number;
          pendingApproval?: ApprovalRequest | null;
        }>('task.get', { taskId });
        if (!snap?.task) return;

        tasksRef.current = { ...tasksRef.current, [snap.task.id]: snap.task };
        setTasksById((prev) => ({ ...prev, [snap.task.id]: snap.task }));
        setPendingApprovalByTask((prev) => ({ ...prev, [snap.task.id]: snap.pendingApproval || null }));
        lastSeqRef.current[taskId] = Math.max(lastSeqRef.current[taskId] || 0, snap.lastSeq || 0);

        if (snap.assistantMessage) {
          setMessagesByChat((prev) => {
            const list = prev[chatId] || [];
            const idx = list.findIndex((m) => m.id === snap.assistantMessage.id);
            if (idx < 0) return prev;
            const next = list.slice();
            next[idx] = { ...next[idx], ...snap.assistantMessage };
            return { ...prev, [chatId]: next };
          });
        }
        await fetchTaskResult(taskId);
        if (subscribeIfActive && isTaskActive(snap.task.status)) {
          await subscribeTask(taskId, snap.lastSeq || 0);
        }
      } catch {
        // ignore
      }
    },
    [fetchTaskResult, subscribeTask],
  );

  /** 切换当前活动会话：分页加载完整消息、清除未读并恢复最新或运行中任务状态。 */
  const selectChat = useCallback(
    async (chatId: string) => {
      flushDeltas();
      preferredChatRef.current = chatId;
      setActiveChatId(chatId);
      const gen = ++chatLoadGenRef.current;

      const collected: MessageRecord[] = [];
      let cursor: string | null = null;
      const limit = helloRef.current?.limits.maxPageSize || 50;
      try {
        do {
          const params: Record<string, unknown> = { chatId, limit };
          if (cursor) params.cursor = cursor;
          const page = await engineCall<{ items: MessageRecord[]; nextCursor: string | null }>('chat.messages', params);
          if (gen !== chatLoadGenRef.current) return;
          if (Array.isArray(page.items)) collected.push(...page.items);
          cursor = page.nextCursor || null;
        } while (cursor);

        if (gen !== chatLoadGenRef.current) return;
        setMessagesByChat((prev) => ({ ...prev, [chatId]: collected }));

        const chatMeta = await engineCall<ChatRecord>('chat.get', { chatId }).catch(() => null);
        if (gen !== chatLoadGenRef.current) return;
        if (chatMeta?.unread) {
          void engineCall<ChatRecord>('chat.setUnread', { chatId, unread: false })
            .then((u) => setChats((prev) => prev.map((c) => (c.id === u.id ? u : c))))
            .catch(() => {});
        }
        const activeId = chatMeta?.activeTaskId || null;
        if (activeId) {
          await recoverTaskSnapshot(chatId, activeId, true);
        }
        for (let i = collected.length - 1; i >= 0; i -= 1) {
          const msg = collected[i];
          if (msg.role === 'assistant' && msg.taskId) {
            if (msg.taskId !== activeId) {
              await recoverTaskSnapshot(chatId, msg.taskId, false);
            }
            break;
          }
        }
      } catch (err) {
        reportError(err);
      }
    },
    [flushDeltas, recoverTaskSnapshot, reportError],
  );

  /** 记住当前打开的会话并写入本地偏好文件，应用下次启动时恢复到该会话。 */
  const rememberLastChat = useCallback((chatId: string) => {
    if (!chatId || uiPrefsRef.current.lastChatId === chatId) return;
    const next: UiPrefs = { ...uiPrefsRef.current, lastChatId: chatId };
    uiPrefsRef.current = next;
    setUiPrefs(next);
    void saveUiPrefs(next);
  }, []);

  /** 重新获取引擎握手能力与模型列表，用于设置页保存提供商后刷新可选模型。 */
  const refreshModelsAndHello = useCallback(async (nextHello?: HelloResult) => {
    try {
      const h = nextHello || (await engineHello());
      setHello(h);
      setConnected(true);
      if (h.capabilities.modelSettings) {
        const [mList, mSetting] = await Promise.all([
          engineCall<ModelInfo[]>('model.list'),
          engineCall<{ modelId: string | null }>('model.settings.get'),
        ]);
        setModels(Array.isArray(mList) ? mList : []);
        setActiveModelId(mSetting?.modelId ?? null);
      } else {
        setModels([]);
        setActiveModelId(null);
      }
    } catch {
      // ignore
    }
  }, []);

  /** 握手成功后初始化全量前端状态（项目、模型、分页会话列表并选中默认会话）。 */
  const bootstrapFromHello = useCallback(
    async (h: HelloResult) => {
      setHello(h);
      setConnected(true);
      dismissNotice();
      lastSeqRef.current = {};
      if (!h.capabilities.persistence) {
        setProjects([]);
        setChats([]);
        setActiveChatId(null);
        setMessagesByChat({});
        setTasksById({});
        setResultsByTask({});
        setToolStatusByChat({});
        setToolStepsByTask({});
        setRetryByChat({});
      } else {
        setTasksById({});
        setToolStatusByChat({});
      }

      try {
        const [projList, mList, mSetting] = await Promise.all([
          h.capabilities.projects ? engineCall<ProjectRecord[]>('project.list') : Promise.resolve([]),
          h.capabilities.modelSettings ? engineCall<ModelInfo[]>('model.list') : Promise.resolve([]),
          h.capabilities.modelSettings
            ? engineCall<{ modelId: string | null }>('model.settings.get')
            : Promise.resolve({ modelId: null }),
        ]);
        setProjects(Array.isArray(projList) ? projList : []);
        setModels(Array.isArray(mList) ? mList : []);
        setActiveModelId(mSetting?.modelId ?? null);

        if (h.capabilities.chats) {
          const allChats: ChatRecord[] = [];
          let cursor: string | null = null;
          const limit = h.limits.maxPageSize || 50;
          do {
            const params: Record<string, unknown> = { limit };
            if (cursor) params.cursor = cursor;
            const page = await engineCall<{ items: ChatRecord[]; nextCursor: string | null }>('chat.list', params);
            if (Array.isArray(page.items)) allChats.push(...page.items);
            cursor = page.nextCursor || null;
          } while (cursor);
          setChats(allChats);

          const nonArchived = allChats.filter((c) => !c.archived);
          if (allChats.length > 0) {
            const preferred = preferredChatRef.current;
            const pool = nonArchived.length > 0 ? nonArchived : allChats;
            const sorted = [...pool].sort((a, b) => {
              if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
              return (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt);
            });
            // 优先恢复上次关闭时打开的会话；找不到该会话（已删除等）时回退到原来的排序首选。
            const storedLast = preferred || (await loadUiPrefs()).lastChatId || '';
            const targetId =
              h.capabilities.persistence && storedLast && allChats.some((c) => c.id === storedLast)
                ? storedLast
                : sorted[0].id;
            await selectChat(targetId);
          } else {
            setActiveChatId(null);
          }
        }
      } catch (err) {
        reportError(err);
      } finally {
        setBootstrapped(true);
      }
    },
    [dismissNotice, reportError, selectChat],
  );

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const handleSystemThemeChange = () => {
      if (uiPrefsRef.current.theme === 'system') {
        applyThemeMode('system');
      }
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handleSystemThemeChange);
      return () => mql.removeEventListener('change', handleSystemThemeChange);
    }
    mql.addListener(handleSystemThemeChange);
    return () => mql.removeListener(handleSystemThemeChange);
  }, []);

  // 记住当前打开的会话，应用下次启动时恢复关闭前的页面。
  useEffect(() => {
    if (activeChatId) rememberLastChat(activeChatId);
  }, [activeChatId, rememberLastChat]);

  useEffect(() => {
    void loadUiPrefs().then((prefs) => {
      setUiPrefs(prefs);
      setReasoningOverride(prefs.reasoningEffort || '');
      applyPrefsToDocument(prefs);
    });

    const unsub = subscribeEngineEvents({
      onConnected: (h) => void bootstrapFromHello(h),
      onDisconnected: (reason) => {
        flushDeltas();
        setConnected(false);
        raiseNotice('error', reason || 'Go 引擎已断开连接，可点击重新连接恢复。', true);
      },
      onEvent: (event: TaskEvent) => {
        const prevSeq = lastSeqRef.current[event.taskId] || 0;
        if (event.seq <= prevSeq) return;
        lastSeqRef.current[event.taskId] = event.seq;

        const task = tasksRef.current[event.taskId];
        const chatId = task?.chatId || activeChatRef.current;
        if (!chatId) return;

        switch (event.type) {
          case 'chat.title':
            setChats(prev => prev.map(c => c.id === chatId ? {...c,title: String(event.data.title)} : c));
            break;
          case 'task.status': {
            const status = String(event.data.status || '') as TaskInfo['status'];
            if (task && status) {
              setTasksById((prev) => ({ ...prev, [task.id]: { ...task, status } }));
            }
            break;
          }
          case 'message.delta': {
            const messageId = String(event.data.messageId || task?.assistantMessageId || '');
            const text = String(event.data.text || '');
            if (messageId && text) scheduleDelta(chatId, messageId, text);
            break;
          }
          case 'tool.status': {
            const name = String(event.data.name || '');
            const detail = typeof event.data.detail === 'string' ? event.data.detail : undefined;
            const output = typeof event.data.output === 'string' ? event.data.output : undefined;
            const added = typeof event.data.added === 'number' ? event.data.added : undefined;
            const removed = typeof event.data.removed === 'number' ? event.data.removed : undefined;
            const status = String(event.data.status || '') as ToolStepRecord['status'];
            if (name !== 'thinking') {
              setToolStatusByChat((prev) => ({
                ...prev,
                [chatId]: status === 'running' ? { name, status } : null,
              }));
            }
            setToolStepsByTask((prev) => {
              const list = [...(prev[event.taskId] || [])];
              if (status === 'running') {
                list.push({ id: `${event.seq}`, name, detail, output, added, removed, status: 'running', at: event.at });
              } else {
                const runningIdx = [...list].reverse().findIndex((s) => s.name === name && s.status === 'running');
                if (runningIdx >= 0) {
                  const realIdx = list.length - 1 - runningIdx;
                  const prevStep = list[realIdx];
                  list[realIdx] = {
                    ...prevStep,
                    status: status === 'failed' ? 'failed' : 'completed',
                    detail: detail || prevStep.detail,
                    output: output || prevStep.output,
                    added: added ?? prevStep.added,
                    removed: removed ?? prevStep.removed,
                  };
                } else {
                  list.push({
                    id: `${event.seq}`,
                    name,
                    detail,
                    output,
                    added,
                    removed,
                    status: status === 'failed' ? 'failed' : 'completed',
                    at: event.at,
                  });
                }
              }
              return { ...prev, [event.taskId]: list };
            });
            break;
          }
          case 'search.source': {
            const src = event.data as unknown as WebSource;
            if (src?.url) {
              setResultsByTask((prev) => {
                const cur = prev[event.taskId] || { taskId: event.taskId, files: [], sources: [], undo: 'unavailable' };
                const sources = [...cur.sources.filter((s) => s.url !== src.url), src];
                return { ...prev, [event.taskId]: { ...cur, sources } };
              });
            }
            break;
          }
          case 'file.preview': {
            const diff = event.data as unknown as FileDiff;
            if (diff?.path) {
              setResultsByTask((prev) => {
                const cur = prev[event.taskId] || { taskId: event.taskId, files: [], sources: [], undo: 'unavailable' };
                const files = [...cur.files.filter((f) => f.path !== diff.path), diff];
                return { ...prev, [event.taskId]: { ...cur, files } };
              });
            }
            break;
          }
          case 'task.usage': {
            const usage = event.data as unknown as ContextUsage;
            setResultsByTask((prev) => {
              const cur = prev[event.taskId] || { taskId: event.taskId, files: [], sources: [], undo: 'unavailable' };
              return { ...prev, [event.taskId]: { ...cur, usage } };
            });
            break;
          }
          case 'command.result': {
            const cmd = event.data as unknown as CommandOutput;
            setResultsByTask((prev) => {
              const cur = prev[event.taskId] || { taskId: event.taskId, files: [], sources: [], undo: 'unavailable' };
              const commands = [...(cur.commands || []).slice(-15), cmd];
              return { ...prev, [event.taskId]: { ...cur, commands } };
            });
            break;
          }
          case 'task.activity': {
            const act = event.data as unknown as TaskActivity;
            if (act?.phase) {
              setActivityByTask((prev) => ({ ...prev, [event.taskId]: act }));
            }
            break;
          }
          case 'approval.required': {
            const req = event.data as unknown as ApprovalRequest;
            if (req?.id) {
              setPendingApprovalByTask((prev) => ({ ...prev, [event.taskId]: req }));
              if (uiPrefsRef.current.notifications !== false && (document.hidden || !document.hasFocus())) {
                const title = req.tool === 'ask_user' ? '行舟 · 模型需要你回答' : '行舟 · 等待你的确认';
                const body =
                  req.tool === 'ask_user'
                    ? req.detail || req.target || '请在对话中回答问题'
                    : `${req.action || '请求授权'}${req.target ? `：${req.target}` : ''}`;
                void notifyNative(title, body.slice(0, 180));
              }
            }
            break;
          }
          case 'approval.resolved': {
            setPendingApprovalByTask((prev) => ({ ...prev, [event.taskId]: null }));
            break;
          }
          case 'task.finished': {
            flushDeltas();
            setToolStatusByChat((prev) => ({ ...prev, [chatId]: null }));
            setActivityByTask((prev) => ({ ...prev, [event.taskId]: null }));
            setPendingApprovalByTask((prev) => ({ ...prev, [event.taskId]: null }));
            const status = String(event.data.status || 'completed') as TaskInfo['status'];
            const errObj = event.data.error as { code?: string; message?: string } | undefined;
            const err = errObj ? { code: errObj.code || 'internal_error', message: errObj.message || '执行失败' } : undefined;
            if (task) {
              setTasksById((prev) => ({ ...prev, [task.id]: { ...task, status, error: err } }));
            }
            const { durationMs, toolStepCount } = event.data;
            if (typeof durationMs === 'number' || typeof toolStepCount === 'number') {
              setMessagesByChat((prev) => ({
                ...prev,
                [chatId]: (prev[chatId] || []).map((msg) =>
                  msg.role === 'assistant' && msg.taskId === event.taskId
                    ? {
                        ...msg,
                        durationMs: typeof durationMs === 'number' ? durationMs : msg.durationMs,
                        toolStepCount: typeof toolStepCount === 'number' ? toolStepCount : msg.toolStepCount,
                      }
                    : msg,
                ),
              }));
            }
            setChats((prev) =>
              prev.map((c) => (c.id === chatId && c.activeTaskId === event.taskId ? { ...c, activeTaskId: null } : c)),
            );
            setSideActiveTaskId((prev) => (prev === event.taskId ? null : prev));
            if (err) raiseNotice('error', err.message);
            if (uiPrefsRef.current.notifications !== false && (document.hidden || !document.hasFocus())) {
              const title = chatListRef.current.find((c) => c.id === chatId)?.title || '当前对话';
              if (status === 'completed') {
                void notifyNative('行舟 · 任务完成', `${title}：本轮任务已完成`);
              } else if (status === 'failed') {
                void notifyNative('行舟 · 任务失败', `${title}：${err?.message || '执行失败'}`);
              } else if (status === 'interrupted') {
                void notifyNative('行舟 · 任务中断', `${title}：运行已中断`);
              }
            }
            void fetchTaskResult(event.taskId);
            void refreshChat(chatId);

            // 若当前会话有排队的补充指令且任务正常结束，自动取出下一条发送。
            if (status === 'completed' && !task?.teamId) {
              const queued = pendingRef.current[chatId] || [];
              if (queued.length > 0) {
                const [nextItem, ...rest] = queued;
                setPendingByChat((prev) => ({ ...prev, [chatId]: rest }));
                window.setTimeout(() => {
                  void dispatchDirectRef.current?.(
                    chatId,
                    nextItem.text,
                    nextItem.images,
                    nextItem.context,
                    nextItem.scenario,
                  );
                }, 60);
              }
            }
            break;
          }
          case 'task.undo': {
            setResultsByTask((prev) => {
              const cur = prev[event.taskId];
              if (!cur) return prev;
              return { ...prev, [event.taskId]: { ...cur, undo: event.data.status as TaskResult['undo'], files: cur.files.map(f => f.path === event.data.path ? {...f, undone:true} : f) } };
            });
            break;
          }
          default:
            break;
        }
      },
      onSubscriptionError: (taskId, err) => {
        if (err.code === 'event_gap') {
          const task = tasksRef.current[taskId];
          if (task) void recoverTaskSnapshot(task.chatId, taskId, true);
        } else {
          raiseNotice('error', err.message || '事件订阅中断');
        }
      },
    });

    void engineHello()
      .then((h) => bootstrapFromHello(h))
      .catch((err) => {
        setConnected(false);
        raiseNotice('error', err instanceof Error ? err.message : '无法连接本地 Go 引擎。', true);
      });

    return () => {
      unsub();
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    };
  }, [bootstrapFromHello, fetchTaskResult, flushDeltas, raiseNotice, recoverTaskSnapshot, refreshChat, scheduleDelta]);

  // ---------- 项目与会话操作 ----------

  /** 重启底层 Go 引擎并清空图片缓存，重新执行全量初始化。 */
  const handleRestartEngine = useCallback(async () => {
    setConnected(false);
    raiseNotice('info', '正在重启本地 Go 引擎…');
    imageCacheRef.current.clear();
    try {
      const h = await restartEngine();
      await bootstrapFromHello(h);
    } catch (err) {
      reportError(err);
    }
  }, [bootstrapFromHello, raiseNotice, reportError]);

  /** 判断指定会话是否仍是未发送消息、未写草稿、未改标题的空白新聊天。 */
  const isUntouchedBlankChat = useCallback((chat: ChatRecord | undefined, projectId: string | null) => {
    if (!chat || chat.archived || chat.hidden || chat.botModelId || chat.activeTaskId) return false;
    if ((chat.projectId ?? null) !== projectId) return false;
    if ((chat.title || '新聊天') !== '新聊天') return false;
    const messages = messagesByChatRef.current[chat.id];
    if (!messages || messages.length > 0) return false;
    const { draftTextByChat, draftImagesByChat, contextByChat, retryByChat } = composerStateRef.current;
    if ((draftTextByChat[chat.id] || '').trim()) return false;
    if ((draftImagesByChat[chat.id]?.length ?? 0) > 0) return false;
    const ctx = contextByChat[chat.id];
    if (ctx && (ctx.references.length > 0 || ctx.goal.trim() || ctx.planOnly || ctx.quote.trim())) return false;
    if (retryByChat[chat.id]) return false;
    if ((pendingRef.current[chat.id]?.length ?? 0) > 0) return false;
    return true;
  }, []);

  /** 创建一条新聊天并自动设为当前活动会话，默认继承当前项目绑定；当前已是未动过的空白新聊天时保持原页不重复创建。 */
  const createNewChat = useCallback(
    async (explicitProjectId?: string | null) => {
      if (creatingChatRef.current) return;
      const current = chatListRef.current.find((c) => c.id === activeChatRef.current);
      const projectId = explicitProjectId !== undefined ? explicitProjectId : (current?.projectId ?? null);
      if (isUntouchedBlankChat(current, projectId ?? null)) return;
      creatingChatRef.current = true;
      try {
        const created = await engineCall<ChatRecord>('chat.create', { projectId });
        preferredChatRef.current = created.id;
        setChats((prev) => [created, ...prev]);
        setMessagesByChat((prev) => ({ ...prev, [created.id]: [] }));
        setActiveChatId(created.id);
      } catch (err) {
        reportError(err);
      } finally {
        creatingChatRef.current = false;
      }
    },
    [isUntouchedBlankChat, reportError],
  );

  /** 修改指定会话绑定的项目目录（会话执行中由引擎拒绝）。 */
  const setChatProject = useCallback(
    async (chatId: string, projectId: string | null) => {
      try {
        const updated = await engineCall<ChatRecord>('chat.setProject', { chatId, projectId });
        setChats((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      } catch (err) {
        reportError(err);
      }
    },
    [reportError],
  );

  /** 修改当前活动会话绑定的项目目录；尚无活动会话时自动新建。 */
  const setActiveChatProject = useCallback(
    async (projectId: string | null) => {
      const chatId = activeChatRef.current;
      if (!chatId) {
        await createNewChat(projectId);
        return;
      }
      await setChatProject(chatId, projectId);
    },
    [createNewChat, setChatProject],
  );

  const {pickAndAddProject, pickAndAddProjectForChat, renameProject, removeProject, revealProject, archiveProjectChats, listProjectFiles} = useProjects({chats, setChats, setProjects, setActiveChatProject, setChatProject, raiseNotice, reportError});
  const {renameChat, togglePinChat, toggleArchiveChat, toggleUnreadChat} = useChats(setChats, raiseNotice, reportError);
  /** 从指定会话或任务节点分叉出一条新聊天分支并切换过去。 */
  const forkChat = useCallback(
    async (chatId: string, taskId?: string, rollback = false) => {
      try {
        const created = await engineCall<ChatRecord>('chat.fork', { chatId, taskId, rollback });
        setChats((prev) => [created, ...prev]);
        await selectChat(created.id);
        raiseNotice('info', '已创建聊天分支。');
      } catch (err) {
        reportError(err);
      }
    },
    [raiseNotice, reportError, selectChat],
  );

  const {copyChatPart, exportChatMarkdown} = useChatExport({messagesByChat, raiseNotice, reportError});
  /** 删除指定会话及其本地消息与草稿缓存，并在必要时切到下一个可用会话。 */
  const deleteChat = useCallback(
    async (chatId: string) => {
      try {
        await engineCall('chat.delete', { chatId });
        setChats((prev) => {
          const remaining = prev.filter((c) => c.id !== chatId);
          if (activeChatRef.current === chatId) {
            const nextId = remaining.find((c) => !c.archived)?.id ?? remaining[0]?.id ?? null;
            if (nextId) void selectChat(nextId);
            else setActiveChatId(null);
          }
          return remaining;
        });
        setMessagesByChat((prev) => {
          const copy = { ...prev };
          delete copy[chatId];
          return copy;
        });
        setDraftTextByChat(({ [chatId]: _text, ...prev }) => prev);
        setDraftImagesByChat(({ [chatId]: _images, ...prev }) => prev);
        setContextByChat(({ [chatId]: _context, ...prev }) => prev);
        setRetryByChat(({ [chatId]: _retry, ...prev }) => prev);
      } catch (err) {
        reportError(err);
      }
    },
    [reportError, selectChat],
  );

  /** 在指定项目下创建一个绑定专属模型的项目 Bot 会话。 */
  const createProjectBot = useCallback(async (input: { projectId: string; name: string; modelId: string }) => {
    const bot = await engineCall<ChatRecord>('bot.create', input);
    setChats((prev) => [bot, ...prev]);
    if (input.modelId.startsWith('cli:')) await refreshModelsAndHello();
    return bot;
  }, [refreshModelsAndHello]);

  /** 更改指定项目 Bot 绑定的底层模型。 */
  const setBotModel = useCallback(async (chatId: string, modelId: string) => {
    const updated = await engineCall<ChatRecord>('bot.setModel', { chatId, modelId });
    setChats((prev) => prev.map((chat) => (chat.id === updated.id ? updated : chat)));
    return updated;
  }, []);

  /** 跟踪协作团队触发的 Bot 任务进度并同步其会话状态。 */
  const watchBotTask = useCallback(async (chatId: string, taskId: string) => {
    await refreshChat(chatId);
    if (activeChatRef.current === chatId) await selectChat(chatId);
    else await recoverTaskSnapshot(chatId, taskId, true);
  }, [refreshChat, selectChat, recoverTaskSnapshot]);

  /** 切换当前使用的模型：Bot 会话更新 Bot 专属模型，普通会话更新全局默认模型。 */
  const selectModel = useCallback(
    async (modelId: string) => {
      try {
        const bot = chatListRef.current.find((chat) => chat.id === activeChatRef.current && chat.botModelId);
        if (bot) {
          const updated = await engineCall<ChatRecord>('bot.setModel', { chatId: bot.id, modelId });
          setChats(prev => prev.map(chat => chat.id === updated.id ? updated : chat));
          return;
        }
        const res = await engineCall<{ modelId: string | null }>('model.settings.set', { modelId });
        setActiveModelId(res?.modelId ?? modelId);
      } catch (err) {
        reportError(err);
      }
    },
    [reportError],
  );

  // ---------- 草稿、附加项与待发指令队列 ----------

  const draftKey = activeChatId || NEW_CHAT_KEY;
  const draftText = draftTextByChat[draftKey] || '';
  const draftImages = draftImagesByChat[draftKey] || EMPTY_IMAGES;
  const composerContext = contextByChat[draftKey] || EMPTY_COMPOSER_CONTEXT;
  const retryReady = Boolean(retryByChat[draftKey]);
  const pendingInstructions = activeChatId ? pendingByChat[activeChatId] || EMPTY_PENDING : EMPTY_PENDING;

  const setDraftText = useCallback(
    (text: string) => setDraftTextByChat((prev) => ({ ...prev, [draftKey]: text })),
    [draftKey],
  );

  const setComposerContext = useCallback(
    (next: ComposerContext) => setContextByChat((prev) => ({ ...prev, [draftKey]: next })),
    [draftKey],
  );

  /** 将选中的消息文本填入当前输入框的引用区并聚焦输入框。 */
  const quoteToComposer = useCallback(
    (quoteText: string) => {
      const clean = quoteText.trim();
      if (!clean) return;
      setContextByChat((prev) => ({
        ...prev,
        [draftKey]: { ...(prev[draftKey] || EMPTY_COMPOSER_CONTEXT), quote: clean },
      }));
      setComposerFocusSeq((n) => n + 1);
    },
    [draftKey],
  );

  /** 初始化或更新右侧“侧边提问”抽屉的引用上下文，可选重置对话线程。 */
  const startSideAsk = useCallback((quote: SideQuoteContext | null, resetThread = false) => {
    if (resetThread) {
      setSideChatId(null);
      setSideActiveTaskId(null);
      sideQuoteSentRef.current = false;
    } else if (quote?.text) {
      sideQuoteSentRef.current = false;
    }
    setSideQuote(quote);
  }, []);

  /** 清空侧边提问对话历史并取消其正在执行的任务。 */
  const clearSideAsk = useCallback(async () => {
    if (sideActiveTaskId) {
      try {
        await engineCall('task.cancel', { taskId: sideActiveTaskId });
      } catch {
        // ignore
      }
    }
    if (sideChatIdRef.current) {
      const oldId = sideChatIdRef.current;
      setMessagesByChat((prev) => {
        const copy = { ...prev };
        delete copy[oldId];
        return copy;
      });
    }
    setSideChatId(null);
    setSideActiveTaskId(null);
    setSideQuote(null);
    sideQuoteSentRef.current = false;
  }, [sideActiveTaskId]);

  /** 在隐藏的只读规划会话中发送一条侧边提问并订阅流式回复。 */
  const sendSideAsk = useCallback(
    async (rawQuestion: string) => {
      const question = rawQuestion.trim();
      if (!question) return;
      if (!helloRef.current?.capabilities.chatSend) {
        raiseNotice('warn', '尚未配置可用模型，请点击左下角「设置」添加提供商与 API Key。');
        return;
      }
      try {
        let targetSideChatId = sideChatIdRef.current;
        if (!targetSideChatId) {
          const currentChat = chats.find((c) => c.id === activeChatRef.current);
          const created = await engineCall<ChatRecord>('chat.create', {
            projectId: currentChat?.projectId ?? null,
            hidden: true,
          });
          targetSideChatId = created.id;
          sideChatIdRef.current = targetSideChatId;
          setSideChatId(targetSideChatId);
          setMessagesByChat((prev) => ({ ...prev, [created.id]: [] }));
        }

        let promptText = question;
        if (sideQuote?.text?.trim() && !sideQuoteSentRef.current) {
          const quotedLines = sideQuote.text
            .trim()
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n');
          const parts = [quotedLines, question];
          if (sideQuote.sourceText && sideQuote.sourceText.trim().length > sideQuote.text.trim().length) {
            const excerpt = sideQuote.sourceText.trim().slice(0, 1200);
            parts.push(`（以上引用出自当前对话片段，供参考上下文：\n${excerpt}）`);
          }
          promptText = parts.join('\n\n');
          sideQuoteSentRef.current = true;
        }

        const params: Record<string, unknown> = {
          chatId: targetSideChatId,
          clientMessageId: `side-${crypto.randomUUID()}`,
          text: promptText,
          planOnly: true,
        };
        if (activeModelId) params.modelId = activeModelId;
        if (reasoningOverride) params.reasoningEffort = reasoningOverride;

        const res = await engineCall<{
          task: TaskInfo;
          userMessage: MessageRecord;
          assistantMessage: MessageRecord;
          lastSeq: number;
        }>('chat.send', params);

        setMessagesByChat((prev) => {
          const list = prev[targetSideChatId!] || [];
          const merged = [...list];
          for (const msg of [res.userMessage, res.assistantMessage]) {
            const idx = merged.findIndex((m) => m.id === msg.id);
            if (idx >= 0) merged[idx] = msg;
            else merged.push(msg);
          }
          return { ...prev, [targetSideChatId!]: merged };
        });
        tasksRef.current = { ...tasksRef.current, [res.task.id]: res.task };
        setTasksById((prev) => ({ ...prev, [res.task.id]: res.task }));
        lastSeqRef.current[res.task.id] = Math.max(lastSeqRef.current[res.task.id] || 0, res.lastSeq || 0);
        setSideActiveTaskId(isTaskActive(res.task.status) ? res.task.id : null);

        if (isTaskActive(res.task.status)) {
          await subscribeTask(res.task.id, res.lastSeq || 0);
        }
      } catch (err) {
        reportError(err);
      }
    },
    [activeModelId, chats, raiseNotice, reasoningOverride, reportError, sideQuote, subscribeTask],
  );

  /** 取消正在运行中的侧边提问任务。 */
  const cancelSideAsk = useCallback(async () => {
    if (!sideActiveTaskId) return;
    try {
      const updated = await engineCall<TaskInfo>('task.cancel', { taskId: sideActiveTaskId });
      setTasksById((prev) => ({ ...prev, [updated.id]: updated }));
      if (!isTaskActive(updated.status)) {
        setSideActiveTaskId(null);
      }
    } catch (err) {
      reportError(err);
    }
  }, [reportError, sideActiveTaskId]);

  /** 校验数量与单张体积上限后，向当前会话草稿追加待发送图片。 */
  const addDraftImages = useCallback(
    (incoming: DraftImage[]) => {
      const maxCount = helloRef.current?.limits.maxImagesPerMessage || 4;
      const maxBytes = helloRef.current?.limits.maxImageBytes || 3 * 1024 * 1024;
      setDraftImagesByChat((prev) => {
        const current = prev[draftKey] || [];
        const next = [...current];
        for (const item of incoming) {
          if (next.length >= maxCount) {
            raiseNotice('warn', `单条消息最多附加 ${maxCount} 张图片。`);
            break;
          }
          if (item.sizeBytes > maxBytes) {
            raiseNotice('warn', `图片「${item.filename}」超过 ${Math.round(maxBytes / 1024 / 1024)} MiB 上限。`);
            continue;
          }
          next.push(item);
        }
        return { ...prev, [draftKey]: next };
      });
    },
    [draftKey, raiseNotice],
  );

  /** 按本地临时 ID 从当前会话草稿中移除单张图片。 */
  const removeDraftImage = useCallback(
    (localId: string) => {
      setDraftImagesByChat((prev) => ({
        ...prev,
        [draftKey]: (prev[draftKey] || []).filter((img) => img.localId !== localId),
      }));
    },
    [draftKey],
  );

  /** 直接向引擎提交 chat.send 请求，更新消息与任务状态并启动事件订阅。 */
  const dispatchDirect = useCallback(
    async (chatId: string, rawText: string, images: DraftImage[], ctx: ComposerContext, scenario?: string, retryTaskId?: string, scheduled = false) => {
      const finalText = buildPromptWithContext(rawText, ctx);
      if (!finalText && images.length === 0) return false;

      const params: Record<string, unknown> = {
        chatId,
        clientMessageId: `msg-${crypto.randomUUID()}`,
        draft: { text: rawText, context: ctx },
      };
      if (retryTaskId) params.retryTaskId = retryTaskId;
      if (finalText) params.text = finalText;
      if (images.length > 0) {
        params.images = images.map((img) => ({ mediaType: img.mediaType, dataBase64: img.dataBase64 }));
      }
      const botModelId = chatListRef.current.find((chat) => chat.id === chatId)?.botModelId;
      const modelId = botModelId || activeModelId;
      if (modelId) params.modelId = modelId;
      const model = models.find((item) => item.id === modelId);
      if (savedReasoning && supportsReasoningTier(model, savedReasoning)) params.reasoningEffort = savedReasoning;
      const permission: PermissionMode = ctx.permission || (ctx.planOnly ? 'read' : uiPrefsRef.current.fullAccess ? 'full' : 'workspace');
      if (permission === 'read') params.planOnly = true;
      if (permission === 'auto_review') params.autoReview = true;
      if (scheduled || permission !== 'full') params.requireApproval = true;
      if (scenario && helloRef.current?.mode === 'mock') params.scenario = scenario;

      try {
        const res = await engineCall<{
          task: TaskInfo;
          userMessage: MessageRecord;
          assistantMessage: MessageRecord;
          lastSeq: number;
        }>('chat.send', params);

        setMessagesByChat((prev) => {
          const list = prev[chatId] || [];
          const merged = [...list];
          for (const msg of [res.userMessage, res.assistantMessage]) {
            const idx = merged.findIndex((m) => m.id === msg.id);
            if (idx >= 0) merged[idx] = msg;
            else merged.push(msg);
          }
          return { ...prev, [chatId]: merged };
        });
        tasksRef.current = { ...tasksRef.current, [res.task.id]: res.task };
        setTasksById((prev) => ({ ...prev, [res.task.id]: res.task }));
        lastSeqRef.current[res.task.id] = Math.max(lastSeqRef.current[res.task.id] || 0, res.lastSeq || 0);
        setChats((prev) =>
          prev.map((c) => (c.id === chatId ? { ...c, activeTaskId: isTaskActive(res.task.status) ? res.task.id : null } : c)),
        );

        void refreshChat(chatId);
        if (isTaskActive(res.task.status)) void subscribeTask(res.task.id, res.lastSeq || 0).catch(reportError);
        else void fetchTaskResult(res.task.id);
        return true;
      } catch (err) {
        reportError(err);
        return false;
      }
    },
    [activeModelId, fetchTaskResult, models, refreshChat, reportError, savedReasoning, subscribeTask],
  );

  dispatchDirectRef.current = dispatchDirect;

  /** 向指定项目 Bot 发送一条指令并在成功后切换到该 Bot 会话。 */
  const sendBotCommand = useCallback(async (chatId: string, goal: string) => {
    const sent = await dispatchDirect(chatId, goal, [], EMPTY_COMPOSER_CONTEXT);
    if (sent) await selectChat(chatId);
    return sent;
  }, [dispatchDirect, selectChat]);

  /** 新建独立聊天并立即发送首条消息，供全局快问与定时任务入口复用。 */
  const startFresh = useCallback(async (text: string, images: DraftImage[], scheduledProject?: string) => {
    const scheduled = scheduledProject !== undefined;
    const chat = await engineCall<ChatRecord>('chat.create',{projectId: scheduledProject || null});
    setChats(prev=>[chat,...prev]);
    if (!scheduled) {
      preferredChatRef.current = chat.id;
      setActiveChatId(chat.id);
    }
    return dispatchDirect(chat.id,text,images,{references:[],goal:'',quote:'',planOnly:false},undefined,undefined,scheduled);
  },[dispatchDirect]);

  /** 从设置页立即运行一条 Routine：新建会话并自动切换过去，仍按审批模式执行。 */
  const runRoutineNow = useCallback(
    async (text: string, projectId: string) => {
      const chat = await engineCall<ChatRecord>('chat.create', { projectId: projectId || null });
      setChats((prev) => [chat, ...prev]);
      setMessagesByChat((prev) => ({ ...prev, [chat.id]: [] }));
      preferredChatRef.current = chat.id;
      setActiveChatId(chat.id);
      return dispatchDirect(chat.id, text, [], { references: [], goal: '', quote: '', planOnly: false }, undefined, undefined, true);
    },
    [dispatchDirect],
  );


  /** 退出重试编辑态，将输入框还原为进入重试前暂存的原草稿内容。 */
  const restorePreviousDraft = useCallback((chatId: string, retry: RetrySession) => {
    setDraftTextByChat((prev) => ({ ...prev, [chatId]: retry.previous.text }));
    setDraftImagesByChat((prev) => ({ ...prev, [chatId]: retry.previous.images }));
    setContextByChat((prev) => ({ ...prev, [chatId]: retry.previous.context }));
    setRetryByChat(({ [chatId]: _removed, ...prev }) => prev);
  }, []);

  /** 取消当前会话的重试草稿状态并恢复原有未发送草稿。 */
  const cancelRetry = useCallback(() => {
    const chatId = activeChatRef.current;
    if (!chatId || sendingDraftRef.current.has(chatId)) return;
    const retry = composerStateRef.current.retryByChat[chatId];
    if (retry) restorePreviousDraft(chatId, retry);
  }, [restorePreviousDraft]);

  /** 向正在执行的任务“插话”注入补充要求，将在下一轮推理生效。 */
  // 为消息保存或清除表情反馈（空字符串表示取消），并同步界面状态
  const reactMessage = useCallback(async (chatId: string, messageId: string, reaction: string) => {
    try {
      const updated = await engineCall<MessageRecord>('chat.react', { chatId, messageId, reaction });
      setMessagesByChat((prev) => ({
        ...prev,
        // 引擎在反应为空时省略 reaction 字段，这里显式覆盖以清除旧反馈。
        [chatId]: (prev[chatId] || []).map((msg) => (msg.id === updated.id ? { ...msg, ...updated, reaction: updated.reaction || '' } : msg)),
      }));
    } catch (err) {
      raiseNotice('error', err instanceof Error ? err.message : String(err));
    }
  }, [raiseNotice]);

  const steer = useCallback(async () => {
    const key = activeChatRef.current;
    const taskId = chats.find((chat) => chat.id === key)?.activeTaskId;
    if (!key || !taskId) return;
    const state = composerStateRef.current;
    const raw = state.draftTextByChat[key] || '';
    const ctx = state.contextByChat[key];
    try {
      const text = buildPromptWithContext(raw, ctx || EMPTY_COMPOSER_CONTEXT);
      const message = await engineCall<MessageRecord>('task.steer', { taskId, text });
      setMessagesByChat(prev => ({ ...prev, [key]: (prev[key] || []).map(m => m.id === message.id ? message : m) }));
      setDraftTextByChat(prev => prev[key] === raw ? { ...prev, [key]: '' } : prev);
      setContextByChat(prev => prev[key] === ctx ? { ...prev, [key]: EMPTY_COMPOSER_CONTEXT } : prev);
      raiseNotice('info', '已插入当前任务，下一轮生效。');
    } catch (err) { reportError(err); }
  }, [chats, raiseNotice, reportError]);

  /** 发送当前输入框草稿：支持重试续发、任务运行期排队补充与空状态自动建聊。 */
  const sendMessage = useCallback(
    async (scenario?: string) => {
      if (!helloRef.current?.capabilities.chatSend) {
        raiseNotice('warn', '尚未配置可用模型，请点击左下角「设置」添加提供商与 API Key。');
        return;
      }
      const key = activeChatRef.current || NEW_CHAT_KEY;
      const current = composerStateRef.current;
      const rawText = current.draftTextByChat[key] || '';
      const text = rawText.trim();
      const images = current.draftImagesByChat[key] || [];
      const ctx = current.contextByChat[key] || EMPTY_COMPOSER_CONTEXT;
      const retry = current.retryByChat[key];
      if (!buildPromptWithContext(text, ctx) && images.length === 0) return;

      let chatId = activeChatRef.current;
      // 若当前对话正在执行任务，将本条补充指令加入排队队列，当前任务结束后自动执行。
      const currentChat = chatId ? chats.find((c) => c.id === chatId) : null;
      const runningTask = currentChat?.activeTaskId ? tasksRef.current[currentChat.activeTaskId] : undefined;
      const runningNow = Boolean(runningTask && isTaskActive(runningTask.status));
      if (runningNow && runningTask?.teamId) {
        raiseNotice('info', '此 Bot 正在协作，可用「插话」补充指令，或在指挥台查看进度。');
        return;
      }
      if (sendingDraftRef.current.has(key)) return;
      if (chatId && retry) {
        if (runningNow) {
          raiseNotice('warn', '此聊天还有任务正在运行，结束后可发送继续草稿。');
          return;
        }
        sendingDraftRef.current.add(chatId);
        try {
          const sent = await dispatchDirect(chatId, text, images, ctx, scenario || retry.scenario, retry.taskId);
          if (!sent) return;
          const latest = composerStateRef.current;
          if (
            (latest.draftTextByChat[key] || '') === rawText &&
            latest.draftImagesByChat[key] === current.draftImagesByChat[key] &&
            latest.contextByChat[key] === current.contextByChat[key]
          ) {
            restorePreviousDraft(chatId, retry);
          }
        } finally {
          sendingDraftRef.current.delete(chatId);
        }
        return;
      }
      if (chatId && runningNow) {
        const queuedItem: PendingInstructionItem = {
          id: `pending-${crypto.randomUUID().slice(0, 8)}`,
          text,
          images,
          context: { ...ctx, references: [...ctx.references] },
          scenario,
        };
        setPendingByChat((prev) => ({ ...prev, [chatId!]: [...(prev[chatId!] || []), queuedItem] }));
        setDraftTextByChat((prev) => ({ ...prev, [key]: '' }));
        setDraftImagesByChat((prev) => ({ ...prev, [key]: [] }));
        setContextByChat((prev) => ({ ...prev, [key]: { ...EMPTY_COMPOSER_CONTEXT, planOnly: ctx.planOnly } }));
        raiseNotice('info', '已加入待处理补充指令队列，当前任务完成后自动执行。');
        return;
      }

      sendingDraftRef.current.add(key);
      let createdChatId: string | null = null;
      try {
        if (!chatId) {
          const created = await engineCall<ChatRecord>('chat.create', { projectId: null });
          chatId = created.id;
          createdChatId = chatId;
          preferredChatRef.current = chatId;
          setChats((prev) => [created, ...prev]);
          setMessagesByChat((prev) => ({ ...prev, [created.id]: [] }));
          setActiveChatId(chatId);
        }
        if (!await dispatchDirect(chatId, text, images, ctx, scenario)) {
          // 新建会话成功但发送失败时，把「新聊天」草稿迁移到新会话并清空原空态键，避免旧草稿后续回填。
          if (createdChatId) {
            const target = createdChatId;
            setDraftTextByChat((prev) => ({ ...prev, [target]: prev[target] ?? prev[key] ?? '', [key]: '' }));
            setDraftImagesByChat((prev) => ({ ...prev, [target]: prev[target] ?? prev[key] ?? [], [key]: [] }));
            setContextByChat((prev) => ({
              ...prev,
              [target]: prev[target] ?? prev[key] ?? ctx,
              [key]: EMPTY_COMPOSER_CONTEXT,
            }));
          }
          return;
        }
        const latest = composerStateRef.current;
        if (
          (latest.draftTextByChat[key] || '') === rawText &&
          latest.draftImagesByChat[key] === current.draftImagesByChat[key] &&
          latest.contextByChat[key] === current.contextByChat[key]
        ) {
          setDraftTextByChat((prev) => ({ ...prev, [key]: '', [chatId!]: '' }));
          setDraftImagesByChat((prev) => ({ ...prev, [key]: [], [chatId!]: [] }));
          setContextByChat((prev) => ({ ...prev, [key]: { ...EMPTY_COMPOSER_CONTEXT, planOnly: ctx.planOnly } }));
        }
      } catch (err) {
        reportError(err);
      } finally {
        sendingDraftRef.current.delete(key);
      }
    },
    [chats, dispatchDirect, raiseNotice, reportError, restorePreviousDraft],
  );

  /** 编辑或删除当前会话待发补充指令队列中的指定条目。 */
  const updatePendingInstruction = useCallback((id: string, nextText?: string) => {
    const chatId = activeChatRef.current;
    if (!chatId) return;
    setPendingByChat((prev) => {
      const list = prev[chatId] || [];
      if (nextText === undefined) {
        return { ...prev, [chatId]: list.filter((item) => item.id !== id) };
      }
      return { ...prev, [chatId]: list.map((item) => (item.id === id ? { ...item, text: nextText } : item)) };
    });
  }, []);

  /** 从引擎拉取历史任务的重试草稿与原图附件，回填至输入框以便修改重发。 */
  const retryMessage = useCallback(
    async (taskId: string) => {
      const chatId = activeChatRef.current;
      if (!chatId || sendingDraftRef.current.has(chatId)) return;
      if (composerStateRef.current.retryByChat[chatId]) {
        raiseNotice('info', '已有继续草稿，可以编辑后发送，也可以先取消继续。');
        setComposerFocusSeq((n) => n + 1);
        return;
      }
      const request = ++retryRequestRef.current;
      try {
        const retry = await engineCall<RetryDraft>('task.retryDraft', { chatId, taskId });
        const images = await Promise.all(retry.images.map(async (meta, index): Promise<DraftImage> => {
          const image = await engineCall<{ mediaType: string; dataBase64: string }>('image.get', { chatId, imageId: meta.id });
          return {
            localId: `retry-${meta.id}`,
            mediaType: image.mediaType,
            dataBase64: image.dataBase64,
            sizeBytes: meta.sizeBytes,
            filename: `原图 ${index + 1}`,
            previewUrl: `data:${image.mediaType};base64,${image.dataBase64}`,
          };
        }));
        if (activeChatRef.current !== chatId || retryRequestRef.current !== request) return;
        const current = composerStateRef.current;
        const { text, context } = restoreRetryContent(retry);
        setRetryByChat((prev) => ({
          ...prev,
          [chatId]: {
            taskId, scenario: retry.scenario,
            previous: {
              text: current.draftTextByChat[chatId] || '',
              images: current.draftImagesByChat[chatId] || [],
              context: current.contextByChat[chatId] || EMPTY_COMPOSER_CONTEXT,
            },
          },
        }));
        setDraftTextByChat((prev) => ({ ...prev, [chatId]: text }));
        setDraftImagesByChat((prev) => ({ ...prev, [chatId]: images }));
        setContextByChat((prev) => ({ ...prev, [chatId]: context }));
        setComposerFocusSeq((n) => n + 1);
        raiseNotice('info', '已恢复到输入框，可以修改后发送。');
      } catch (err) {
        if (activeChatRef.current === chatId && retryRequestRef.current === request) reportError(err);
      }
    },
    [raiseNotice, reportError],
  );

  /** 取消当前活动会话正在执行的任务。 */
  const cancelActiveTask = useCallback(async () => {
    const chatId = activeChatRef.current;
    if (!chatId) return;
    const chat = chats.find((c) => c.id === chatId);
    const taskId = chat?.activeTaskId;
    if (!taskId) return;
    try {
      const updated = await engineCall<TaskInfo>('task.cancel', { taskId });
      setTasksById((prev) => ({ ...prev, [updated.id]: updated }));
      if (!isTaskActive(updated.status)) {
        setChats((prev) => prev.map((c) => (c.id === chatId ? { ...c, activeTaskId: null } : c)));
      }
    } catch (err) {
      reportError(err);
    }
  }, [chats, reportError]);

  /** 撤销指定任务的全部或单个文件改动并刷新产物状态。 */
  const undoTask = useCallback(
    async (taskId: string, path?: string) => {
      try {
        const res = await engineCall<TaskResult>(path ? 'task.undoFile' : 'task.undo', { taskId, path });
        setResultsByTask((prev) => ({ ...prev, [res.taskId]: res }));
        raiseNotice('info', path ? '已撤销该文件。' : '已撤销该任务的文件改动。');
      } catch (err) {
        reportError(err);
      }
    },
    [raiseNotice, reportError],
  );

  /** 按需从引擎加载历史消息中的图片附件，并在内存做上限 60 张的 FIFO 缓存。 */
  const loadRemoteImage = useCallback(async (chatId: string, imageId: string): Promise<string | null> => {
    const cacheKey = `${chatId}:${imageId}`;
    const cached = imageCacheRef.current.get(cacheKey);
    if (cached) return cached;
    try {
      const res = await engineCall<{ mediaType: string; dataBase64: string }>('image.get', { chatId, imageId });
      if (!res?.dataBase64) return null;
      const dataUrl = `data:${res.mediaType || 'image/png'};base64,${res.dataBase64}`;
      if (imageCacheRef.current.size > 60) {
        const oldest = imageCacheRef.current.keys().next().value;
        if (oldest) imageCacheRef.current.delete(oldest);
      }
      imageCacheRef.current.set(cacheKey, dataUrl);
      return dataUrl;
    } catch {
      return null;
    }
  }, []);

  const {updateUiPrefs,selectReasoningOverride} = useSettings(uiPrefsRef,setUiPrefs,setReasoningOverride,applyPrefsToDocument);
  /** 向引擎提交用户对挂起工具审批或提问请求的决策结果。 */
  const resolveApproval = useCallback(
    async (taskId: string, approvalId: string, decision: ApprovalDecision) => {
      try {
        await engineCall('task.approve', { taskId, approvalId, decision });
        setPendingApprovalByTask((prev) => ({ ...prev, [taskId]: null }));
      } catch (err) {
        reportError(err);
      }
    },
    [reportError],
  );

  /** 切换“允许完全访问”偏好；开启时自动放行当前挂起的非提问类审批。 */
  const setFullAccess = useCallback(
    (enabled: boolean) => {
      const next = { ...uiPrefsRef.current, fullAccess: enabled };
      updateUiPrefs(next);
      // 若正在等待审批且用户打开了「允许完全访问」，自动放行当前挂起的请求。
      if (enabled) {
        const chat = chats.find((c) => c.id === activeChatRef.current);
        const tid = chat?.activeTaskId;
        const pending = tid ? pendingApprovalRef.current[tid] : null;
        if (tid && pending && pending.tool !== 'ask_user' && !pending.noCache) {
          void resolveApproval(tid, pending.id, 'allow_all');
        }
      }
    },
    [chats, resolveApproval, updateUiPrefs],
  );

  const {handleOpenProjectFile, handleRevealProjectFile} = useOutputFiles({activeChatId, chats, projects, tasksById, resultsByTask, raiseNotice, reportError});
  const orderedChats = useMemo(
    () =>
      [...chats].sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        return (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt);
      }),
    [chats],
  );

  const activeChat = useMemo(() => chats.find((c) => c.id === activeChatId) || null, [chats, activeChatId]);
  const composerModelId = activeChat?.botModelId || activeModelId;
  const composerModels = useMemo(
    () => activeChat?.botModelId ? models : models.filter((model) => !model.cliEngineId),
    [models, activeChat?.botModelId],
  );
  const composerModel = models.find((model) => model.id === composerModelId);
  const composerReasoning = supportsReasoningTier(composerModel, savedReasoning) ? savedReasoning : '';
  const activeProject = useMemo(
    () => (activeChat?.projectId ? projects.find((p) => p.id === activeChat.projectId) || null : null),
    [activeChat, projects],
  );
  const activeMessages = useMemo(
    () => (activeChatId ? messagesByChat[activeChatId] || [] : []),
    [activeChatId, messagesByChat],
  );
  const activeTask = useMemo(() => {
    if (!activeChat) return null;
    if (activeChat.activeTaskId && tasksById[activeChat.activeTaskId]) {
      return tasksById[activeChat.activeTaskId];
    }
    for (let i = activeMessages.length - 1; i >= 0; i -= 1) {
      const tid = activeMessages[i].taskId;
      if (tid && tasksById[tid]) return tasksById[tid];
    }
    return null;
  }, [activeChat, activeMessages, tasksById]);

  const latestResult = useMemo(() => {
    for (let i = activeMessages.length - 1; i >= 0; i -= 1) {
      const tid = activeMessages[i].taskId;
      if (tid && resultsByTask[tid]) return resultsByTask[tid];
    }
    return null;
  }, [activeMessages, resultsByTask]);

  return {
    hello,
    connected,
    bootstrapped,
    projects,
    chats: orderedChats,
    activeChatId,
    activeChat,
    activeProject,
    activeMessages,
    activeTask,
    pendingApproval:
      activeChat?.activeTaskId ? pendingApprovalByTask[activeChat.activeTaskId] || null : null,
    isRunning: Boolean(activeChat?.activeTaskId && isTaskActive(tasksById[activeChat.activeTaskId]?.status)),
    toolStatus: activeChatId ? toolStatusByChat[activeChatId] || null : null,
    activeActivity: activeChat?.activeTaskId ? activityByTask[activeChat.activeTaskId] || null : null,
    toolStepsByTask,
    fetchTaskResult,
    tasksById,
    resultsByTask,
    latestResult,
    models,
    composerModels,
    activeModelId: composerModelId,
    reasoningOverride: composerReasoning,
    setReasoningOverride: selectReasoningOverride,
    draftText,
    setDraftText,
    draftImages,
    addDraftImages,
    removeDraftImage,
    composerContext,
    setComposerContext,
    composerFocusSeq,
    quoteToComposer,
    sideChatId,
    sideQuote,
    sideMessages: sideChatId ? messagesByChat[sideChatId] || [] : [],
    sideIsRunning: Boolean(sideActiveTaskId && isTaskActive(tasksById[sideActiveTaskId]?.status)),
    startSideAsk,
    clearSideAsk,
    sendSideAsk,
    cancelSideAsk,
    pendingInstructions,
    updatePendingInstruction,
    notice,
    dismissNotice,
    raiseNotice,
    uiPrefs,
    updateUiPrefs,
    setFullAccess,
    resolveApproval,
    selectChat,
    createNewChat,
    createProjectBot,
    setBotModel,
    watchBotTask,
    sendBotCommand,
    setChatProject,
    setActiveChatProject,
    pickAndAddProjectForChat,
    startFresh,
    runRoutineNow,
    openWorktree: (project: ProjectRecord) => {
      setProjects(prev => [...prev,project]);
      void createNewChat(project.id);
    },
    pickAndAddProject,
    renameProject,
    removeProject,
    revealProject,
    archiveProjectChats,
    listProjectFiles,
    renameChat,
    togglePinChat,
    toggleArchiveChat,
    toggleUnreadChat,
    forkChat,
    copyChatPart,
    exportChatMarkdown,
    deleteChat,
    selectModel,
    steer,
    reactMessage,
    sendMessage,
    retryMessage,
    retryReady,
    cancelRetry,
    cancelActiveTask,
    undoTask,
    loadRemoteImage,
    handleRestartEngine,
    refreshModelsAndHello,
    handleOpenProjectFile,
    handleRevealProjectFile,
  };
}
