/** 集中状态管理 Hook：封装协议 v1 状态同步、35ms 流式合批、事件去重、快照恢复与草稿隔离。 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ProtocolError,
  engineCall,
  engineHello,
  loadUiPrefs,
  openProjectFile,
  pickDirectory,
  restartEngine,
  revealProjectFile,
  saveUiPrefs,
  subscribeEngineEvents,
} from '../bridge';
import type {
  ChatRecord,
  CommandOutput,
  ContextUsage,
  DraftImage,
  FileDiff,
  HelloResult,
  MessageRecord,
  ModelInfo,
  Notice,
  ProjectRecord,
  ReasoningTier,
  TaskEvent,
  TaskInfo,
  TaskResult,
  UiPrefs,
  WebSource,
} from '../types';

const NEW_CHAT_KEY = '__new__';

function isTaskActive(status?: string): boolean {
  return status === 'queued' || status === 'running';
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
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [activeModelId, setActiveModelId] = useState<string | null>(null);
  const [reasoningOverride, setReasoningOverride] = useState<ReasoningTier>('');
  const [draftTextByChat, setDraftTextByChat] = useState<Record<string, string>>({});
  const [draftImagesByChat, setDraftImagesByChat] = useState<Record<string, DraftImage[]>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const [uiPrefs, setUiPrefs] = useState<UiPrefs>({ fontSize: 13, readingWidth: 780 });

  // 并发控制、事件去重与流式 35ms 节流缓冲
  const activeChatRef = useRef<string | null>(null);
  const preferredChatRef = useRef<string | null>(null);
  const chatLoadGenRef = useRef(0);
  const lastSeqRef = useRef<Record<string, number>>({});
  const tasksRef = useRef<Record<string, TaskInfo>>({});
  const helloRef = useRef<HelloResult | null>(null);
  const pendingDeltasRef = useRef<Map<string, { chatId: string; messageId: string; delta: string }>>(new Map());
  const flushTimerRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const imageCacheRef = useRef<Map<string, string>>(new Map());

  activeChatRef.current = activeChatId;
  tasksRef.current = tasksById;
  helloRef.current = hello;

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
      }
    } catch {
      // 某些模式可能无结果，静默忽略
    }
  }, []);

  const refreshChat = useCallback(async (chatId: string) => {
    try {
      const updated = await engineCall<ChatRecord>('chat.get', { chatId });
      if (updated && updated.id) {
        setChats((prev) => {
          const exists = prev.some((c) => c.id === updated.id);
          return exists ? prev.map((c) => (c.id === updated.id ? updated : c)) : [updated, ...prev];
        });
      }
    } catch {
      // ignore
    }
  }, []);

  const subscribeTask = useCallback(
    async (taskId: string, afterSeq: number) => {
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
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const recoverTaskSnapshot = useCallback(
    async (chatId: string, taskId: string, subscribeIfActive: boolean) => {
      try {
        const snap = await engineCall<{
          task: TaskInfo;
          assistantMessage: MessageRecord;
          lastSeq: number;
        }>('task.get', { taskId });
        if (!snap?.task) return;

        setTasksById((prev) => ({ ...prev, [snap.task.id]: snap.task }));
        lastSeqRef.current[taskId] = Math.max(lastSeqRef.current[taskId] || 0, snap.lastSeq || 0);

        if (snap.assistantMessage) {
          setMessagesByChat((prev) => {
            const list = prev[chatId] || [];
            const idx = list.findIndex((m) => m.id === snap.assistantMessage.id);
            if (idx < 0) return prev;
            const next = list.slice();
            next[idx] = { ...next[idx], text: snap.assistantMessage.text };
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

        // 恢复活跃任务或末次任务的状态/产物（含 interrupted / usage / files）
        const chatMeta = await engineCall<ChatRecord>('chat.get', { chatId }).catch(() => null);
        if (gen !== chatLoadGenRef.current) return;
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

          if (allChats.length > 0) {
            const preferred = preferredChatRef.current;
            const sorted = [...allChats].sort((a, b) => {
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

  // 初始化偏好、握手及订阅 Go 推送事件
  useEffect(() => {
    void loadUiPrefs().then((prefs) => {
      setUiPrefs(prefs);
      document.documentElement.style.setProperty('--ui-font-size', `${prefs.fontSize}px`);
      document.documentElement.style.setProperty('--reading-width-pref', `${prefs.readingWidth}px`);
    });

    const unsub = subscribeEngineEvents({
      onConnected: (h) => {
        void bootstrapFromHello(h);
      },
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
            if (messageId && text) {
              scheduleDelta(chatId, messageId, text);
            }
            break;
          }
          case 'tool.status': {
            const name = String(event.data.name || '');
            const status = String(event.data.status || '');
            setToolStatusByChat((prev) => ({
              ...prev,
              [chatId]: status === 'running' ? { name, status } : null,
            }));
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
          case 'task.finished': {
            flushDeltas();
            setToolStatusByChat((prev) => ({ ...prev, [chatId]: null }));
            const status = (String(event.data.status || 'completed')) as TaskInfo['status'];
            const errObj = event.data.error as { code?: string; message?: string } | undefined;
            const err = errObj ? { code: errObj.code || 'internal_error', message: errObj.message || '执行失败' } : undefined;
            if (task) {
              setTasksById((prev) => ({ ...prev, [task.id]: { ...task, status, error: err } }));
            }
            setChats((prev) =>
              prev.map((c) => (c.id === chatId && c.activeTaskId === event.taskId ? { ...c, activeTaskId: null } : c)),
            );
            if (err) {
              raiseNotice('error', err.message);
            }
            void fetchTaskResult(event.taskId);
            void refreshChat(chatId);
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

    // 主动拉取首屏握手，避免前端挂载晚于 startup 事件而漏接。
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

  // ---------- 用户操作 ----------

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

  const createNewChat = useCallback(async () => {
    const current = chats.find((c) => c.id === activeChatId);
    const projectId = current?.projectId ?? null;
    try {
      const created = await engineCall<ChatRecord>('chat.create', { projectId });
      preferredChatRef.current = created.id;
      setChats((prev) => [created, ...prev]);
      setMessagesByChat((prev) => ({ ...prev, [created.id]: [] }));
      setActiveChatId(created.id);
    } catch (err) {
      reportError(err);
    }
  }, [activeChatId, chats, reportError]);

  const setActiveChatProject = useCallback(
    async (projectId: string | null) => {
      const chatId = activeChatRef.current;
      if (!chatId) {
        // 尚未建聊时先创建一个绑定该项目的聊天
        try {
          const created = await engineCall<ChatRecord>('chat.create', { projectId });
          preferredChatRef.current = created.id;
          setChats((prev) => [created, ...prev]);
          setMessagesByChat((prev) => ({ ...prev, [created.id]: [] }));
          setActiveChatId(created.id);
        } catch (err) {
          reportError(err);
        }
        return;
      }
      try {
        const updated = await engineCall<ChatRecord>('chat.setProject', { chatId, projectId });
        setChats((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      } catch (err) {
        reportError(err);
      }
    },
    [reportError],
  );

  const pickAndAddProject = useCallback(async () => {
    try {
      const dir = await pickDirectory();
      if (!dir) return;
      const proj = await engineCall<ProjectRecord>('project.add', { path: dir });
      setProjects((prev) => (prev.some((p) => p.id === proj.id) ? prev : [...prev, proj]));
      await setActiveChatProject(proj.id);
    } catch (err) {
      reportError(err);
    }
  }, [reportError, setActiveChatProject]);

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

  const deleteChat = useCallback(
    async (chatId: string) => {
      try {
        await engineCall('chat.delete', { chatId });
        setChats((prev) => {
          const remaining = prev.filter((c) => c.id !== chatId);
          if (activeChatRef.current === chatId) {
            const nextId = remaining[0]?.id ?? null;
            if (nextId) {
              void selectChat(nextId);
            } else {
              setActiveChatId(null);
            }
          }
          return remaining;
        });
        setMessagesByChat((prev) => {
          const copy = { ...prev };
          delete copy[chatId];
          return copy;
        });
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

  const draftKey = activeChatId || NEW_CHAT_KEY;
  const draftText = draftTextByChat[draftKey] || '';
  const draftImages = draftImagesByChat[draftKey] || [];

  const setDraftText = useCallback(
    (text: string) => {
      setDraftTextByChat((prev) => ({ ...prev, [draftKey]: text }));
    },
    [draftKey],
  );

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

  const sendMessage = useCallback(
    async (scenario?: string) => {
      if (!helloRef.current?.capabilities.chatSend) {
        raiseNotice('warn', '尚未配置可用模型，请点击左下角「设置」添加提供商与 API Key。');
        return;
      }
      const key = activeChatRef.current || NEW_CHAT_KEY;
      const text = (draftTextByChat[key] || '').trim();
      const images = draftImagesByChat[key] || [];
      if (!text && images.length === 0) return;

      let chatId = activeChatRef.current;
      try {
        if (!chatId) {
          const created = await engineCall<ChatRecord>('chat.create', { projectId: null });
          chatId = created.id;
          preferredChatRef.current = chatId;
          setChats((prev) => [created, ...prev]);
          setMessagesByChat((prev) => ({ ...prev, [created.id]: [] }));
          setActiveChatId(chatId);
        }

        const params: Record<string, unknown> = {
          chatId,
          clientMessageId: `msg-${crypto.randomUUID()}`,
        };
        if (text) params.text = text;
        if (images.length > 0) {
          params.images = images.map((img) => ({ mediaType: img.mediaType, dataBase64: img.dataBase64 }));
        }
        if (activeModelId) params.modelId = activeModelId;
        if (reasoningOverride) params.reasoningEffort = reasoningOverride;
        if (scenario && helloRef.current?.mode === 'mock') params.scenario = scenario;

        const res = await engineCall<{
          task: TaskInfo;
          userMessage: MessageRecord;
          assistantMessage: MessageRecord;
          lastSeq: number;
        }>('chat.send', params);

        // 清空草稿
        setDraftTextByChat((prev) => ({ ...prev, [key]: '', [chatId!]: '' }));
        setDraftImagesByChat((prev) => ({ ...prev, [key]: [], [chatId!]: [] }));

        setMessagesByChat((prev) => {
          const list = prev[chatId!] || [];
          const merged = [...list];
          for (const msg of [res.userMessage, res.assistantMessage]) {
            const idx = merged.findIndex((m) => m.id === msg.id);
            if (idx >= 0) merged[idx] = msg;
            else merged.push(msg);
          }
          return { ...prev, [chatId!]: merged };
        });
        setTasksById((prev) => ({ ...prev, [res.task.id]: res.task }));
        lastSeqRef.current[res.task.id] = Math.max(lastSeqRef.current[res.task.id] || 0, res.lastSeq || 0);
        setChats((prev) =>
          prev.map((c) => (c.id === chatId ? { ...c, activeTaskId: isTaskActive(res.task.status) ? res.task.id : null } : c)),
        );

        void refreshChat(chatId);
        if (isTaskActive(res.task.status)) {
          await subscribeTask(res.task.id, res.lastSeq || 0);
        } else {
          await fetchTaskResult(res.task.id);
        }
      } catch (err) {
        reportError(err);
      }
    },
    [
      activeModelId,
      draftImagesByChat,
      draftTextByChat,
      fetchTaskResult,
      raiseNotice,
      reasoningOverride,
      refreshChat,
      reportError,
      subscribeTask,
    ],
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
    document.documentElement.style.setProperty('--ui-font-size', `${next.fontSize}px`);
    document.documentElement.style.setProperty('--reading-width-pref', `${next.readingWidth}px`);
    void saveUiPrefs(next);
  }, []);

  const resolveProjectPathForTask = useCallback(
    (taskId: string): string | null => {
      const task = tasksById[taskId];
      const projectId = task?.projectId || chats.find((c) => c.id === activeChatId)?.projectId || null;
      if (!projectId) return null;
      return projects.find((p) => p.id === projectId)?.path || null;
    },
    [activeChatId, chats, projects, tasksById],
  );

  const handleOpenProjectFile = useCallback(
    async (taskId: string, relPath: string) => {
      const projPath = resolveProjectPathForTask(taskId);
      if (!projPath) {
        raiseNotice('warn', '当前对话未关联本地项目目录。');
        return;
      }
      try {
        await openProjectFile(projPath, relPath);
      } catch (err) {
        reportError(err);
      }
    },
    [raiseNotice, reportError, resolveProjectPathForTask],
  );

  const handleRevealProjectFile = useCallback(
    async (taskId: string, relPath: string) => {
      const projPath = resolveProjectPathForTask(taskId);
      if (!projPath) {
        raiseNotice('warn', '当前对话未关联本地项目目录。');
        return;
      }
      try {
        await revealProjectFile(projPath, relPath);
      } catch (err) {
        reportError(err);
      }
    },
    [raiseNotice, reportError, resolveProjectPathForTask],
  );

  // 派生视图数据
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
    isRunning: Boolean(activeChat?.activeTaskId && isTaskActive(tasksById[activeChat.activeTaskId]?.status)),
    toolStatus: activeChatId ? toolStatusByChat[activeChatId] || null : null,
    tasksById,
    resultsByTask,
    latestResult,
    models,
    activeModelId,
    reasoningOverride,
    setReasoningOverride,
    draftText,
    setDraftText,
    draftImages,
    addDraftImages,
    removeDraftImage,
    notice,
    dismissNotice,
    raiseNotice,
    uiPrefs,
    updateUiPrefs,
    selectChat,
    createNewChat,
    setActiveChatProject,
    pickAndAddProject,
    renameChat,
    togglePinChat,
    deleteChat,
    selectModel,
    sendMessage,
    cancelActiveTask,
    undoTask,
    loadRemoteImage,
    handleRestartEngine,
    refreshModelsAndHello,
    handleOpenProjectFile,
    handleRevealProjectFile,
  };
}
