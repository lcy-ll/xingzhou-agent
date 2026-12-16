import { useCallback } from 'react';
import { openProjectFile, revealProjectFile } from '../bridge';
import type { ChatRecord, TaskInfo, TaskResult, ProjectRecord, Notice } from '../types';

interface Options {
  activeChatId: string | null;
  chats: ChatRecord[];
  projects: ProjectRecord[];
  tasksById: Record<string, TaskInfo>;
  resultsByTask: Record<string, TaskResult>;
  raiseNotice: (level: Notice['level'], message: string) => void;
  reportError: (error: unknown) => void;
}

export function useOutputFiles({
  activeChatId,
  chats,
  projects,
  tasksById,
  resultsByTask,
  raiseNotice,
  reportError,
}: Options) {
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

  return { handleOpenProjectFile, handleRevealProjectFile };
}
