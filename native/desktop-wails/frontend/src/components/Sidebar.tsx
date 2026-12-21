/** 原生 macOS 风格左侧栏：主导航（新聊天）、项目树、最近与已归档会话、完整右键菜单及左下角独立设置按钮。 */

import { memo } from "react";
import { useEffect, useMemo, useRef, useState } from 'react';
import { handleTitlebarDoubleClick } from '../bridge';
import { formatRelativeTime } from '../format';
import type { ChatRecord, ProjectRecord } from '../types';
import { GroupAvatarStack } from '../features/group-chat/GroupChatView';
import type { GroupInfo } from '../features/group-chat/types';
import { CrewAvatar } from '../features/crew-avatars/CrewAvatar';
import { CrewAvatarModal } from '../features/crew-avatars/CrewAvatarPicker';
import { BotAvatarBadge } from '../features/bots/BotAvatarBadge';
import '../features/bots/botWorkbench.css';
import type { ActiveView, BotChatRecord, BotRecord, SessionRecord, WorkflowTaskRecord } from '../features/bots/types';
import type { WorkflowDefinition, WorkflowTaskState } from '../features/workflows/types';
import '../styles/new-chat-home.css';
import {
  IconArchive,
  IconBoat,
  IconBot,
  IconBranch,
  IconChat,
  IconChevronRight,
  IconCompass,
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
  IconShieldAlert,
  IconSidebar,
  IconSliders,
  IconStop,
  IconTarget,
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
  onChangeChatProject?: (chatId: string, projectId: string | null) => void;
  onPickProjectForChat?: (chatId: string) => void;
  groups?: GroupInfo[];
  activeGroupId?: string | null;
  onSelectGroup?: (groupId: string) => void;
  onNewGroup?: () => void;
  onRenameGroup?: (groupId: string, name: string) => void | Promise<unknown>;
  onManageGroup?: (group: GroupInfo) => void;
  onDeleteGroup?: (group: GroupInfo) => void | Promise<unknown>;
  /** 最终版三段式导航与 Bot 工作会话扩展 props。 */
  activeView?: ActiveView;
  bots?: BotRecord[];
  /** 每个 Bot 的对话列表（按 botId 分组），用于侧栏 Bot 卡片展开显示。 */
  botConversations?: Record<string, BotChatRecord[]>;
  /** 每个 Bot 当前有待审批对话的 chatId 列表（Bot 审批事件驱动）。 */
  approvalChats?: Record<string, string[]>;
  workSessions?: SessionRecord[];
  workflowTasks?: WorkflowTaskRecord[];
  onNavigate?: (view: ActiveView) => void;
  onNewBotChat?: (botId: string) => void | Promise<unknown>;
  onOpenProjectPage?: (projectId: string) => void;
  onSelectWorkSession?: (session: SessionRecord) => void;
  onSelectWorkflowTask?: (taskId: string) => void;
  /** Bot 侧栏菜单操作：对话重命名/归档/删除与 Bot 暂停恢复。 */
  onRenameBotChat?: (botId: string, chatId: string, title: string) => Promise<unknown>;
  onArchiveBotChat?: (botId: string, chatId: string, archived: boolean) => Promise<unknown>;
  onDeleteBotChat?: (botId: string, chatId: string) => Promise<void>;
  onUpdateBot?: (input: { id: string; paused?: boolean }) => Promise<unknown>;
}

/** 侧栏右键菜单当前激活项状态。 */
type ContextMenuState =
  | { kind: 'chat'; x: number; y: number; chat: ChatRecord }
  | { kind: 'project'; x: number; y: number; project: ProjectRecord }
  | { kind: 'group'; x: number; y: number; group: GroupInfo }
  | { kind: 'bot'; x: number; y: number; bot: BotRecord }
  | { kind: 'botchat'; x: number; y: number; bot: BotRecord; chat: BotChatRecord }
  | null;

/** 轻量重命名弹窗的目标对象。 */
type RenameTarget =
  | { kind: 'chat'; id: string; value: string }
  | { kind: 'project'; id: string; value: string }
  | { kind: 'group'; id: string; value: string }
  | { kind: 'botchat'; botId: string; id: string; value: string }
  | null;

/** Bot 运行状态到中文文案的映射（与 BotStatus 对应）。 */
const BOT_STATUS_TEXT: Record<string, string> = {
  idle: '空闲',
  running: '运行中',
  needs_you: '需要你',
  paused: '已暂停',
};

