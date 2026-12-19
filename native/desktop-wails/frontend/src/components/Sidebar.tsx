/** 原生 macOS 风格左侧栏：主导航（新聊天）、项目树、最近与已归档会话、完整右键菜单及左下角独立设置按钮。 */

import { memo } from "react";
import { useEffect, useMemo, useRef, useState } from 'react';
import { handleTitlebarDoubleClick } from '../bridge';
import { formatRelativeTime } from '../format';
import type { ChatRecord, ProjectRecord } from '../types';
import { GroupAvatarStack } from '../features/group-chat/GroupChatView';
import type { GroupInfo } from '../features/group-chat/types';
import {
  IconArchive,
  IconBoat,
  IconBot,
  IconBranch,
  IconChevronRight,
  IconCopy,
  IconDownload,
  IconEdit,
  IconFolder,
  IconFolderOpen,
  IconNewChat,
  IconPin,
  IconPlus,
  IconSearch,
  IconSettings,
  IconSidebar,
  IconTrash,
} from './Icons';

/** 左侧栏组件属性。 */
interface SidebarProps {
  mode: string;
  connected: boolean;
  version?: string;
  chats: ChatRecord[];
  projects: ProjectRecord[];
  activeChatId: string | null;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  onNewChat: (projectId?: string | null) => void;
  onNewBot?: () => void;
  onSelectChat: (chatId: string) => void;
  onPickAddProject: () => void;
  onRenameProject: (projectId: string, name: string) => void;
  onRemoveProject: (projectId: string) => void;
  onRevealProject: (projectPath: string) => void;
  onArchiveProjectChats: (projectId: string) => void;
  onRenameChat: (chatId: string, title: string) => void;
  onTogglePin: (chatId: string, pinned: boolean) => void;
  onToggleUnread: (chatId: string, unread: boolean) => void;
  onToggleArchive: (chatId: string, archived: boolean) => void;
  onForkChat: (chatId: string) => void;
  onCopyChatPart: (chat: ChatRecord, part: 'name' | 'transcript' | 'id') => void;
  onExportChat: (chat: ChatRecord) => void;
  onDeleteChat: (chatId: string) => void;
  onToggleCollapse: () => void;
  onOpenSettings: () => void;
  onOpenProjectBots?: (projectId: string) => void;
  onChangeChatProject?: (chatId: string, projectId: string | null) => void;
  onPickProjectForChat?: (chatId: string) => void;
  groups?: GroupInfo[];
  activeGroupId?: string | null;
  onSelectGroup?: (groupId: string) => void;
  onNewGroup?: () => void;
  onRenameGroup?: (groupId: string, name: string) => void | Promise<unknown>;
  onManageGroup?: (group: GroupInfo) => void;
  onDeleteGroup?: (group: GroupInfo) => void | Promise<unknown>;
}

/** 侧栏右键菜单当前激活项状态。 */
type ContextMenuState =
  | { kind: 'chat'; x: number; y: number; chat: ChatRecord }
  | { kind: 'project'; x: number; y: number; project: ProjectRecord }
  | { kind: 'group'; x: number; y: number; group: GroupInfo }
  | null;

/** 轻量重命名弹窗的目标对象。 */
type RenameTarget =
  | { kind: 'chat'; id: string; value: string }
  | { kind: 'project'; id: string; value: string }
  | { kind: 'group'; id: string; value: string }
  | null;

