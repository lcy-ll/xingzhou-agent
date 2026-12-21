/** 多 Bot 群聊状态 Hook：加载群聊列表与详情、轮询运行中回复、发送消息、管理成员与回复模式。 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { engineCall } from '../../bridge';
import type { DraftImage } from '../../types';
import type {
  GroupCreateInput,
  GroupDetailData,
  GroupInfo,
  GroupMessage,
  GroupReplyTo,
  GroupTurn,
  GroupUpdatePatch,
} from './types';

const LAST_GROUP_KEY = 'xingzhou.ui.lastGroupId';

/** 读取上次打开的群聊 ID（仅浏览器本地偏好，群聊不存在时忽略）。 */
function readLastGroupId(): string {
  try {
    return window.localStorage.getItem(LAST_GROUP_KEY) || '';
  } catch {
    return '';
  }
}

function writeLastGroupId(id: string | null) {
  try {
    if (id) window.localStorage.setItem(LAST_GROUP_KEY, id);
    else window.localStorage.removeItem(LAST_GROUP_KEY);
  } catch {
    // 忽略受限存储错误
  }
}

function newClientMessageId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return uuid || `g-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 群聊状态管理 Hook。 */
export function useGroups(enabled: boolean) {
  const [groups, setGroups] = useState<GroupInfo[]>([]);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [detail, setDetail] = useState<GroupDetailData | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const activeRef = useRef<string | null>(null);
  activeRef.current = activeGroupId;
  const detailRef = useRef<GroupDetailData | null>(null);
  detailRef.current = detail;
  const restoredRef = useRef(false);
  const detailSeqRef = useRef(0);

  const reloadList = useCallback(async () => {
    if (!enabled) return;
    try {
      const list = await engineCall<GroupInfo[]>('bot.group.list');
      setGroups(Array.isArray(list) ? list : []);
    } catch {
      // 列表轮询失败保持已有数据，避免打断当前群聊界面
    }
  }, [enabled]);

  const fetchDetail = useCallback(async (groupId: string, silent = false): Promise<GroupDetailData | null> => {
    const seq = ++detailSeqRef.current;
    if (!silent) setLoading(true);
    try {
      const res = await engineCall<GroupDetailData>('bot.group.get', { groupId });
      if (seq !== detailSeqRef.current || activeRef.current !== groupId) return null;
      if (res && res.group) {
        const next = { group: res.group, messages: Array.isArray(res.messages) ? res.messages : [] };
        setDetail(next);
        setError('');
        return next;
      }
      return null;
    } catch (err) {
      if (seq !== detailSeqRef.current || activeRef.current !== groupId) return null;
      if (!silent) setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      if (seq === detailSeqRef.current) setLoading(false);
    }
  }, []);

  const selectGroup = useCallback((groupId: string) => {
    const sameGroup = activeRef.current === groupId;
    detailSeqRef.current++;
    setActiveGroupId(groupId);
    activeRef.current = groupId;
    setDetail(null);
    setError('');
    setLoading(true);
    writeLastGroupId(groupId);
    // 切换群聊时由详情轮询 useEffect 负责首次非静默拉取；重复点击当前群聊时主动刷新一次。
    if (sameGroup) void fetchDetail(groupId);
  }, [fetchDetail]);

  const clearActiveGroup = useCallback(() => {
    detailSeqRef.current++;
    setActiveGroupId(null);
    activeRef.current = null;
    setDetail(null);
    setError('');
    setLoading(false);
    writeLastGroupId(null);
  }, []);

  // 启动时拉取群聊列表并定时刷新侧栏预览
  useEffect(() => {
    if (!enabled) return;
    void reloadList();
    const timer = window.setInterval(() => void reloadList(), 3000);
    return () => window.clearInterval(timer);
  }, [enabled, reloadList]);

  // 首次拿到列表后恢复上次打开的群聊
  useEffect(() => {
    if (!enabled || restoredRef.current || groups.length === 0) return;
    restoredRef.current = true;
    const saved = readLastGroupId();
    if (saved && groups.some((group) => group.id === saved) && !activeRef.current) {
      selectGroup(saved);
    }
  }, [enabled, groups, selectGroup]);

  // 当前群聊详情轮询：首次拉取走非静默加载态，随后有 Bot 正在回复时加快刷新，以便展示流式文本与完成状态
  useEffect(() => {
    if (!enabled || !activeGroupId) return;
    let live = true;
    let timer: number | undefined;
    const tick = async () => {
      if (!live) return;
      const res = await fetchDetail(activeGroupId, true);
      if (!live) return;
      timer = window.setTimeout(() => void tick(), res?.group?.running ? 420 : 1500);
    };
    void fetchDetail(activeGroupId, false).then((res) => {
      if (!live) return;
      timer = window.setTimeout(() => void tick(), res?.group?.running ? 420 : 1500);
    });
    return () => {
      live = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [enabled, activeGroupId, fetchDetail]);

  const createGroup = useCallback(
    async (input: GroupCreateInput): Promise<GroupInfo> => {
      const created = await engineCall<GroupInfo>('bot.group.create', { ...input });
      await reloadList();
      return created;
    },
    [reloadList],
  );

  const updateGroup = useCallback(
    async (groupId: string, patch: GroupUpdatePatch): Promise<GroupInfo> => {
      const updated = await engineCall<GroupInfo>('bot.group.update', { groupId, ...patch });
      setGroups((prev) => prev.map((group) => (group.id === updated.id ? updated : group)));
      setDetail((prev) => (prev && prev.group.id === updated.id ? { ...prev, group: updated } : prev));
      void reloadList();
      return updated;
    },
    [reloadList],
  );

  const deleteGroup = useCallback(
    async (groupId: string) => {
      await engineCall('bot.group.delete', { groupId });
      if (activeRef.current === groupId) clearActiveGroup();
      await reloadList();
    },
    [clearActiveGroup, reloadList],
  );

  const sendMessage = useCallback(
    async (
      text: string,
      images: DraftImage[],
      replyTo: GroupReplyTo | null,
      requireApproval: boolean,
    ): Promise<GroupMessage | null> => {
      const groupId = activeRef.current;
      const trimmed = text.trim();
      if (!groupId || (!trimmed && images.length === 0)) return null;
      try {
        const payload: Record<string, unknown> = {
          groupId,
          clientMessageId: newClientMessageId(),
          text: trimmed,
          requireApproval,
        };
        if (images.length > 0) {
          payload.images = images.map((img) => ({ mediaType: img.mediaType, dataBase64: img.dataBase64 }));
        }
        if (replyTo) payload.replyTo = replyTo;
        const message = await engineCall<GroupMessage>('bot.group.send', payload);
        await fetchDetail(groupId, true);
        void reloadList();
        return message;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        throw err;
      }
    },
    [fetchDetail, reloadList],
  );

  // 强制压缩当前群聊上下文：把未压缩消息提炼为持久化摘要，减少后续请求的上下文长度。
  const compactGroup = useCallback(async (): Promise<GroupInfo | null> => {
    const groupId = activeRef.current;
    if (!groupId) return null;
    const updated = await engineCall<GroupInfo>('bot.group.compact', { groupId });
    setGroups((prev) => prev.map((group) => (group.id === updated.id ? updated : group)));
    setDetail((prev) => (prev && prev.group.id === updated.id ? { ...prev, group: updated } : prev));
    await fetchDetail(groupId, true);
    void reloadList();
    return updated;
  }, [fetchDetail, reloadList]);

  const stopGroup = useCallback(async () => {
    const groupId = activeRef.current;
    const current = detailRef.current;
    if (!groupId || !current) return;
    try {
      const taskIds: string[] = [];
      for (const message of current.messages) {
        for (const turn of message.turns || []) {
          if (turn.taskId && ['queued', 'running', 'waiting'].includes(turn.status)) {
            taskIds.push(turn.taskId);
          }
        }
      }
      await Promise.all(taskIds.map((taskId) => engineCall('task.cancel', { taskId }).catch(() => undefined)));
      await fetchDetail(groupId, true);
      void reloadList();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [fetchDetail, reloadList]);

  const resolveApproval = useCallback(
    async (turn: GroupTurn, decision: 'allow_once' | 'deny') => {
      const groupId = activeRef.current;
      if (!groupId || !turn.taskId || !turn.pendingApproval?.id) return;
      try {
        await engineCall('task.approve', { taskId: turn.taskId, approvalId: turn.pendingApproval.id, decision });
        await fetchDetail(groupId, true);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [fetchDetail],
  );

  const controlDiscussion = useCallback(
    async (messageId: string, action: 'pause' | 'resume' | 'end'): Promise<void> => {
      const groupId = activeRef.current;
      if (!groupId) return;
      try {
        await engineCall<GroupMessage>('bot.group.discussion', { groupId, messageId, action });
        await fetchDetail(groupId, true);
        void reloadList();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [fetchDetail, reloadList],
  );

  const reactTurn = useCallback(
    async (groupId: string, messageId: string, turnId: string, reaction: string): Promise<void> => {
      if (!groupId) return;
      try {
        await engineCall<GroupMessage>('bot.group.react', { groupId, messageId, turnId, reaction });
        await fetchDetail(groupId, true);
        void reloadList();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [fetchDetail, reloadList],
  );

  const retryTurn = useCallback(
    async (messageId: string, turnId: string, requireApproval: boolean): Promise<void> => {
      const groupId = activeRef.current;
      if (!groupId) return;
      try {
        await engineCall<GroupMessage>('bot.group.retry', { groupId, messageId, turnId, requireApproval });
        await fetchDetail(groupId, true);
        void reloadList();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [fetchDetail, reloadList],
  );

  return {
    groups,
    activeGroupId,
    detail,
    error,
    loading,
    selectGroup,
    clearActiveGroup,
    createGroup,
    updateGroup,
    deleteGroup,
    sendMessage,
    compactGroup,
    stopGroup,
    resolveApproval,
    retryTurn,
    controlDiscussion,
    reactTurn,
    refresh: () => {
      void reloadList();
      if (activeRef.current) void fetchDetail(activeRef.current, true);
    },
  };
}