interface SidebarWorkflowRound {
  id: string;
  stepCode: string;
  stepName: string;
  status: string;
  note: string;
}

/** 从工作流任务的快照与状态 JSON 解析步骤轮次，供左侧栏项目树展开展示。 */
function parseSidebarWorkflowRounds(task: WorkflowTaskRecord): SidebarWorkflowRound[] {
  if (!task.stateJson) return [];
  let state: WorkflowTaskState | null = null;
  let def: WorkflowDefinition | null = null;
  try {
    state = JSON.parse(task.stateJson) as WorkflowTaskState;
  } catch {
    return [];
  }
  if (task.workflowSnapshotJson) {
    try {
      def = JSON.parse(task.workflowSnapshotJson) as WorkflowDefinition;
    } catch {
      def = null;
    }
  }
  const steps = def?.steps || [];
  const stepIndexMap = new Map<string, { code: string; name: string }>();
  steps.forEach((s, idx) => {
    stepIndexMap.set(s.id, {
      code: String(idx + 1).padStart(2, '0'),
      name: s.name || s.id,
    });
  });
  const rounds = Array.isArray(state?.rounds) ? state.rounds : [];
  return rounds.map((r, idx) => {
    const info = stepIndexMap.get(r.stepId);
    const code = info?.code || String(idx + 1).padStart(2, '0');
    const name = info?.name || r.stepId;
    return {
      id: r.id || `${r.stepId}-${idx}`,
      stepCode: code,
      stepName: name,
      status: r.status || '',
      note: (r.note || r.outcome || '').trim(),
    };
  });
}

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
  onChangeChatProject,
  onPickProjectForChat,
  groups = [],
  activeGroupId = null,
  onSelectGroup,
  onNewGroup,
  onRenameGroup,
  onManageGroup,
  onDeleteGroup,
  activeView = { kind: 'chat' },
  bots = [],
  botConversations = {},
  approvalChats = {},
  workSessions = [],
  workflowTasks = [],
  onNavigate,
  onNewBotChat,
  onOpenProjectPage,
  onSelectWorkSession,
  onSelectWorkflowTask,
  onRenameBotChat,
  onArchiveBotChat,
  onDeleteBotChat,
  onUpdateBot,
}: SidebarProps) {
  const [query, setQuery] = useState('');
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [searchCollapsedProjects, setSearchCollapsedProjects] = useState<Record<string, boolean>>({});
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const createMenuRef = useRef<HTMLElement>(null);
  const [renameError, setRenameError] = useState('');
  const [groupsExpanded, setGroupsExpanded] = useState(true);
  // Bot 卡片默认展开显示其对话；这里记录被用户折叠的 Bot。
  const [collapsedBots, setCollapsedBots] = useState<Record<string, boolean>>({});
  // 工作流任务展开/折叠态（记录手动切换后的状态；未记录时首个含步骤的任务默认展开）。
  const [wfTaskExpanded, setWfTaskExpanded] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<ContextMenuState>(null);
  const [copySubOpen, setCopySubOpen] = useState(false);
  const [projectSubOpen, setProjectSubOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<RenameTarget>(null);
  const [avatarTarget, setAvatarTarget] = useState<{ id: string; name: string } | null>(null);
  const [groupDeleteTarget, setGroupDeleteTarget] = useState<GroupInfo | null>(null);
  const [groupDeleteError, setGroupDeleteError] = useState('');
  const [groupDeleteBusy, setGroupDeleteBusy] = useState(false);
  const [botChatDeleteTarget, setBotChatDeleteTarget] = useState<{ bot: BotRecord; chat: BotChatRecord } | null>(null);
  const [botChatDeleteError, setBotChatDeleteError] = useState('');
  const [botChatDeleteBusy, setBotChatDeleteBusy] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const lastExpandedChatRef = useRef<string | null>(null);

  // 新建菜单：点击外部或按 Esc 自动收起，避免停留在展开态。
  useEffect(() => {
    if (!createMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (createMenuRef.current && !createMenuRef.current.contains(event.target as Node)) {
        setCreateMenuOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setCreateMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [createMenuOpen]);

  useEffect(() => {
    setRenameError('');
  }, [renameTarget]);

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

  // 切换到某个 Bot 时自动展开它的对话列表。
  useEffect(() => {
    if (activeView.kind !== 'bot' && activeView.kind !== 'edit_bot') return;
    const botId = activeView.botId;
    setCollapsedBots((prev) => (prev[botId] ? { ...prev, [botId]: false } : prev));
  }, [activeView]);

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

  // 未绑定项目的会话按「普通聊天 / Bot」分开列出，避免两种条目混在同一个列表里难以分辨。
  const botChats = useMemo(
    () => chats.filter((c) => !c.projectId && !c.archived && Boolean(c.botModelId) && matchesQuery(c)),
    [chats, projectMap, q], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const recentChats = useMemo(
    () => chats.filter((c) => !c.projectId && !c.archived && !c.botModelId && matchesQuery(c)),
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

  // 打开 Bot 卡片右键菜单并防止溢出视口边界。
  const openBotMenu = (e: React.MouseEvent, bot: BotRecord) => {
    e.preventDefault();
    e.stopPropagation();
    setCopySubOpen(false); setProjectSubOpen(false);
    setMenu({
      kind: 'bot',
      x: Math.min(e.clientX, window.innerWidth - 220),
      y: Math.min(e.clientY, window.innerHeight - 260),
      bot,
    });
  };

  // 打开 Bot 对话行右键菜单。
  const openBotChatMenu = (e: React.MouseEvent, bot: BotRecord, chat: BotChatRecord) => {
    e.preventDefault();
    e.stopPropagation();
    setCopySubOpen(false); setProjectSubOpen(false);
    setMenu({
      kind: 'botchat',
      x: Math.min(e.clientX, window.innerWidth - 220),
      y: Math.min(e.clientY, window.innerHeight - 220),
      bot,
      chat,
    });
  };

  // 渲染单条会话列表项（含未读点、Bot 头像或普通聊天占位图标、运行态及相对时间）
  const renderChatRow = (chat: ChatRecord, showProjectSub: boolean, showChatIcon = false) => {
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
            {chat.botModelId ? (
              <CrewAvatar
                botId={chat.id}
                size={20}
                className="session-bot-avatar"
                title={`${chat.title || 'Bot'} · ${chat.botModelId}`}
              />
            ) : showChatIcon ? (
              <span className="session-chat-icon" aria-hidden="true">
                <IconChat />
              </span>
            ) : null}
            <span className="session-title">{chat.title || '新聊天'}</span>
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
  const pendingApprovalBots = useMemo(
    () => bots.filter((b) => (approvalChats[b.id] || []).length > 0),
    [bots, approvalChats],
  );
  const pendingApprovalCount = useMemo(
    () => Object.values(approvalChats).reduce((sum, ids) => sum + ids.length, 0),
    [approvalChats],
  );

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
        {onNavigate ? (
          <nav className="sb-top-nav" aria-label="主导航" ref={createMenuRef}>
            <button
              type="button"
              className="sb-nav-item"
              onClick={() => setCreateMenuOpen((v) => !v)}
              aria-expanded={createMenuOpen}
            >
              <IconPlus />
              <span>新建</span>
            </button>
            {createMenuOpen && (
              <div className="sb-create-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCreateMenuOpen(false);
                    onNewChat(null);
                  }}
                >
                  <IconNewChat className="ico sm" />
                  <span>新对话</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCreateMenuOpen(false);
                    if (onNewBot) onNewBot();
                    else onNavigate({ kind: 'new_bot' });
                  }}
                >
                  <IconBot className="ico sm" />
                  <span>新建 Bot</span>
                </button>
                {onNewGroup && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setCreateMenuOpen(false);
                      onNewGroup();
                    }}
                  >
                    <IconChat className="ico sm" />
                    <span>新建群聊</span>
                  </button>
                )}
              </div>
            )}
            <button
              type="button"
              className={`sb-nav-item ${activeView.kind === 'overview' ? 'active' : ''}`}
              onClick={() => onNavigate({ kind: 'overview' })}
            >
              <IconCompass />
              <span>概览</span>
            </button>
            <button
              type="button"
              className={`sb-nav-item ${activeView.kind === 'workflows' ? 'active' : ''}`}
              onClick={() => onNavigate({ kind: 'workflows' })}
            >
              <IconTarget />
              <span>工作流</span>
            </button>
            <button
              type="button"
              className={`sb-nav-item ${activeView.kind === 'routines' ? 'active' : ''}`}
              onClick={() => onNavigate({ kind: 'routines' })}
            >
              <IconSliders />
              <span>定时任务</span>
            </button>
          </nav>
        ) : (
          <div className="sidebar-create-row">
            <button type="button" className="new-chat-btn" onClick={() => onNewChat(null)} title="新建不绑定项目的聊天（⌘N）">
              <IconNewChat />
              <span>新聊天</span>
              <kbd>⌘N</kbd>
            </button>
            {onNewBot && (
              <button
                type="button"
                className="nav-entry-btn new-bot-btn"
                onClick={onNewBot}
                title="新建 Bot"
              >
                <IconBot />
                <span>新建 Bot</span>
              </button>
            )}
          </div>
        )}

        {pendingApprovalBots.length > 0 && onNavigate && (
          <div className="sb-needs-you" role="status" aria-label="等待你审批">
            <div className="sb-needs-you-title">
              <IconShieldAlert className="ico sm" />
              <span>需要你审批（{pendingApprovalCount}）</span>
            </div>
            {pendingApprovalBots.map((bot) => (
              <button
                key={bot.id}
                type="button"
                className="sb-needs-you-row"
                onClick={() => onNavigate({ kind: 'bot', botId: bot.id, chatId: approvalChats[bot.id]?.[0] })}
                title={`打开 ${bot.name} 的待审批对话`}
              >
                <BotAvatarBadge avatar={bot.avatar} name={bot.name} size={20} />
                <span className="sb-needs-you-name">{bot.name}</span>
                <span className="sb-needs-you-tag">等待审批</span>
              </button>
            ))}
          </div>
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
            placeholder="搜索 Bot、群聊、项目或会话…"
          />
        </label>
      </div>

      <div className="sidebar-list-wrap">
        {/* 第 2 段：Bots 区（含可折叠群聊子分组与 ＋ 新建 Bot） */}
        <section className="sb-section" aria-label="Bot">
          <div className="sidebar-section-head">
            <span className="sidebar-section-label">Bot</span>
            {onNewBot && (
              <button type="button" className="section-icon-btn" onClick={onNewBot} title="新建 Bot">
                <IconPlus />
              </button>
            )}
          </div>

          {bots
            .filter((b) => {
              if (!q) return true;
              if (b.name.toLowerCase().includes(q) || b.handle.toLowerCase().includes(q)) return true;
              return (botConversations[b.id] || []).some((c) =>
                (c.kind === 'main' ? '主对话' : c.title || '新对话').toLowerCase().includes(q),
              );
            })
            .map((bot) => {
              const selected =
                (activeView.kind === 'bot' || activeView.kind === 'edit_bot') && activeView.botId === bot.id;
              const collapsed = Boolean(collapsedBots[bot.id]);
              const st = bot.paused ? 'paused' : bot.runtimeStatus || 'idle';
              const chats = (botConversations[bot.id] || []).filter((c) => !c.archived);
              const defaultChatId = bot.defaultChatId || chats.find((c) => c.kind === 'main')?.id || chats[0]?.id || '';
              const rel = formatRelativeTime(bot.updatedAt || bot.createdAt, nowTick);
              return (
                <div key={bot.id} className={`sb-bot-card${selected ? ' selected' : ''}${collapsed ? '' : ' expanded'}`}>
                  <div className="sb-bot-card-head" onContextMenu={(e) => openBotMenu(e, bot)}>
                    <button
                      type="button"
                      className="sb-bot-card-main"
                      onClick={() =>
                        onNavigate?.({
                          kind: 'bot',
                          botId: bot.id,
                          chatId: approvalChats[bot.id]?.[0],
                        })
                      }
                    >
                      <BotAvatarBadge avatar={bot.avatar} name={bot.name} size={32} />
                      <span className="sb-bot-card-info">
                        <span className="sb-bot-card-top">
                          <span className="sb-bot-card-name">{bot.name}</span>
                          <span className={`status-dot ${st}`} title={BOT_STATUS_TEXT[st] || st} />
                          {approvalChats[bot.id]?.length ? (
                            <span className="sb-bot-approval-flag">待审批</span>
                          ) : null}
                        </span>
                        <span className="sb-bot-card-meta">
                          <span>{chats.length} 个对话</span>
                          <span className="sb-bot-card-sep">·</span>
                          <span className="sb-bot-card-time">{rel}</span>
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="sb-bot-card-more"
                      aria-label={`${bot.name} 操作`}
                      title="Bot 操作"
                      onClick={(e) => {
                        e.stopPropagation();
                        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                        setMenu({
                          kind: 'bot',
                          x: Math.max(8, Math.min(rect.left, window.innerWidth - 220)),
                          y: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 260)),
                          bot,
                        });
                      }}
                    >
                      ⋯
                    </button>
                    <button
                      type="button"
                      className={`sb-bot-card-toggle${collapsed ? '' : ' expanded'}`}
                      aria-label={collapsed ? '展开 Bot 对话' : '收起 Bot 对话'}
                      title={collapsed ? '展开 Bot 对话' : '收起 Bot 对话'}
                      onClick={() => setCollapsedBots((prev) => ({ ...prev, [bot.id]: !prev[bot.id] }))}
                    >
                      <IconChevronRight className="ico sm" />
                    </button>
                  </div>
                  {!collapsed && (
                    <div className="sb-bot-card-chats">
                      {chats.length === 0 ? (
                        <div className="sb-bot-card-empty">还没有对话</div>
                      ) : (
                        chats.map((chat) => {
                          const activeChat =
                            activeView.kind === 'bot' &&
                            activeView.botId === bot.id &&
                            (activeView.chatId ? activeView.chatId === chat.id : chat.id === defaultChatId);
                          const chatTitle = chat.kind === 'main' ? '主对话' : chat.title || '新对话';
                          return (
                            <button
                              key={chat.id}
                              type="button"
                              className={`sb-bot-chat-row${activeChat ? ' active' : ''}`}
                              title={`${chatTitle}（右键重命名、归档或删除）`}
                              onClick={() => onNavigate?.({ kind: 'bot', botId: bot.id, chatId: chat.id })}
                              onContextMenu={(e) => openBotChatMenu(e, bot, chat)}
                            >
                              {activeChat ? (
                                <IconChat className="ico sm sb-bot-chat-ico" />
                              ) : (
                                <span className="sb-bot-chat-dot" />
                              )}
                              <span className="sb-bot-chat-title">{chatTitle}</span>
                              <span className="sb-bot-chat-time">
                                {formatRelativeTime(chat.updatedAt || chat.createdAt, nowTick)}
                              </span>
                            </button>
                          );
                        })
                      )}
                      <div className="sb-bot-card-actions">
                        {onNewBotChat && (
                          <button type="button" onClick={() => void onNewBotChat(bot.id)}>
                            ＋ 新对话
                          </button>
                        )}
                        <button type="button" onClick={() => onNavigate?.({ kind: 'edit_bot', botId: bot.id })}>
                          编辑与授权
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}

          {botChats.length > 0 && (
            <div className="session-list">{botChats.map((chat) => renderChatRow(chat, false))}</div>
          )}

          {/* 群聊子分组（归位到 Bots 区内，可折叠） */}
          {(onNewGroup || groups.length > 0) && (
            <div className="sidebar-group-section">
              <div className="sb-subgroup-head">
                <button
                  type="button"
                  className="sb-subgroup-toggle"
                  onClick={() => setGroupsExpanded((v) => !v)}
                >
                  <span className={`sb-bot-chevron ${groupsExpanded ? 'expanded' : ''}`}>
                    <IconChevronRight className="ico sm" />
                  </span>
                  <span>群聊</span>
                  <span>({filteredGroups.length})</span>
                </button>
                {onNewGroup && (
                  <button type="button" className="section-icon-btn" onClick={onNewGroup} title="新建群聊">
                    <IconPlus />
                  </button>
                )}
              </div>
              {groupsExpanded && (
                filteredGroups.length === 0 ? (
                  <div className="sidebar-group-empty">
                    {q ? '没有匹配的群聊' : '还没有群聊'}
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
                              {group.running && <span className="status-dot running" />}
                              <span className="group-row-time">{rel}</span>
                            </span>
                            <span className="group-row-preview">
                              {group.latestPreview || '还没有消息'}
                            </span>
                            {proj && <span className="sb-proj-chip">{proj.name}</span>}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )
              )}
            </div>
          )}

          {onNewBot && (
            <button type="button" className="sb-inline-add" onClick={onNewBot}>
              <IconPlus />
              <span>新建 Bot</span>
            </button>
          )}
        </section>

        {/* 第 3 段：项目区 + 无项目临时会话 */}
        <section className="sb-section" aria-label="项目">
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
                const normProjPath = proj.path.replace(/\/+$/, '');
                const projWorkSessions = workSessions.filter((ws) => {
                  const wp = (ws.projectPath || '').replace(/\/+$/, '');
                  if (!wp || wp !== normProjPath) return false;
                  if (!q) return true;
                  return (ws.title || '').toLowerCase().includes(q) || (ws.botName || '').toLowerCase().includes(q);
                });
                const projWorkflowTasks = workflowTasks.filter((t) => {
                  const tp = (t.projectPath || '').replace(/\/+$/, '');
                  if (!tp || tp !== normProjPath) return false;
                  if (!q) return true;
                  return (t.title || '').toLowerCase().includes(q) || (t.text || '').toLowerCase().includes(q);
                });
                const projHasBots = projChats.some((c) => Boolean(c.botModelId));
                const collapsed = Boolean((q ? searchCollapsedProjects : collapsedProjects)[proj.id]);
                const setCollapsed = q ? setSearchCollapsedProjects : setCollapsedProjects;
                const isProjActive = activeView.kind === 'project' && activeView.projectId === proj.id;
                return (
                  <div key={proj.id} className="project-branch">
                    <div
                      className={`project-row ${isProjActive ? 'selected' : ''}`}
                      title={proj.path}
                      onContextMenu={(e) => openProjectMenu(e, proj)}
                    >
                      <button
                        type="button"
                        className="project-collapse-btn"
                        aria-label={collapsed ? '展开项目' : '折叠项目'}
                        title={collapsed ? '展开项目' : '折叠项目'}
                        onClick={() => setCollapsed((prev) => ({ ...prev, [proj.id]: !prev[proj.id] }))}
                      >
                        {collapsed ? <IconFolder className="ico" /> : <IconFolderOpen className="ico" />}
                      </button>
                      <button
                        type="button"
                        className="project-toggle"
                        title={proj.path}
                        onClick={() => onOpenProjectPage?.(proj.id)}
                      >
                        <span className="project-name">{proj.name}</span>
                      </button>
                      <button
                        type="button"
                        className="project-add-chat"
                        title={`在「${proj.name}」中新建会话`}
                        onClick={() => onNewChat(proj.id)}
                      >
                        <IconPlus className="ico sm" />
                      </button>
                    </div>
                    {!collapsed && (projWorkflowTasks.length > 0 || projChats.length > 0 || projWorkSessions.length > 0) && (
                      <div className={`project-children ${projHasBots ? 'has-bots' : ''}`}>
                        {projWorkflowTasks.map((wfTask, taskIdx) => {
                          const rounds = parseSidebarWorkflowRounds(wfTask);
                          const hasRounds = rounds.length > 0;
                          const expanded =
                            wfTask.id in wfTaskExpanded
                              ? wfTaskExpanded[wfTask.id]
                              : hasRounds && (taskIdx === 0 || wfTask.status === 'running' || wfTask.status === 'needs_you');
                          const rel = formatRelativeTime(wfTask.updatedAt || wfTask.createdAt, nowTick);
                          return (
                            <div key={wfTask.id} className="sb-wf-task-group">
                              <div className="sb-wf-task-row">
                                {hasRounds ? (
                                  <button
                                    type="button"
                                    className={`sb-wf-chevron ${expanded ? 'expanded' : ''}`}
                                    aria-label={expanded ? '收起步骤' : '展开步骤'}
                                    onClick={() =>
                                      setWfTaskExpanded((prev) => ({ ...prev, [wfTask.id]: !expanded }))
                                    }
                                  >
                                    <IconChevronRight className="ico xs" />
                                  </button>
                                ) : (
                                  <span className="sb-wf-chevron" aria-hidden="true" />
                                )}
                                <button
                                  type="button"
                                  className="sb-wf-task-main"
                                  title={wfTask.title || '工作流任务'}
                                  onClick={() => onSelectWorkflowTask?.(wfTask.id)}
                                >
                                  <span className={`sb-wf-status-ring ${wfTask.status}`} />
                                  <span className="sb-wf-task-title">{wfTask.title || '工作流任务'}</span>
                                  <span className="session-time">{rel}</span>
                                </button>
                              </div>
                              {hasRounds && expanded && (
                                <div className="sb-wf-rounds">
                                  {rounds.map((rd) => {
                                    const dotCls =
                                      rd.status === 'done'
                                        ? 'done'
                                        : rd.status === 'running'
                                          ? 'running'
                                          : rd.status === 'needs_you'
                                            ? 'needs_you'
                                            : rd.status === 'failed' || rd.status === 'cancelled'
                                              ? 'error'
                                              : '';
                                    return (
                                      <button
                                        key={rd.id}
                                        type="button"
                                        className="sb-wf-round-item"
                                        title={`${rd.stepCode} ${rd.stepName}${rd.note ? ` · ${rd.note}` : ''}`}
                                        onClick={() => onSelectWorkflowTask?.(wfTask.id)}
                                      >
                                        <span className={`sb-wf-round-dot ${dotCls}`} />
                                        <span className="sb-wf-step-pill">
                                          {rd.stepCode} {rd.stepName}
                                        </span>
                                        {rd.note && <span className="sb-wf-round-text">{rd.note}</span>}
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                        {projChats.map((c) => renderChatRow(c, false, projHasBots))}
                        {projWorkSessions.map((ws) => (
                          <button
                            key={ws.id}
                            type="button"
                            className="session-item sb-work-row"
                            onClick={() => onSelectWorkSession?.(ws)}
                            title={`${ws.title}${ws.botName ? ` · 由 ${ws.botName} 发起` : ''}`}
                          >
                            <div className="session-row-top">
                              <span className="session-title-wrap">
                                {ws.botAvatar ? (
                                  <BotAvatarBadge avatar={ws.botAvatar} name={ws.botName || 'Bot'} size={18} />
                                ) : null}
                                <span className="session-title">{ws.title || '工作会话'}</span>
                              </span>
                              <span className="session-meta">
                                {ws.botName && <span className="sb-bot-tag">{ws.botName}</span>}
                                <span className={`status-dot ${ws.workStatus === 'running' || ws.status === 'running' ? 'running' : ws.workStatus === 'done' ? 'done' : 'idle'}`} />
                              </span>
                            </div>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* 无项目：存放未绑定项目的临时会话（取代旧“最近聊天”平行列表） */}
          <div className="sidebar-section-head spaced">
            <span className="sidebar-section-label">无项目</span>
          </div>
          {recentChats.length === 0 ? (
            <div className="sidebar-empty">{q ? '没有匹配的临时会话' : '暂无未绑定项目的会话'}</div>
          ) : (
            <div className="session-list">{recentChats.map((chat) => renderChatRow(chat, false))}</div>
          )}
        </section>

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
          {menu.chat.botModelId && (
            <button
              type="button"
              onClick={() => {
                setAvatarTarget({ id: menu.chat.id, name: menu.chat.title || 'Bot' });
                setMenu(null);
              }}
            >
              <IconBot />
              <span>更换船员头像…</span>
            </button>
          )}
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
              onOpenProjectPage?.(menu.project.id);
              setMenu(null);
            }}
          >
            <IconSliders />
            <span>项目设置与概览</span>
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


      {/* Bot 卡片右键 / ⋯ 菜单 */}
      {menu?.kind === 'bot' && (
        <div
          ref={menuRef}
          className="context-menu"
          role="menu"
          aria-label={`Bot ${menu.bot.name} 操作`}
          style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
        >
          <button
            type="button"
            onClick={() => {
              onNavigate?.({ kind: 'bot', botId: menu.bot.id });
              setMenu(null);
            }}
          >
            <IconBot />
            <span>打开工作台</span>
          </button>
          {onNewBotChat && (
            <button
              type="button"
              onClick={() => {
                const id = menu.bot.id;
                setMenu(null);
                void onNewBotChat(id);
              }}
            >
              <IconPlus />
              <span>新建对话</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              onNavigate?.({ kind: 'edit_bot', botId: menu.bot.id });
              setMenu(null);
            }}
          >
            <IconEdit />
            <span>编辑与授权</span>
          </button>
          {onUpdateBot && (
            <button
              type="button"
              onClick={() => {
                const target = menu.bot;
                setMenu(null);
                void onUpdateBot({ id: target.id, paused: !target.paused });
              }}
            >
              <IconStop />
              <span>{menu.bot.paused ? '恢复运行' : '暂停 Bot'}</span>
            </button>
          )}
          <div className="context-menu-sep" />
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(`@${menu.bot.handle}`).catch(() => {});
              setMenu(null);
            }}
          >
            <IconCopy />
            <span>复制 @handle</span>
          </button>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(menu.bot.id).catch(() => {});
              setMenu(null);
            }}
          >
            <IconCopy />
            <span>复制 Bot ID</span>
          </button>
        </div>
      )}

      {/* Bot 对话行右键菜单 */}
      {menu?.kind === 'botchat' && (
        <div
          ref={menuRef}
          className="context-menu"
          role="menu"
          aria-label={`对话 ${menu.chat.title || ''} 操作`}
          style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
        >
          {onRenameBotChat && (
            <button
              type="button"
              onClick={() => {
                setRenameTarget({
                  kind: 'botchat',
                  botId: menu.bot.id,
                  id: menu.chat.id,
                  value: menu.chat.kind === 'main' ? menu.chat.title || '主对话' : menu.chat.title || '新对话',
                });
                setMenu(null);
              }}
            >
              <IconEdit />
              <span>重命名…</span>
            </button>
          )}
          {onArchiveBotChat && menu.chat.kind !== 'main' && (
            <button
              type="button"
              onClick={() => {
                void onArchiveBotChat(menu.bot.id, menu.chat.id, !menu.chat.archived);
                setMenu(null);
              }}
            >
              <IconArchive />
              <span>{menu.chat.archived ? '恢复对话' : '归档对话'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(menu.chat.id).catch(() => {});
              setMenu(null);
            }}
          >
            <IconCopy />
            <span>复制对话 ID</span>
          </button>
          {onDeleteBotChat && menu.chat.kind !== 'main' && (
            <>
              <div className="context-menu-sep" />
              <button
                type="button"
                className="danger"
                onClick={() => {
                  setBotChatDeleteError('');
                  setBotChatDeleteTarget({ bot: menu.bot, chat: menu.chat });
                  setMenu(null);
                }}
              >
                <IconTrash />
                <span>删除对话</span>
              </button>
            </>
          )}
        </div>
      )}

      {/* 轻量重命名弹窗 */}
      {renameTarget && (
        <div className="modal-backdrop" onMouseDown={() => setRenameTarget(null)}>
          <form
            className="mini-dialog"
            onMouseDown={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              const next = renameTarget.value.trim();
              if (!next) {
                setRenameError('名称不能为空。');
                return;
              }
              setRenameError('');
              try {
                if (renameTarget.kind === 'chat') await Promise.resolve(onRenameChat(renameTarget.id, next) as unknown);
                else if (renameTarget.kind === 'project') await Promise.resolve(onRenameProject(renameTarget.id, next) as unknown);
                else if (renameTarget.kind === 'botchat') await onRenameBotChat?.(renameTarget.botId, renameTarget.id, next);
                else await onRenameGroup?.(renameTarget.id, next);
                setRenameTarget(null);
              } catch (err) {
                setRenameError(err instanceof Error ? err.message : '重命名失败');
              }
            }}
          >
            <h3>
              {renameTarget.kind === 'chat'
                ? '重命名聊天'
                : renameTarget.kind === 'project'
                  ? '重命名项目'
                  : renameTarget.kind === 'botchat'
                    ? '重命名对话'
                    : '重命名群聊'}
            </h3>
            <input
              type="text"
              autoFocus
              maxLength={120}
              value={renameTarget.value}
              onChange={(e) => setRenameTarget({ ...renameTarget, value: e.target.value })}
            />
            {renameError && <p className="wb-error" role="alert">{renameError}</p>}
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

      {/* 删除 Bot 对话确认弹窗 */}
      {botChatDeleteTarget && (
        <div
          className="modal-backdrop"
          onMouseDown={() => {
            if (!botChatDeleteBusy) setBotChatDeleteTarget(null);
          }}
        >
          <form
            className="mini-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="删除对话"
            onMouseDown={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              if (!onDeleteBotChat || botChatDeleteBusy) return;
              setBotChatDeleteBusy(true);
              setBotChatDeleteError('');
              try {
                await onDeleteBotChat(botChatDeleteTarget.bot.id, botChatDeleteTarget.chat.id);
                setBotChatDeleteTarget(null);
              } catch (err) {
                setBotChatDeleteError(err instanceof Error ? err.message : String(err));
              } finally {
                setBotChatDeleteBusy(false);
              }
            }}
          >
            <h3>删除对话</h3>
            <p className="mini-dialog-desc">
              确定删除「{botChatDeleteTarget.chat.title || '新对话'}」吗？对话中的全部消息与图片会被永久删除，正在运行的任务会被取消。
            </p>
            {botChatDeleteError && <p className="bot-error" role="alert">{botChatDeleteError}</p>}
            <div className="mini-dialog-actions">
              <button
                type="button"
                className="btn-outline"
                disabled={botChatDeleteBusy}
                onClick={() => setBotChatDeleteTarget(null)}
              >
                取消
              </button>
              <button type="submit" className="btn-danger" disabled={botChatDeleteBusy}>
                {botChatDeleteBusy ? '删除中…' : '删除对话'}
              </button>
            </div>
          </form>
        </div>
      )}

      {avatarTarget && (
        <CrewAvatarModal
          botId={avatarTarget.id}
          botName={avatarTarget.name}
          onClose={() => setAvatarTarget(null)}
        />
      )}
    </aside>
  );
}

/** 带记忆化优化的左侧导航与会话管理栏组件。 */
export const Sidebar = memo(SidebarView);
