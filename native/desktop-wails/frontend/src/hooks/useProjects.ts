/** 项目管理操作 Hook：封装添加、重命名、移除、Finder 打开、批量归档与目录枚举。 */

import { useCallback, type Dispatch, type SetStateAction } from 'react';
import { engineCall, pickDirectory, revealDirectory } from '../bridge';
import type { ChatRecord, ProjectRecord, ProjectDirEntry, Notice } from '../types';

interface Options {
  chats: ChatRecord[];
  setChats: Dispatch<SetStateAction<ChatRecord[]>>;
  setProjects: Dispatch<SetStateAction<ProjectRecord[]>>;
  setActiveChatProject: (id: string | null) => Promise<void>;
  setChatProject: (chatId: string, id: string | null) => Promise<void>;
  raiseNotice: (level: Notice['level'], message: string) => void;
  reportError: (error: unknown) => void;
}

/** 提供侧栏与输入框所需的项目增删改查及文件列表查询方法。 */
export function useProjects({
  chats,
  setChats,
  setProjects,
  setActiveChatProject,
  setChatProject,
  raiseNotice,
  reportError,
}: Options) {
  /** 调起目录选择框添加本地项目，并可选将其绑定到当前活动会话。 */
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

  /** 选择本地文件夹并绑定到指定会话（右键菜单「更换文件夹」）。 */
  const pickAndAddProjectForChat = useCallback(
    async (chatId: string) => {
      try {
        const dir = await pickDirectory();
        if (!dir) return;
        const proj = await engineCall<ProjectRecord>('project.add', { path: dir });
        setProjects((prev) => (prev.some((p) => p.id === proj.id) ? prev : [...prev, proj]));
        await setChatProject(chatId, proj.id);
      } catch (err) {
        reportError(err);
      }
    },
    [reportError, setChatProject, setProjects],
  );

  /** 重命名项目在侧栏中的展示名称（不改动本地目录名）。 */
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

  /** 从侧栏移除项目并解除其下会话的绑定关系（不删除磁盘文件）。 */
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

  /** 在系统文件管理器（Finder）中打开项目根目录。 */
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

  /** 批量归档指定项目下所有尚未归档的会话。 */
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

  /** 列出项目内指定相对子目录下的文件与文件夹条目，供 @ 引用补全使用。 */
  const listProjectFiles = useCallback(async (projectId: string, dir: string): Promise<ProjectDirEntry[]> => {
    const entries = await engineCall<ProjectDirEntry[]>('project.listFiles', { projectId, dir });
    return Array.isArray(entries) ? entries : [];
  }, []);

  return {
    pickAndAddProject,
    pickAndAddProjectForChat,
    renameProject,
    removeProject,
    revealProject,
    archiveProjectChats,
    listProjectFiles,
  };
}
