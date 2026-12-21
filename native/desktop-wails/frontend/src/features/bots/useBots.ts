/** Bot / 工作会话 / 项目元数据 / 工作流 / 例行 / SSH 服务器数据管理与实时事件订阅 Hook。 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { engineCall, notifyNative } from '../../bridge';
import type {
  AgentDescriptor,
  BotAvatar,
  BotChatRecord,
  BotCreateInput,
  BotFileEntry,
  BotMemoryRecord,
  BotRecord,
  BotStatus,
  BotStreamEvent,
  BotUpdateInput,
  BotWorkRecord,
  ChatCancelResult,
  ChatHistoryResult,
  ChatSendResult,
  ProjectMeta,
  RoutineRecord,
  SSHServerRecord,
  SessionDetail,
  SessionRecord,
  WorkflowRecord,
  WorkflowTaskRecord,
} from './types';
import type { DraftImage } from '../../types';
import { isAlwaysAllowedTool } from './approvalAlways';

export function useBots(connected: boolean, notificationsEnabled = true) {
  const [bots, setBots] = useState<BotRecord[]>([]);
  const [agents, setAgents] = useState<AgentDescriptor[]>([]);
  const [botChats, setBotChats] = useState<Record<string, BotChatRecord[]>>({});
  const [workSessions, setWorkSessions] = useState<SessionRecord[]>([]);
  const [projectMetas, setProjectMetas] = useState<ProjectMeta[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowRecord[]>([]);
  const [workflowTasks, setWorkflowTasks] = useState<WorkflowTaskRecord[]>([]);
  const [routines, setRoutines] = useState<RoutineRecord[]>([]);
  const [sshServers, setSshServers] = useState<SSHServerRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // 每个 Bot 当前有待审批对话的 chatId 列表（用于侧栏待办入口、Dock 角标与直达待审批对话）。
  const [approvalChats, setApprovalChats] = useState<Record<string, string[]>>({});
  const eventListenersRef = useRef(new Set<(ev: BotStreamEvent) => void>());
  // approvalId -> 来源 Bot 与对话；审批事件与解决事件可能乱序或丢失，用于准确维护待审批状态。
  const approvalMapRef = useRef(new Map<string, { botId: string; chatId: string }>());
  const botsRef = useRef<BotRecord[]>([]);

  const clearError = useCallback(() => setError(''), []);
  const fail = useCallback((err: unknown) => {
    setError(err instanceof Error ? err.message : String(err || '操作失败'));
  }, []);

  const setBotRuntimeStatus = useCallback((botId: string, status: BotStatus) => {
    if (!botId) return;
    setBots((prev) =>
      prev.map((b) => (b.id === botId && b.runtimeStatus !== status ? { ...b, runtimeStatus: status } : b)),
    );
  }, []);

  useEffect(() => {
    botsRef.current = bots;
  }, [bots]);

  const syncApprovalChats = useCallback(() => {
    const next: Record<string, string[]> = {};
    for (const item of approvalMapRef.current.values()) {
      if (!item.botId || !item.chatId) continue;
      const list = next[item.botId] || [];
      if (!list.includes(item.chatId)) list.push(item.chatId);
      next[item.botId] = list;
    }
    setApprovalChats(next);
  }, []);

  // 审批已解决（用户点击或收到解决事件）：移除待办记录并更新 Bot 运行态。
  // 若同一 Bot 还有其它待审批对话，仍保持「需要你」。
  const settleApproval = useCallback(
    (approvalId: string, botId?: string) => {
      const entry = approvalMapRef.current.get(approvalId);
      approvalMapRef.current.delete(approvalId);
      syncApprovalChats();
      const targetBot = botId || entry?.botId || '';
      if (!targetBot) return;
      const stillPending = Array.from(approvalMapRef.current.values()).some((item) => item.botId === targetBot);
      setBotRuntimeStatus(targetBot, stillPending ? 'needs_you' : 'running');
    },
    [setBotRuntimeStatus, syncApprovalChats],
  );

  const reloadWorkSessions = useCallback(async () => {
    if (!connected) return;
    try {
      const list = await engineCall<SessionRecord[]>('sessions.list', { kind: 'bot_work' });
      setWorkSessions(Array.isArray(list) ? list : []);
    } catch {
      // 忽略暂不可用错误
    }
  }, [connected]);

  // 拉取每个 Bot 的对话列表，供侧栏 Bot 卡片展开显示；单个 Bot 失败不影响其它 Bot。
  const refreshBotChats = useCallback(async (botId?: string) => {
    if (!connected) return;
    const ids = botId ? [botId] : bots.map((b) => b.id);
    if (ids.length === 0) return;
    const pairs = await Promise.all(
      ids.map(async (id) => {
        try {
          const list = await engineCall<BotChatRecord[]>('bots.chats.list', { botId: id });
          return [id, Array.isArray(list) ? list : []] as const;
        } catch {
          return [id, [] as BotChatRecord[]] as const;
        }
      }),
    );
    setBotChats((prev) => {
      const next = { ...prev };
      for (const [id, list] of pairs) next[id] = list;
      return next;
    });
  }, [connected, bots]);

  useEffect(() => {
    if (!connected) return;
    if (bots.length === 0) {
      setBotChats({});
      return;
    }
    void refreshBotChats();
  }, [connected, bots, refreshBotChats]);

  const reload = useCallback(async (opts?: { resetApprovals?: boolean }) => {
    if (!connected) return;
    // 仅在首次连接/重新连接（引擎重启）时清空旧审批；普通数据刷新不能抹掉仍在等待的审批入口。
    const resetApprovals = opts?.resetApprovals === true;
    if (resetApprovals) {
      approvalMapRef.current.clear();
      syncApprovalChats();
    }
    setLoading(true);
    try {
      const results = await Promise.allSettled([
        engineCall<BotRecord[]>('bots.list'),
        engineCall<ProjectMeta[]>('projects.meta.list'),
        engineCall<WorkflowRecord[]>('workflows.list'),
        engineCall<WorkflowTaskRecord[]>('workflows.tasks.list', { projectPath: '' }),
        engineCall<RoutineRecord[]>('routines.list'),
        engineCall<SSHServerRecord[]>('ssh.servers.list'),
        engineCall<SessionRecord[]>('sessions.list', { kind: 'bot_work' }),
        engineCall<AgentDescriptor[]>('agents.list'),
      ]);
      const value = <T,>(idx: number, fallback: T): T =>
        results[idx].status === 'fulfilled' && results[idx].value !== undefined ? (results[idx].value as T) : fallback;
      const failed = results.find((r) => r.status === 'rejected');
      if (failed && failed.status === 'rejected') fail(failed.reason);
      const nextBots = Array.isArray(value(0, [])) ? value<BotRecord[]>(0, []) : [];
      setBots((prev) => {
        const prevStatus = new Map(prev.map((b) => [b.id, b.runtimeStatus]));
        return nextBots.map((b) => {
          const prev = prevStatus.get(b.id);
          // 重新连接后旧审批等待已失效，遗留的 needs_you 复位为 idle；普通刷新保留当前状态。
          const fallback = resetApprovals && prev === 'needs_you' ? 'idle' : prev;
          return { ...b, runtimeStatus: b.runtimeStatus || fallback };
        });
      });
      setAgents(Array.isArray(value(7, [])) ? value<AgentDescriptor[]>(7, []) : []);
      setProjectMetas(Array.isArray(value(1, [])) ? value<ProjectMeta[]>(1, []) : []);
      setWorkflows(Array.isArray(value(2, [])) ? value<WorkflowRecord[]>(2, []) : []);
      setWorkflowTasks(Array.isArray(value(3, [])) ? value<WorkflowTaskRecord[]>(3, []) : []);
      setRoutines(Array.isArray(value(4, [])) ? value<RoutineRecord[]>(4, []) : []);
      setSshServers(Array.isArray(value(5, [])) ? value<SSHServerRecord[]>(5, []) : []);
      setWorkSessions(Array.isArray(value(6, [])) ? value<SessionRecord[]>(6, []) : []);
    } finally {
      setLoading(false);
    }
  }, [connected, fail, syncApprovalChats]);

  // 仅在连接从断开恢复（或首次连接）时重置旧审批状态；组件内其它 reload 调用保留待审批入口。
  const wasConnectedRef = useRef(false);
  useEffect(() => {
    if (!connected) {
      wasConnectedRef.current = false;
      return;
    }
    const freshConnection = !wasConnectedRef.current;
    wasConnectedRef.current = true;
    void reload({ resetApprovals: freshConnection });
  }, [connected, reload]);

  // 订阅引擎实时事件（bot.chat.* / bot.work.updated），并分发给工作台与侧栏。
  useEffect(() => {
    if (!connected) return;
    const rt = window.runtime;
    if (!rt?.EventsOn) return;
    const off = rt.EventsOn('engine:event', (raw: unknown) => {
      // 外壳经 Wails 转发的是 JSON 字符串（与 bridge.ts 的订阅一致），需先解析；
      // 同时兼容直接传入对象（测试桩或其它通道），避免 Bot 实时事件被静默丢弃。
      let payload: unknown = raw;
      if (typeof raw === 'string') {
        if (!raw.trim()) return;
        try {
          payload = JSON.parse(raw);
        } catch {
          return;
        }
      }
      if (!payload || typeof payload !== 'object') return;
      const ev = payload as BotStreamEvent;
      if (typeof ev.type !== 'string') return;
      if (!ev.type.startsWith('bot.')) return;

      // 更新 Bot 运行态圆点（与工作台顶栏状态保持一致）
      const botId = String(ev.data?.botId || '');
      if (ev.type === 'bot.approval_required') {
        // 只有带审批 ID 的请求才能交互响应；无 ID 的升级仅是系统记录，不把 Bot 标为「等待你」。
        const approvalId = String(ev.data?.approvalId || '');
        if (approvalId) {
          const chatId = String(ev.data?.chatId || '');
          const tool = String(ev.data?.tool || '');
          // 用户此前对该工具选择过「始终允许」：直接放行，不弹审批卡片也不发系统通知。
          if (tool && isAlwaysAllowedTool(botId, tool)) {
            void resolveBotApproval(botId, approvalId, 'allow').catch(() => {
              // 自动放行失败时保持安静，原审批仍会在超时后拒绝。
            });
            return;
          }
          approvalMapRef.current.set(approvalId, { botId, chatId });
          syncApprovalChats();
          setBotRuntimeStatus(botId, 'needs_you');
          const botName = botsRef.current.find((b) => b.id === botId)?.name || 'Bot';
          const action = String(ev.data?.action || '');
          // 与主聊天通知保持一致：仅在开启通知偏好且窗口不在前台时发系统通知；
          // 审批卡片已在当前页面展示时不打扰，且避免原生外壳重复通知。
          if (notificationsEnabled && (document.hidden || !document.hasFocus())) {
            void notifyNative(`${botName} 等待你审批`, action || tool || '有一项操作需要你确认');
          }
        }
      } else if (ev.type === 'bot.approval_resolved') {
        const approvalId = String(ev.data?.approvalId || '');
        if (approvalId) settleApproval(approvalId, botId);
        else setBotRuntimeStatus(botId, 'running');
      } else if (ev.type === 'bot.chat.delta' || ev.type === 'bot.chat.tool' || ev.type === 'bot.chat.work_result') {
        setBotRuntimeStatus(botId, 'running');
      } else if (ev.type === 'bot.chat.done' || ev.type === 'bot.chat.error') {
        if (botId) {
          setBotRuntimeStatus(botId, 'idle');
          // 对话结束后刷新该 Bot 的对话列表，更新侧栏的最近时间与顺序。
          void refreshBotChats(botId);
        }
      } else if (ev.type === 'bot.work.updated') {
        void reloadWorkSessions();
      }

      for (const listener of eventListenersRef.current) {
        try {
          listener(ev);
        } catch {
          // 忽略单个监听器异常
        }
      }
    });
    return () => {
      if (typeof off === 'function') off();
    };
  }, [connected, notificationsEnabled, reloadWorkSessions, refreshBotChats, setBotRuntimeStatus, syncApprovalChats, settleApproval]);

  const subscribeBotEvents = useCallback((listener: (ev: BotStreamEvent) => void) => {
    eventListenersRef.current.add(listener);
    return () => {
      eventListenersRef.current.delete(listener);
    };
  }, []);

  // 写操作统一捕获错误并提示，同时继续抛出给调用方做局部处理（如表单校验提示）。
  const call = useCallback(async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
    try {
      const out = await engineCall<T>(method, params);
      setError('');
      return out;
    } catch (err) {
      fail(err);
      throw err;
    }
  }, [fail]);

  const createBot = useCallback(async (input: BotCreateInput): Promise<BotRecord> => {
    const created = await call<BotRecord>('bots.create', input as unknown as Record<string, unknown>);
    setBots((prev) => [...prev, created]);
    return created;
  }, [call]);

  const updateBot = useCallback(async (input: BotUpdateInput): Promise<BotRecord> => {
    const updated = await call<BotRecord>('bots.update', input as unknown as Record<string, unknown>);
    setBots((prev) => prev.map((b) => (b.id === updated.id ? { ...updated, runtimeStatus: b.runtimeStatus } : b)));
    return updated;
  }, [call]);

  const setBotAvatar = useCallback(async (id: string, avatar: BotAvatar): Promise<BotRecord> => {
    const updated = await call<BotRecord>('bots.setAvatar', { id, avatar });
    setBots((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
    return updated;
  }, [call]);

  const deleteBot = useCallback(async (id: string): Promise<void> => {
    await call('bots.delete', { id });
    setBots((prev) => prev.filter((b) => b.id !== id));
    for (const [approvalId, item] of approvalMapRef.current) {
      if (item.botId === id) approvalMapRef.current.delete(approvalId);
    }
    syncApprovalChats();
  }, [call, syncApprovalChats]);

  const listBotChats = useCallback(async (botId: string): Promise<BotChatRecord[]> => {
    return (await call<BotChatRecord[]>('bots.chats.list', { botId }).catch(() => [])) || [];
  }, [call]);

  const createBotChat = useCallback(async (botId: string, title: string): Promise<BotChatRecord> => {
    const created = await call<BotChatRecord>('bots.chats.create', { botId, title });
    setBotChats((prev) => ({ ...prev, [botId]: [...(prev[botId] || []), created] }));
    return created;
  }, [call]);

  // 同步单个 Bot 的对话列表中的一项（改名/归档/恢复后更新侧栏与工作台数据源）。
  const replaceBotChat = useCallback((botId: string, updated: BotChatRecord) => {
    setBotChats((prev) => ({
      ...prev,
      [botId]: (prev[botId] || []).map((c) => (c.id === updated.id ? updated : c)),
    }));
  }, []);

  const renameBotChat = useCallback(async (botId: string, chatId: string, title: string): Promise<BotChatRecord> => {
    const updated = await call<BotChatRecord>('bots.chat.rename', { botId, chatId, title });
    replaceBotChat(botId, updated);
    return updated;
  }, [call, replaceBotChat]);

  const setBotChatArchived = useCallback(async (botId: string, chatId: string, archived: boolean): Promise<BotChatRecord> => {
    const updated = await call<BotChatRecord>('bots.chat.archive', { botId, chatId, archived });
    replaceBotChat(botId, updated);
    return updated;
  }, [call, replaceBotChat]);

  const deleteBotChat = useCallback(async (botId: string, chatId: string): Promise<void> => {
    await call('bots.chat.delete', { botId, chatId });
    setBotChats((prev) => ({
      ...prev,
      [botId]: (prev[botId] || []).filter((c) => c.id !== chatId),
    }));
  }, [call]);

  const listBotFiles = useCallback(async (botId: string, dir = ''): Promise<BotFileEntry[]> => {
    const entries = await call<BotFileEntry[]>('bots.files.list', { botId, dir });
    return Array.isArray(entries) ? entries : [];
  }, [call]);

  const readBotFile = useCallback(async (botId: string, path: string): Promise<string> => {
    const res = await call<{ content?: string }>('bots.files.read', { botId, path });
    return typeof res?.content === 'string' ? res.content : '';
  }, [call]);

  const listBotWork = useCallback(async (botId: string): Promise<BotWorkRecord[]> => {
    return (await call<BotWorkRecord[]>('bot.work.list', { botId }).catch(() => [])) || [];
  }, [call]);

  const getBotChatHistory = useCallback(
    async (botId: string, chatId?: string, afterSeq = 0): Promise<ChatHistoryResult> => {
      const res = await call<ChatHistoryResult>('bot.chat.history', { botId, chatId: chatId || '', afterSeq });
      if (res.running) {
        setBots((prev) =>
          prev.map((b) => (b.id === botId && b.runtimeStatus !== 'needs_you' ? { ...b, runtimeStatus: 'running' } : b)),
        );
      }
      return res;
    },
    [call],
  );

  const setBotChatModel = useCallback(
    async (botId: string, chatId: string, modelId: string): Promise<BotChatRecord> => {
      const updated = await call<BotChatRecord>('bots.chat.setModel', { botId, chatId, modelId });
      return updated;
    },
    [call],
  );

  const sendBotChat = useCallback(
    async (botId: string, chatId: string, text: string, images: DraftImage[] = []): Promise<ChatSendResult> => {
      setBotRuntimeStatus(botId, 'running');
      try {
        return await call<ChatSendResult>('bot.chat.send', {
          botId,
          chatId,
          text,
          ...(images.length > 0
            ? { images: images.map((img) => ({ mediaType: img.mediaType, dataBase64: img.dataBase64 })) }
            : {}),
        });
      } catch (err) {
        setBotRuntimeStatus(botId, 'idle');
        throw err;
      }
    },
    [call, setBotRuntimeStatus],
  );

  const botImageCacheRef = useRef<Map<string, string>>(new Map());
  const loadBotImage = useCallback(
    async (botId: string, chatId: string, imageId: string): Promise<string | null> => {
      const key = `${botId}:${chatId}:${imageId}`;
      const cache = botImageCacheRef.current;
      const cached = cache.get(key);
      if (cached) return cached;
      try {
        const res = await call<{ mediaType?: string; dataBase64?: string }>('bot.chat.image', { botId, chatId, imageId });
        if (!res?.dataBase64) return null;
        const url = `data:${res.mediaType || 'image/png'};base64,${res.dataBase64}`;
        if (cache.size > 60) {
          const oldest = cache.keys().next().value;
          if (oldest) cache.delete(oldest);
        }
        cache.set(key, url);
        return url;
      } catch {
        return null;
      }
    },
    [call],
  );

  const cancelBotChat = useCallback(
    async (botId: string, chatId: string): Promise<ChatCancelResult> => {
      const res = await call<ChatCancelResult>('bot.chat.cancel', { botId, chatId });
      setBotRuntimeStatus(botId, 'idle');
      return res;
    },
    [call, setBotRuntimeStatus],
  );

  const resolveBotApproval = useCallback(
    async (botId: string, approvalId: string, decision: 'allow' | 'deny'): Promise<{ resolved: boolean }> => {
      const result = await call<{ resolved: boolean }>('bot.approval.respond', { botId, approvalId, decision });
      // 提交成功即视为已处理，即使解决事件尚未到达也清除待办入口。
      settleApproval(approvalId, botId);
      return result;
    },
    [call, settleApproval],
  );

  const getSessionDetail = useCallback(
    async (id: string): Promise<SessionDetail> => {
      return call<SessionDetail>('sessions.get', { id });
    },
    [call],
  );

  const listBotMemory = useCallback(async (botId: string): Promise<BotMemoryRecord[]> => {
    return (await call<BotMemoryRecord[]>('bots.memory.list', { botId }).catch(() => [])) || [];
  }, [call]);

  const addBotMemory = useCallback(
    async (botId: string, text: string, kind: BotMemoryRecord['kind'] = 'fact'): Promise<BotMemoryRecord> => {
      return call<BotMemoryRecord>('bots.memory.add', {
        botId,
        scope: 'global',
        kind,
        text,
        source: 'user',
      });
    },
    [call],
  );

  const deleteBotMemory = useCallback(async (id: string): Promise<void> => {
    await call('bots.memory.delete', { id });
  }, [call]);

  const upsertProjectMeta = useCallback(async (meta: ProjectMeta): Promise<ProjectMeta> => {
    const saved = await call<ProjectMeta>('projects.meta.upsert', meta as unknown as Record<string, unknown>);
    setProjectMetas((prev) => {
      const idx = prev.findIndex((item) => item.path === saved.path);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = saved;
        return next;
      }
      return [...prev, saved];
    });
    return saved;
  }, [call]);

  const createWorkflow = useCallback(async (name: string, yaml = ''): Promise<WorkflowRecord> => {
    const saved = await call<WorkflowRecord>('workflows.create', { name, yaml, source: 'local' });
    setWorkflows((prev) => [saved, ...prev]);
    return saved;
  }, [call]);

  const deleteWorkflow = useCallback(async (id: string): Promise<void> => {
    await call('workflows.delete', { id });
    setWorkflows((prev) => prev.filter((item) => item.id !== id));
  }, [call]);

  const upsertRoutine = useCallback(async (routine: Partial<RoutineRecord> & { name: string }): Promise<RoutineRecord> => {
    const saved = await call<RoutineRecord>('routines.upsert', routine as unknown as Record<string, unknown>);
    setRoutines((prev) => {
      const idx = prev.findIndex((item) => item.id === saved.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = saved;
        return next;
      }
      return [saved, ...prev];
    });
    return saved;
  }, [call]);

  const deleteRoutine = useCallback(async (id: string): Promise<void> => {
    await call('routines.delete', { id });
    setRoutines((prev) => prev.filter((item) => item.id !== id));
  }, [call]);

  const runRoutine = useCallback(async (id: string): Promise<RoutineRecord> => {
    const saved = await call<RoutineRecord>('routines.run', { id });
    setRoutines((prev) => prev.map((item) => (item.id === saved.id ? saved : item)));
    return saved;
  }, [call]);

  const upsertSshServer = useCallback(async (server: Partial<SSHServerRecord> & { host: string }): Promise<SSHServerRecord> => {
    const saved = await call<SSHServerRecord>('ssh.servers.upsert', server as unknown as Record<string, unknown>);
    setSshServers((prev) => {
      const idx = prev.findIndex((item) => item.id === saved.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = saved;
        return next;
      }
      return [saved, ...prev];
    });
    return saved;
  }, [call]);

  return {
    bots,
    agents,
    botChats,
    workSessions,
    projectMetas,
    workflows,
    workflowTasks,
    routines,
    sshServers,
    approvalChats,
    loading,
    error,
    clearError,
    reload,
    reloadWorkSessions,
    refreshBotChats,
    subscribeBotEvents,
    createBot,
    updateBot,
    setBotAvatar,
    deleteBot,
    listBotChats,
    createBotChat,
    renameBotChat,
    setBotChatArchived,
    deleteBotChat,
    listBotFiles,
    readBotFile,
    listBotWork,
    getBotChatHistory,
    setBotChatModel,
    sendBotChat,
    loadBotImage,
    cancelBotChat,
    resolveBotApproval,
    getSessionDetail,
    listBotMemory,
    addBotMemory,
    deleteBotMemory,
    upsertProjectMeta,
    createWorkflow,
    deleteWorkflow,
    upsertRoutine,
    deleteRoutine,
    runRoutine,
    upsertSshServer,
  };
}
