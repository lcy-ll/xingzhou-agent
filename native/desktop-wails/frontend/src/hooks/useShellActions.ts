/** 主壳稳定回调聚合 Hook：借助 ref 保持传给子组件的操作函数引用稳定，减少无效重渲染。 */

import { useLayoutEffect, useMemo, useRef } from 'react';
import type { useEngine } from './useEngine';

/** 将引擎与抽屉控制回调包装为引用恒定的动作集合，供侧边栏、顶栏与输入框复用。 */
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
