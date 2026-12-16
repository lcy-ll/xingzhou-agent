import { useCallback, type Dispatch, type SetStateAction } from 'react';
import type { ChatRecord } from '../types';
import { engineCall } from '../bridge';

export function useChats(
  setChats: Dispatch<SetStateAction<ChatRecord[]>>,
  raiseNotice: (kind: 'info', text: string) => void,
  reportError: (error: unknown) => void,
) {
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

  return { renameChat, togglePinChat, toggleArchiveChat, toggleUnreadChat };
}
