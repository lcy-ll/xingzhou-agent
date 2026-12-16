import { useCallback, useRef, useState, useEffect, type Dispatch, type SetStateAction } from 'react';
import type { MessageRecord, TaskActivity } from '../types';

export function useTasks(setMessagesByChat: Dispatch<SetStateAction<Record<string, MessageRecord[]>>>) {
  const [activityByTask, setActivityByTask] = useState<Record<string, TaskActivity | null>>({});
  const pendingDeltasRef = useRef<Map<string, { chatId: string; messageId: string; delta: string }>>(new Map());
  const flushTimerRef = useRef<number | null>(null);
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
  }, [setMessagesByChat]);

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

  useEffect(
    () => () => {
      if (flushTimerRef.current !== null) window.clearTimeout(flushTimerRef.current);
    },
    [],
  );
  return { activityByTask, setActivityByTask, flushDeltas, scheduleDelta };
}
