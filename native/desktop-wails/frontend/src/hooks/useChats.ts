/** 会话列表元数据操作 Hook：封装重命名、置顶、归档与未读状态切换。 */

import { useCallback, type Dispatch, type SetStateAction } from 'react';
import type { ChatRecord } from '../types';
import { engineCall } from '../bridge';

/** 提供修改单条会话标题、置顶、归档和未读状态的方法并同步本地列表。 */
export function useChats(
  setChats: Dispatch<SetStateAction<ChatRecord[]>>,
  raiseNotice: (kind: 'info', text: string) => void,
  reportError: (error: unknown) => void,
) {
  /** 修改指定会话的显示标题。 */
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

  /** 切换指定会话在侧栏中的置顶状态。 */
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

  /** 切换指定会话的归档状态并弹出提示。 */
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

  /** 手动标记或清除指定会话的未读状态。 */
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

  return { renameChat, togglePinChat, toggleArchiveChat, toggleUnreadChat };
}