// 左侧栏主视图实现（通过底部 memo 导出）
function SidebarView({
  mode,
  connected,
  version,
  chats,
  projects,
  activeChatId,
  searchInputRef,
  onNewChat,
  onNewBot,
  onSelectChat,
  onPickAddProject,
  onRenameProject,
  onRemoveProject,
  onRevealProject,
  onArchiveProjectChats,
  onRenameChat,
  onTogglePin,
  onToggleUnread,
  onToggleArchive,
  onForkChat,
  onCopyChatPart,
  onExportChat,
  onDeleteChat,
  onToggleCollapse,
  onOpenSettings,
  onOpenProjectBots,
  onChangeChatProject,
  onPickProjectForChat,
  groups = [],
  activeGroupId = null,
  onSelectGroup,
  onNewGroup,
  onRenameGroup,
  onManageGroup,
  onDeleteGroup,
}: SidebarProps) {
  const [query, setQuery] = useState('');
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [searchCollapsedProjects, setSearchCollapsedProjects] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<ContextMenuState>(null);
  const [copySubOpen, setCopySubOpen] = useState(false);
  const [projectSubOpen, setProjectSubOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<RenameTarget>(null);
  const [groupDeleteTarget, setGroupDeleteTarget] = useState<GroupInfo | null>(null);
  const [groupDeleteError, setGroupDeleteError] = useState('');
  const [groupDeleteBusy, setGroupDeleteBusy] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const lastExpandedChatRef = useRef<string | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  // 切换到某个项目会话（如刚创建的 Bot）时自动展开其所属项目。
  useEffect(() => {
    if (!activeChatId || lastExpandedChatRef.current === activeChatId) return;
    const projectId = chats.find((chat) => chat.id === activeChatId)?.projectId;
    if (!projectId) return;
    lastExpandedChatRef.current = activeChatId;
    setCollapsedProjects((prev) => (prev[projectId] ? { ...prev, [projectId]: false } : prev));
  }, [activeChatId, chats]);

  useEffect(() => {
    if (!menu) {
      setCopySubOpen(false); setProjectSubOpen(false);
      return;
    }
    const close = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(null);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(null);
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', onEsc);
    };
  }, [menu]);

  const projectMap = useMemo(() => {
    const map = new Map<string, ProjectRecord>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  const q = query.trim().toLowerCase();

  // 判断会话标题或所属项目名是否命中当前搜索词
  const matchesQuery = (chat: ChatRecord) => {
    if (!q) return true;
    if ((chat.title || '').toLowerCase().includes(q)) return true;
    const proj = chat.projectId ? projectMap.get(chat.projectId) : null;
    return Boolean(proj && proj.name.toLowerCase().includes(q));
  };

  const recentChats = useMemo(
    () => chats.filter((c) => !c.projectId && !c.archived && matchesQuery(c)),
    [chats, projectMap, q], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const archivedChats = useMemo(() => chats.filter((c) => Boolean(c.archived) && matchesQuery(c)), [chats, projectMap, q]); // eslint-disable-line react-hooks/exhaustive-deps
  const filteredGroups = useMemo(() => {
    if (!q) return groups;
    return groups.filter((group) => {
      if ((group.name || '').toLowerCase().includes(q)) return true;
      if ((group.latestPreview || '').toLowerCase().includes(q)) return true;
      if (group.members.some((member) => (member.name || '').toLowerCase().includes(q))) return true;
      const proj = group.projectId ? projectMap.get(group.projectId) : null;
      return Boolean(proj && proj.name.toLowerCase().includes(q));
    });
  }, [groups, projectMap, q]);

  const chatsByProject = useMemo(() => {
    const grouped = new Map<string, ChatRecord[]>();
    for (const c of chats) {
      if (c.archived || !c.projectId) continue;
      const list = grouped.get(c.projectId) || [];
      list.push(c);
      grouped.set(c.projectId, list);
    }
    return grouped;
  }, [chats]);

  // 打开会话条目右键菜单并防止溢出视口边界
  const openChatMenu = (e: React.MouseEvent, chat: ChatRecord) => {
    e.preventDefault();
    setCopySubOpen(false); setProjectSubOpen(false);
    setMenu({
      kind: 'chat',
      x: Math.min(e.clientX, window.innerWidth - 210),
      y: Math.min(e.clientY, window.innerHeight - 380),
      chat,
    });
  };

  // 打开项目分组右键菜单并防止溢出视口边界
  const openProjectMenu = (e: React.MouseEvent, project: ProjectRecord) => {
    e.preventDefault();
    setMenu({
      kind: 'project',
      x: Math.min(e.clientX, window.innerWidth - 210),
      y: Math.min(e.clientY, window.innerHeight - 200),
      project,
    });
  };

  // 打开群聊条目右键菜单并防止溢出视口边界
  const openGroupMenu = (e: React.MouseEvent, group: GroupInfo) => {
    e.preventDefault();
    e.stopPropagation();
    setCopySubOpen(false); setProjectSubOpen(false);
    setMenu({
      kind: 'group',
      x: Math.min(e.clientX, window.innerWidth - 210),
      y: Math.min(e.clientY, window.innerHeight - 190),
      group,
    });
  };

  // 渲染单条会话列表项（含未读点、Bot 标签、运行态及相对时间）
  const renderChatRow = (chat: ChatRecord, showProjectSub: boolean) => {
    const selected = !activeGroupId && chat.id === activeChatId;
    const proj = showProjectSub && chat.projectId ? projectMap.get(chat.projectId) : null;
    const rel = formatRelativeTime(chat.updatedAt || chat.createdAt, nowTick);
    return (
      <button
        key={chat.id}
        type="button"
        className={`session-item ${selected ? 'selected' : ''} ${chat.pinned ? 'pinned' : ''}`}
        onClick={() => onSelectChat(chat.id)}
        onContextMenu={(e) => openChatMenu(e, chat)}
      >
        <div className="session-row-top">
          <span className="session-title-wrap">
            {chat.unread && <i className="unread-dot" aria-label="未读" />}
            <span className="session-title">{chat.title || '新聊天'}</span>
            {chat.botModelId && <small className="bot-session-tag" title={chat.botModelId}>Bot</small>}
          </span>
          <span className="session-meta">
            {chat.activeTaskId && <i className="running-dot" />}
            <span className="session-time">{rel}</span>
          </span>
        </div>
        {proj && <div className="session-sub">{proj.name}</div>}
      </button>
    );
  };

  const modeBadge = !connected ? '已断开' : mode === 'mock' ? '模拟' : '本地';

  return (
    <aside className="sidebar">
      <div className="sidebar-brand wails-drag" onDoubleClick={handleTitlebarDoubleClick}>
        <div className="brand-left wails-no-drag">
          <span className="brand-mark">
            <IconBoat />
          </span>
          <span className="brand-title">行舟</span>
          <span className={`mode-chip ${connected ? '' : 'offline'}`}>{modeBadge}</span>
          <span className="beta-chip" title={version ? `测试版 v${version}` : '测试版'}>Beta</span>
        </div>
        <button
          type="button"
          className="icon-btn sm wails-no-drag"
          onClick={onToggleCollapse}
          title="收起侧边栏（⌘\）"
          aria-label="收起侧边栏"
        >
          <IconSidebar className="ico sm" />
        </button>
      </div>

      <div className="sidebar-actions">
        <button type="button" className="new-chat-btn" onClick={() => onNewChat()} title="新建聊天（⌘N）：沿用当前会话的项目绑定；不绑定项目的纯聊天点「最近」旁的 ＋">
          <IconNewChat />
          <span>新聊天</span>
          <kbd>⌘N</kbd>
        </button>

        {onNewBot && (
          <button
            type="button"
            className="nav-entry-btn"
            onClick={onNewBot}
            title="新建 Bot：可绑定项目协作，也可不绑定项目纯聊天"
          >
            <IconBot />
            <span>新建 Bot</span>
          </button>
        )}

        <label className="sidebar-search">
          <IconSearch />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSearchCollapsedProjects({});
            }}
            placeholder="搜索聊天或项目…"
          />
        </label>
      </div>

      <div className="sidebar-list-wrap">
        {/* 群聊：多个 Bot 共享上下文的讨论室 */}
        {(onNewGroup || groups.length > 0) && (
          <div className="sidebar-group-section">
            <div className="sidebar-section-head">
              <span className="sidebar-section-label">群聊</span>
              {onNewGroup && (
                <button type="button" className="section-icon-btn" onClick={onNewGroup} title="新建群聊">
                  <IconPlus />
                </button>
              )}
            </div>
            {filteredGroups.length === 0 ? (
              <div className="sidebar-group-empty">
                {q ? '没有匹配的群聊' : '还没有群聊，点击 ＋ 让多个 Bot 在共享上下文里讨论'}
              </div>
            ) : (
              <div className="group-list">
                {filteredGroups.map((group) => {
                  const selected = group.id === activeGroupId;
                  const rel = formatRelativeTime(group.latestAt || group.updatedAt, nowTick);
                  const proj = group.projectId ? projectMap.get(group.projectId) : null;
                  return (
                    <button
                      key={group.id}
                      type="button"
                      className={`group-row ${selected ? 'selected' : ''}`}
                      onClick={() => onSelectGroup?.(group.id)}
                      onContextMenu={(e) => openGroupMenu(e, group)}
                      title={group.name}
                    >
                      <GroupAvatarStack members={group.members} />
                      <span className="group-row-main">
                        <span className="group-row-top">
                          <span className="group-row-name">{group.name}</span>
                          {group.running && <i className="running-dot" />}
                          <span className="group-row-time">{rel}</span>
                        </span>
                        <span className="group-row-preview">{group.latestPreview || '还没有消息'}</span>
                        {proj && <span className="group-row-sub">{proj.name}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* 项目目录树 */}
        <div className="sidebar-section-head">
          <span className="sidebar-section-label">项目</span>
          <button
            type="button"
            className="section-icon-btn"
            onClick={onPickAddProject}
            title="添加本地项目目录"
          >
            <IconPlus />
          </button>
        </div>

        {projects.length === 0 ? (
          <div className="sidebar-hint">点击右侧 ＋ 绑定本地项目目录</div>
        ) : (
          <div className="project-tree">
            {projects.map((proj) => {
              const allProjChats = chatsByProject.get(proj.id) || [];
              const projChats = allProjChats.filter(matchesQuery);
              const projBotCount = allProjChats.filter((c) => Boolean(c.botModelId)).length;
              const collapsed = Boolean((q ? searchCollapsedProjects : collapsedProjects)[proj.id]);
              const setCollapsed = q ? setSearchCollapsedProjects : setCollapsedProjects;
              return (
                <div key={proj.id} className="project-branch">
                  <div
                    className="project-row"
                    title={proj.path}
                    onContextMenu={(e) => openProjectMenu(e, proj)}
                  >
                    <button
                      type="button"
                      className="project-toggle"
                      onClick={() =>
                        setCollapsed((prev) => ({ ...prev, [proj.id]: !prev[proj.id] }))
                      }
                    >
                      {collapsed ? <IconFolder className="ico" /> : <IconFolderOpen className="ico" />}
                      <span className="project-name">{proj.name}</span>
                    </button>
                    {onOpenProjectBots && (
                      <button
                        type="button"
                        className={`project-bots-entry ${projBotCount > 0 ? 'has-bots' : ''}`}
                        title={`打开「${proj.name}」的 Bot 指挥台${projBotCount > 0 ? `（${projBotCount} 个 Bot）` : ''}`}
                        onClick={() => onOpenProjectBots(proj.id)}
                      >
                        <IconBot className="ico xs" />
                        <span>Bot</span>
                        {projBotCount > 0 && <em className="project-bots-count">{projBotCount}</em>}
                      </button>
                    )}
                    <button
                      type="button"
                      className="project-add-chat"
                      title={`在「${proj.name}」中新建聊天`}
                      onClick={() => onNewChat(proj.id)}
                    >
                      <IconPlus className="ico sm" />
                    </button>
                  </div>
                  {!collapsed && projChats.length > 0 && (
                    <div className="project-children">{projChats.map((c) => renderChatRow(c, false))}</div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* 最近聊天：不绑定项目的纯聊天 */}
        <div className="sidebar-section-head spaced">
          <span className="sidebar-section-label">最近</span>
          <button
            type="button"
            className="section-icon-btn"
            onClick={() => onNewChat(null)}
            title="新建不绑定项目的聊天（纯聊天）"
            aria-label="新建不绑定项目的聊天"
          >
            <IconPlus />
          </button>
        </div>
        {recentChats.length === 0 ? (
          <div className="sidebar-empty">{q ? '没有匹配的未绑定聊天' : '暂无未绑定项目的聊天，点右侧 ＋ 新建纯聊天'}</div>
        ) : (
          <div className="session-list">{recentChats.map((chat) => renderChatRow(chat, false))}</div>
        )}

        {/* 已归档抽屉 */}
        {archivedChats.length > 0 && (
          <details className="archived-drawer">
            <summary>
              <IconArchive className="ico sm" />
              <span>已归档（{archivedChats.length}）</span>
            </summary>
            <div className="session-list archived-list">
              {archivedChats.map((chat) => renderChatRow(chat, true))}
            </div>
          </details>
        )}
      </div>

      <div className="sidebar-footer">
        <button type="button" className="settings-entry-btn" onClick={onOpenSettings} title="打开设置（⌘,）">
          <IconSettings />
          <span>设置</span>
          <kbd>⌘,</kbd>
        </button>
      </div>

      {/* 聊天右键菜单 */}
      {menu?.kind === 'chat' && (
        <div
          ref={menuRef}
          className="context-menu"
          style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
        >
          <button
            type="button"
            onClick={() => {
              setRenameTarget({ kind: 'chat', id: menu.chat.id, value: menu.chat.title || '' });
              setMenu(null);
            }}
          >
            <IconEdit />
            <span>重命名…</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onTogglePin(menu.chat.id, !menu.chat.pinned);
              setMenu(null);
            }}
          >
            <IconPin />
            <span>{menu.chat.pinned ? '取消置顶' : '置顶聊天'}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onToggleUnread(menu.chat.id, !menu.chat.unread);
              setMenu(null);
            }}
          >
            <i className="menu-dot" />
            <span>{menu.chat.unread ? '标为已读' : '标记未读'}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onForkChat(menu.chat.id);
              setMenu(null);
            }}
          >
            <IconBranch />
            <span>创建分支</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setProjectSubOpen((v) => !v);
              setCopySubOpen(false);
            }}
          >
            <IconFolder />
            <span className="menu-flex">更换文件夹</span>
            <IconChevronRight className="ico sm" />
          </button>
          {projectSubOpen && (
            <div className="context-submenu-inline" aria-label="更换文件夹">
              <button
                type="button"
                onClick={() => {
                  onPickProjectForChat?.(menu.chat.id);
                  setMenu(null);
                }}
              >
                <span>选择本地文件夹…</span>
              </button>
              {menu.chat.projectId && (
                <button
                  type="button"
                  onClick={() => {
                    onChangeChatProject?.(menu.chat.id, null);
                    setMenu(null);
                  }}
                >
                  <span>使用本地工作区（无项目）</span>
                </button>
              )}
              {projects
                .filter((p) => p.id !== menu.chat.projectId)
                .map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    title={p.path}
                    onClick={() => {
                      onChangeChatProject?.(menu.chat.id, p.id);
                      setMenu(null);
                    }}
                  >
                    <span>{p.name}</span>
                  </button>
                ))}
            </div>
          )}

          <div className="context-menu-sep" />

          <button type="button" onClick={() => { setCopySubOpen((v) => !v); setProjectSubOpen(false); }}>
            <IconCopy />
            <span className="menu-flex">复制</span>
            <IconChevronRight className="ico sm" />
          </button>
          {copySubOpen && (
            <div className="context-submenu-inline">
              <button
                type="button"
                onClick={() => {
                  onCopyChatPart(menu.chat, 'name');
                  setMenu(null);
                }}
              >
                <span>复制名称</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  onCopyChatPart(menu.chat, 'transcript');
                  setMenu(null);
                }}
              >
                <span>复制聊天记录</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  onCopyChatPart(menu.chat, 'id');
                  setMenu(null);
                }}
              >
                <span>复制 ID</span>
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => {
              onExportChat(menu.chat);
              setMenu(null);
            }}
          >
            <IconDownload />
            <span>导出 Markdown…</span>
          </button>

          <button
            type="button"
            onClick={() => {
              onToggleArchive(menu.chat.id, !menu.chat.archived);
              setMenu(null);
            }}
          >
            <IconArchive />
            <span>{menu.chat.archived ? '取消归档' : '归档聊天'}</span>
          </button>

          <div className="context-menu-sep" />
          <button
            type="button"
            className="danger"
            onClick={() => {
              onDeleteChat(menu.chat.id);
              setMenu(null);
            }}
          >
            <IconTrash />
            <span>删除聊天</span>
          </button>
        </div>
      )}

      {/* 群聊右键菜单 */}
      {menu?.kind === 'group' && (
        <div
          ref={menuRef}
          className="context-menu"
          role="menu"
          aria-label={`群聊 ${menu.group.name} 操作`}
          style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
        >
          <button
            type="button"
            onClick={() => {
              setRenameTarget({ kind: 'group', id: menu.group.id, value: menu.group.name });
              setMenu(null);
            }}
          >
            <IconEdit />
            <span>重命名…</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onManageGroup?.(menu.group);
              setMenu(null);
            }}
          >
            <IconBot />
            <span>管理成员</span>
          </button>
          <div className="context-menu-sep" />
          <button
            type="button"
            className="danger"
            onClick={() => {
              setGroupDeleteError('');
              setGroupDeleteTarget(menu.group);
              setMenu(null);
            }}
          >
            <IconTrash />
            <span>删除群聊</span>
          </button>
        </div>
      )}

      {/* 项目右键菜单 */}
      {menu?.kind === 'project' && (
        <div
          ref={menuRef}
          className="context-menu"
          style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
        >
          <button
            type="button"
            onClick={() => {
              setRenameTarget({ kind: 'project', id: menu.project.id, value: menu.project.name });
              setMenu(null);
            }}
          >
            <IconEdit />
            <span>重命名项目…</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onRevealProject(menu.project.path);
              setMenu(null);
            }}
          >
            <IconFolder />
            <span>在 Finder 中显示</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onArchiveProjectChats(menu.project.id);
              setMenu(null);
            }}
          >
            <IconArchive />
            <span>归档该项目聊天</span>
          </button>
          <div className="context-menu-sep" />
          <button
            type="button"
            className="danger"
            onClick={() => {
              onRemoveProject(menu.project.id);
              setMenu(null);
            }}
          >
            <IconTrash />
            <span>从侧栏移除</span>
          </button>
        </div>
      )}

      {/* 轻量重命名弹窗 */}
      {renameTarget && (
        <div className="modal-backdrop" onMouseDown={() => setRenameTarget(null)}>
          <form
            className="mini-dialog"
            onMouseDown={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              const next = renameTarget.value.trim();
              if (next) {
                if (renameTarget.kind === 'chat') onRenameChat(renameTarget.id, next);
                else if (renameTarget.kind === 'project') onRenameProject(renameTarget.id, next);
                else onRenameGroup?.(renameTarget.id, next);
              }
              setRenameTarget(null);
            }}
          >
            <h3>{renameTarget.kind === 'chat' ? '重命名聊天' : renameTarget.kind === 'project' ? '重命名项目' : '重命名群聊'}</h3>
            <input
              type="text"
              autoFocus
              maxLength={120}
              value={renameTarget.value}
              onChange={(e) => setRenameTarget({ ...renameTarget, value: e.target.value })}
            />
            <div className="mini-dialog-actions">
              <button type="button" className="btn-outline" onClick={() => setRenameTarget(null)}>
                取消
              </button>
              <button type="submit" className="btn-primary">
                保存
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 删除群聊确认弹窗 */}
      {groupDeleteTarget && (
        <div
          className="modal-backdrop"
          onMouseDown={() => {
            if (!groupDeleteBusy) setGroupDeleteTarget(null);
          }}
        >
          <form
            className="mini-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="删除群聊"
            onMouseDown={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              if (!onDeleteGroup || groupDeleteBusy) return;
              setGroupDeleteBusy(true);
              setGroupDeleteError('');
              try {
                await onDeleteGroup(groupDeleteTarget);
                setGroupDeleteTarget(null);
              } catch (err) {
                setGroupDeleteError(err instanceof Error ? err.message : String(err));
              } finally {
                setGroupDeleteBusy(false);
              }
            }}
          >
            <h3>删除群聊</h3>
            <p className="mini-dialog-desc">
              确定删除「{groupDeleteTarget.name}」吗？群聊消息与成员 Bot 的群内会话记录会被一并清除，无法恢复。
            </p>
            {groupDeleteError && <p className="bot-error" role="alert">{groupDeleteError}</p>}
            <div className="mini-dialog-actions">
              <button
                type="button"
                className="btn-outline"
                disabled={groupDeleteBusy}
                onClick={() => setGroupDeleteTarget(null)}
              >
                取消
              </button>
              <button type="submit" className="btn-danger" disabled={groupDeleteBusy}>
                {groupDeleteBusy ? '删除中…' : '删除群聊'}
              </button>
            </div>
          </form>
        </div>
      )}
    </aside>
  );
}

/** 带记忆化优化的左侧导航与会话管理栏组件。 */
export const Sidebar = memo(SidebarView);
