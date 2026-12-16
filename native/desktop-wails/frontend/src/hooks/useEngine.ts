/** 集中状态管理 Hook：协议 v1 状态同步、35ms 流式合批、待发指令队列、工具步骤与项目管理。 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ProtocolError,
  engineCall,
  engineHello,
  loadUiPrefs,
  openProjectFile,
  pickDirectory,
  restartEngine,
  revealDirectory,
  revealProjectFile,
  saveTextFile,
  saveUiPrefs,
  subscribeEngineEvents,
} from '../bridge';
import { supportsReasoningTier } from '../types';
import type {
  ApprovalDecision,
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
  ProjectDirEntry,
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
import { restoreRetryContent } from '../retryDraft';

const NEW_CHAT_KEY = '__new__';

interface RetrySession {
  taskId: string;
  scenario?: string;
  previous: { text: string; images: DraftImage[]; context: ComposerContext };
}

export const EMPTY_COMPOSER_CONTEXT: ComposerContext = {
  references: [],
  goal: '',
  planOnly: false,
  quote: '',
};

export const DEFAULT_UI_PREFS: UiPrefs = {
  fontSize: 13,
  codeFontSize: 12,
  readingWidth: 780,
  sendKey: 'enter',
  expandToolSteps: false,
  fullAccess: false,
  reasoningEffort: '',
};

function isTaskActive(status?: string): boolean {
  return status === 'queued' || status === 'running';
}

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

function applyPrefsToDocument(prefs: UiPrefs): void {
  const root = document.documentElement;
  root.style.setProperty('--ui-font-size', `${prefs.fontSize}px`);
  root.style.setProperty('--code-font-size', `${prefs.codeFontSize}px`);
  root.style.setProperty('--reading-width-pref', `${prefs.readingWidth}px`);
}

export function useEngine() {
  const [hello, setHello] = useState<HelloResult | null>(null);
  const [connected, setConnected] = useState(false);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [chats, setChats] = useState<ChatRecord[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [messagesByChat, setMessagesByChat] = useState<Record<string, MessageRecord[]>>({});
  const [tasksById, setTasksById] = useState<Record<string, TaskInfo>>({});
  const [resultsByTask, setResultsByTask] = useState<Record<string, TaskResult>>({});
  const [toolStatusByChat, setToolStatusByChat] = useState<Record<string, { name: string; status: string } | null>>({});
  const [toolStepsByTask, setToolStepsByTask] = useState<Record<string, ToolStepRecord[]>>({});
  const [activityByTask, setActivityByTask] = useState<Record<string, TaskActivity | null>>({});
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
  const pendingDeltasRef = useRef<Map<string, { chatId: string; messageId: string; delta: string }>>(new Map());
  const flushTimerRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const imageCacheRef = useRef<Map<string, string>>(new Map());
  const retryRequestRef = useRef(0);
  const sendingRetryRef = useRef(new Set<string>());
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

  const dismissNotice = useCallback(() => {
    if (noticeTimerRef.current) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setNotice(null);
  }, []);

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

  const flushDeltas = useCallback(() => {
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    if (pendingDeltasRef.current.size === 0) return;
    const batch = Array.from(pendingDeltasRef.current.values());
    pendingDeltasRef.current.clear();

    setMessagesByChat((prev) => {
      let next = prev;
      for (const item of batch) {
        const list = next[item.chatId] || [];
        const idx = list.findIndex((m) => m.id === item.messageId);
        if (idx >= 0) {
          const updated = list.slice();
          updated[idx] = { ...updated[idx], text: updated[idx].text + item.delta };
          next = { ...next, [item.chatId]: updated };
        }
      }
      return next;
    });
  }, []);

  const scheduleDelta = useCallback(
    (chatId: string, messageId: string, delta: string) => {
      const key = `${chatId}:${messageId}`;
      const existing = pendingDeltasRef.current.get(key);
      if (existing) {
        existing.delta += delta;
      } else {
        pendingDeltasRef.current.set(key, { chatId, messageId, delta });
      }
      if (flushTimerRef.current === null) {
        flushTimerRef.current = window.setTimeout(flushDeltas, 35);
      }
    },
    [flushDeltas],
  );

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
            const targetId =
              h.capabilities.persistence && preferred && allChats.some((c) => c.id === preferred)
                ? preferred
                : sorted[0].id;
            await selectChat(targetId);
          } else {
            setActiveChatId(null);
          }
        }
      } catch (err) {
        reportError(err);
      }
    },
    [dismissNotice, reportError, selectChat],
  );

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
            void fetchTaskResult(event.taskId);
            void refreshChat(chatId);

            // 若当前会话有排队的补充指令且任务正常结束，自动取出下一条发送。
            if (status === 'completed') {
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
              return { ...prev, [event.taskId]: { ...cur, undo: 'undone' } };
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
      if (flushTimerRef.current !== null) window.clearTimeout(flushTimerRef.current);
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    };
  }, [bootstrapFromHello, fetchTaskResult, flushDeltas, raiseNotice, recoverTaskSnapshot, refreshChat, scheduleDelta]);

  // ---------- 项目与会话操作 ----------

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

  const createNewChat = useCallback(
    async (explicitProjectId?: string | null) => {
      const current = chats.find((c) => c.id === activeChatId);
      const projectId = explicitProjectId !== undefined ? explicitProjectId : (current?.projectId ?? null);
      try {
        const created = await engineCall<ChatRecord>('chat.create', { projectId });
        preferredChatRef.current = created.id;
        setChats((prev) => [created, ...prev]);
        setMessagesByChat((prev) => ({ ...prev, [created.id]: [] }));
        setActiveChatId(created.id);
      } catch (err) {
        reportError(err);
      }
    },
    [activeChatId, chats, reportError],
  );

  const setActiveChatProject = useCallback(
    async (projectId: string | null) => {
      const chatId = activeChatRef.current;
      if (!chatId) {
        await createNewChat(projectId);
        return;
      }
      try {
        const updated = await engineCall<ChatRecord>('chat.setProject', { chatId, projectId });
        setChats((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      } catch (err) {
        reportError(err);
      }
    },
    [createNewChat, reportError],
  );

  const pickAndAddProject = useCallback(
    async (bindToActive = true) => {
      try {
        const dir = await pickDirectory();
        if (!dir) return;
        const proj = await engineCall<ProjectRecord>('project.add', { path: dir });
        setProjects((prev) => (prev.some((p) => p.id === proj.id) ? prev : [...prev, proj]));
        if (bindToActive) {
          await setActiveChatProject(proj.id);
        }
      } catch (err) {
        reportError(err);
      }
    },
    [reportError, setActiveChatProject],
  );

  const renameProject = useCallback(
    async (projectId: string, name: string) => {
      try {
        const updated = await engineCall<ProjectRecord>('project.rename', { projectId, name });
        setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      } catch (err) {
        reportError(err);
      }
    },
    [reportError],
  );

  const removeProject = useCallback(
    async (projectId: string) => {
      try {
        await engineCall('project.remove', { projectId });
        setProjects((prev) => prev.filter((p) => p.id !== projectId));
        setChats((prev) => prev.map((c) => (c.projectId === projectId ? { ...c, projectId: null } : c)));
        raiseNotice('info', '已从侧栏移除该项目（本地文件未删除）。');
      } catch (err) {
        reportError(err);
      }
    },
    [raiseNotice, reportError],
  );

  const revealProject = useCallback(
    async (projectPath: string) => {
      try {
        await revealDirectory(projectPath);
      } catch (err) {
        reportError(err);
      }
    },
    [reportError],
  );

  const archiveProjectChats = useCallback(
    async (projectId: string) => {
      const targets = chats.filter((c) => c.projectId === projectId && !c.archived);
      if (targets.length === 0) return;
      try {
        const updated = await Promise.all(
          targets.map((c) => engineCall<ChatRecord>('chat.setArchived', { chatId: c.id, archived: true })),
        );
        const byId = new Map(updated.map((c) => [c.id, c]));
        setChats((prev) => prev.map((c) => byId.get(c.id) || c));
        raiseNotice('info', `已归档该项目下的 ${updated.length} 条聊天。`);
      } catch (err) {
        reportError(err);
      }
    },
    [chats, raiseNotice, reportError],
  );

  const listProjectFiles = useCallback(async (projectId: string, dir: string): Promise<ProjectDirEntry[]> => {
    const entries = await engineCall<ProjectDirEntry[]>('project.listFiles', { projectId, dir });
    return Array.isArray(entries) ? entries : [];
  }, []);

  const renameChat = useCallback(
    async (chatId: string, title: string) => {
      try {
        const updated = await engineCall<ChatRecord>('chat.rename', { chatId, title });
        setChats((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      } catch (err) {
        reportError(err);
      }
    },
    [reportError],
  );

  const togglePinChat = useCallback(
    async (chatId: string, pinned: boolean) => {
      try {
        const updated = await engineCall<ChatRecord>('chat.setPinned', { chatId, pinned });
        setChats((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      } catch (err) {
        reportError(err);
      }
    },
    [reportError],
  );

  const toggleArchiveChat = useCallback(
    async (chatId: string, archived: boolean) => {
      try {
        const updated = await engineCall<ChatRecord>('chat.setArchived', { chatId, archived });
        setChats((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
        raiseNotice('info', archived ? '已归档聊天。' : '已取消归档。');
      } catch (err) {
        reportError(err);
      }
    },
    [raiseNotice, reportError],
  );

  const toggleUnreadChat = useCallback(
    async (chatId: string, unread: boolean) => {
      try {
        const updated = await engineCall<ChatRecord>('chat.setUnread', { chatId, unread });
        setChats((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      } catch (err) {
        reportError(err);
      }
    },
    [reportError],
  );

  const forkChat = useCallback(
    async (chatId: string) => {
      try {
        const created = await engineCall<ChatRecord>('chat.fork', { chatId });
        setChats((prev) => [created, ...prev]);
        await selectChat(created.id);
        raiseNotice('info', '已创建聊天分支。');
      } catch (err) {
        reportError(err);
      }
    },
    [raiseNotice, reportError, selectChat],
  );

  const formatChatMarkdown = useCallback(
    async (chat: ChatRecord): Promise<string> => {
      let list = messagesByChat[chat.id];
      if (!list) {
        const page = await engineCall<{ items: MessageRecord[] }>('chat.messages', { chatId: chat.id, limit: 50 });
        list = page.items || [];
      }
      const lines = [`# ${chat.title || '新聊天'}`, ''];
      for (const msg of list) {
        lines.push(msg.role === 'user' ? '## 你' : '## 行舟', '');
        if (msg.images.length > 0) {
          lines.push(`*[附 ${msg.images.length} 张图片]*`, '');
        }
        if (msg.text) lines.push(msg.text, '');
      }
      return lines.join('\n');
    },
    [messagesByChat],
  );

  const copyChatPart = useCallback(
    async (chat: ChatRecord, part: 'name' | 'transcript' | 'id') => {
      try {
        const content =
          part === 'name' ? chat.title || '新聊天' : part === 'id' ? chat.id : await formatChatMarkdown(chat);
        await navigator.clipboard.writeText(content);
        raiseNotice('info', '已复制到剪贴板。');
      } catch (err) {
        reportError(err);
      }
    },
    [formatChatMarkdown, raiseNotice, reportError],
  );

  const exportChatMarkdown = useCallback(
    async (chat: ChatRecord) => {
      try {
        const md = await formatChatMarkdown(chat);
        const safeName = `${(chat.title || 'chat').replace(/[\\/:*?"<>|]/g, '_')}.md`;
        const saved = await saveTextFile(safeName, md);
        if (saved) raiseNotice('info', '聊天记录已导出。');
      } catch (err) {
        reportError(err);
      }
    },
    [formatChatMarkdown, raiseNotice, reportError],
  );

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

  const selectModel = useCallback(
    async (modelId: string) => {
      try {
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
  const draftImages = draftImagesByChat[draftKey] || [];
  const composerContext = contextByChat[draftKey] || EMPTY_COMPOSER_CONTEXT;
  const retryReady = Boolean(retryByChat[draftKey]);
  const pendingInstructions = activeChatId ? pendingByChat[activeChatId] || [] : [];

  const setDraftText = useCallback(
    (text: string) => setDraftTextByChat((prev) => ({ ...prev, [draftKey]: text })),
    [draftKey],
  );

  const setComposerContext = useCallback(
    (next: ComposerContext) => setContextByChat((prev) => ({ ...prev, [draftKey]: next })),
    [draftKey],
  );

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

  const removeDraftImage = useCallback(
    (localId: string) => {
      setDraftImagesByChat((prev) => ({
        ...prev,
        [draftKey]: (prev[draftKey] || []).filter((img) => img.localId !== localId),
      }));
    },
    [draftKey],
  );

  const dispatchDirect = useCallback(
    async (chatId: string, rawText: string, images: DraftImage[], ctx: ComposerContext, scenario?: string, retryTaskId?: string) => {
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
      if (activeModelId) params.modelId = activeModelId;
      if (reasoningOverride) params.reasoningEffort = reasoningOverride;
      if (ctx.planOnly) params.planOnly = true;
      if (!uiPrefsRef.current.fullAccess) params.requireApproval = true;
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
    [activeModelId, fetchTaskResult, reasoningOverride, refreshChat, reportError, subscribeTask],
  );

  dispatchDirectRef.current = dispatchDirect;

  const restorePreviousDraft = useCallback((chatId: string, retry: RetrySession) => {
    setDraftTextByChat((prev) => ({ ...prev, [chatId]: retry.previous.text }));
    setDraftImagesByChat((prev) => ({ ...prev, [chatId]: retry.previous.images }));
    setContextByChat((prev) => ({ ...prev, [chatId]: retry.previous.context }));
    setRetryByChat(({ [chatId]: _removed, ...prev }) => prev);
  }, []);

  const cancelRetry = useCallback(() => {
    const chatId = activeChatRef.current;
    if (!chatId || sendingRetryRef.current.has(chatId)) return;
    const retry = composerStateRef.current.retryByChat[chatId];
    if (retry) restorePreviousDraft(chatId, retry);
  }, [restorePreviousDraft]);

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
      const runningNow = Boolean(currentChat?.activeTaskId && isTaskActive(tasksRef.current[currentChat.activeTaskId]?.status));
      if (chatId && retry) {
        if (sendingRetryRef.current.has(chatId)) return;
        if (runningNow) {
          raiseNotice('warn', '此聊天还有任务正在运行，结束后可发送继续草稿。');
          return;
        }
        sendingRetryRef.current.add(chatId);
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
          sendingRetryRef.current.delete(chatId);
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

      try {
        if (!chatId) {
          const created = await engineCall<ChatRecord>('chat.create', { projectId: null });
          chatId = created.id;
          preferredChatRef.current = chatId;
          setChats((prev) => [created, ...prev]);
          setMessagesByChat((prev) => ({ ...prev, [created.id]: [] }));
          setActiveChatId(chatId);
        }
        setDraftTextByChat((prev) => ({ ...prev, [key]: '', [chatId!]: '' }));
        setDraftImagesByChat((prev) => ({ ...prev, [key]: [], [chatId!]: [] }));
        setContextByChat((prev) => ({ ...prev, [key]: { ...EMPTY_COMPOSER_CONTEXT, planOnly: ctx.planOnly } }));
        await dispatchDirect(chatId, text, images, ctx, scenario);
      } catch (err) {
        reportError(err);
      }
    },
    [chats, dispatchDirect, raiseNotice, reportError, restorePreviousDraft],
  );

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

  const retryMessage = useCallback(
    async (taskId: string) => {
      const chatId = activeChatRef.current;
      if (!chatId || sendingRetryRef.current.has(chatId)) return;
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

  const undoTask = useCallback(
    async (taskId: string) => {
      try {
        const res = await engineCall<TaskResult>('task.undo', { taskId });
        setResultsByTask((prev) => ({ ...prev, [res.taskId]: res }));
        raiseNotice('info', '已撤销该任务的文件改动。');
      } catch (err) {
        reportError(err);
      }
    },
    [raiseNotice, reportError],
  );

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

  const updateUiPrefs = useCallback((next: UiPrefs) => {
    setUiPrefs(next);
    applyPrefsToDocument(next);
    void saveUiPrefs(next);
  }, []);

  const selectReasoningOverride = useCallback(
    (tier: ReasoningTier) => {
      setReasoningOverride(tier);
      const next: UiPrefs = { ...uiPrefsRef.current, reasoningEffort: tier };
      setUiPrefs(next);
      void saveUiPrefs(next);
    },
    [],
  );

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

  const setFullAccess = useCallback(
    (enabled: boolean) => {
      const next = { ...uiPrefsRef.current, fullAccess: enabled };
      updateUiPrefs(next);
      // 若正在等待审批且用户打开了「允许完全访问」，自动放行当前挂起的请求。
      if (enabled) {
        const chat = chats.find((c) => c.id === activeChatRef.current);
        const tid = chat?.activeTaskId;
        const pending = tid ? pendingApprovalRef.current[tid] : null;
        if (tid && pending) {
          void resolveApproval(tid, pending.id, 'allow_all');
        }
      }
    },
    [chats, resolveApproval, updateUiPrefs],
  );

  const resolveOutputFile = useCallback(
    (taskId: string, path: string) => {
      const file = resultsByTask[taskId]?.files.find((item) => item.path === path);
      const absolute = file?.absolutePath || (path.startsWith('/') ? path : '');
      if (absolute) {
        const separator = absolute.lastIndexOf('/');
        return { directory: absolute.slice(0, separator) || '/', name: absolute.slice(separator + 1) };
      }
      const task = tasksById[taskId];
      const projectId = task ? task.projectId : chats.find((c) => c.id === activeChatId)?.projectId;
      const directory = projects.find((p) => p.id === projectId)?.path;
      return directory ? { directory, name: path } : null;
    },
    [activeChatId, chats, projects, resultsByTask, tasksById],
  );

  const handleOpenProjectFile = useCallback(
    async (taskId: string, relPath: string) => {
      const file = resolveOutputFile(taskId, relPath);
      if (!file) {
        raiseNotice('warn', '找不到此产物的本地目录。');
        return;
      }
      try {
        await openProjectFile(file.directory, file.name);
      } catch (err) {
        reportError(err);
      }
    },
    [raiseNotice, reportError, resolveOutputFile],
  );

  const handleRevealProjectFile = useCallback(
    async (taskId: string, relPath: string) => {
      const file = resolveOutputFile(taskId, relPath);
      if (!file) {
        raiseNotice('warn', '找不到此产物的本地目录。');
        return;
      }
      try {
        await revealProjectFile(file.directory, file.name);
      } catch (err) {
        reportError(err);
      }
    },
    [raiseNotice, reportError, resolveOutputFile],
  );

  const orderedChats = useMemo(
    () =>
      [...chats].sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        return (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt);
      }),
    [chats],
  );

  const activeChat = useMemo(() => chats.find((c) => c.id === activeChatId) || null, [chats, activeChatId]);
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
    activeModelId,
    reasoningOverride,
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
    setActiveChatProject,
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
