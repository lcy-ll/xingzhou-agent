import { useCallback, type Dispatch, type SetStateAction } from 'react';
import { engineCall, pickDirectory, revealDirectory } from '../bridge';
import type { ChatRecord, ProjectRecord, ProjectDirEntry, Notice } from '../types';

interface Options {
  chats: ChatRecord[];
  setChats: Dispatch<SetStateAction<ChatRecord[]>>;
  setProjects: Dispatch<SetStateAction<ProjectRecord[]>>;
  setActiveChatProject: (id: string | null) => Promise<void>;
  raiseNotice: (level: Notice['level'], message: string) => void;
  reportError: (error: unknown) => void;
}

export function useProjects({
  chats,
  setChats,
  setProjects,
  setActiveChatProject,
  raiseNotice,
  reportError,
}: Options) {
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

  return {
    pickAndAddProject,
    renameProject,
    removeProject,
    revealProject,
    archiveProjectChats,
    listProjectFiles,
  };
}
