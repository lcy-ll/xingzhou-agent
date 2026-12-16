import { useLayoutEffect, useMemo, useRef } from 'react';
import type { useEngine } from './useEngine';

export function useShellActions(
  engine: ReturnType<typeof useEngine>,
  settings: () => void,
  insights: () => void,
  toggleReview: () => void,
  collapse: () => void,
  clearReview: () => void,
) {
  const current = { engine, settings, insights, toggleReview, collapse, clearReview };
  const ref = useRef(current);
  useLayoutEffect(() => {
    ref.current = current;
  });
  return useMemo(
    () => ({
      worktree: (project: Parameters<typeof engine.openWorktree>[0]) => ref.current.engine.openWorktree(project),
      openSettings: () => ref.current.settings(),
      insights: () => ref.current.insights(),
      review: () => ref.current.toggleReview(),
      collapse: () => ref.current.collapse(),
      selectChat: (id: string) => {
        ref.current.clearReview();
        void ref.current.engine.selectChat(id);
      },
      addProject: () => void ref.current.engine.pickAndAddProject(false),
      pickProject: () => void ref.current.engine.pickAndAddProject(true),
      warn: (text: string) => ref.current.engine.raiseNotice('warn', text),
      copy: (...args: Parameters<typeof engine.copyChatPart>) => ref.current.engine.copyChatPart(...args),
      exportChat: (...args: Parameters<typeof engine.exportChatMarkdown>) =>
        ref.current.engine.exportChatMarkdown(...args),
    }),
    [],
  );
}
