import type { ChatRecord, ProjectRecord } from '../types';

/**
 * 首页「接着上次继续」的会话范围：只取当前项目内的会话；
 * 未绑定项目时只取未绑定项目的会话，避免选了项目后仍混入其他项目的聊天。
 */
export function pickRecentChats(
  chats: ChatRecord[],
  activeChatId: string | null,
  activeProject: ProjectRecord | null,
  limit = 4,
): ChatRecord[] {
  const candidates = chats.filter((c) => !c.archived && c.id !== activeChatId && !c.botModelId);
  const scoped = activeProject
    ? candidates.filter((c) => c.projectId === activeProject.id)
    : candidates.filter((c) => !c.projectId);
  return [...scoped]
    .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || '') - Date.parse(a.updatedAt || a.createdAt || ''))
    .slice(0, limit);
}
