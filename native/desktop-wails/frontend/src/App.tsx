/** 行舟主应用壳：装配三栏原生 macOS 布局（可拖拽调宽侧栏 / 主对话 / 右侧代码审查或侧边提问抽屉）、快捷键与通知条。 */

import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { useShellActions } from "./hooks/useShellActions";
import { MessageContext } from './components/ContextUsagePopover';
import { DesktopActions } from './components/DesktopActions';
import { Composer } from './components/Composer';
import { Header } from './components/Header';
import { IconClose, IconRefresh, IconSidebar } from './components/Icons';
import { MessageList } from './components/MessageList';
import { NewChatHome } from './components/NewChatHome';
import { ReviewDrawer } from './components/ReviewDrawer';
import { SideAskDrawer } from './components/SideAskDrawer';
import { Sidebar } from './components/Sidebar';
import { handleTitlebarDoubleClick, setDockBadge, openProjectFile } from './bridge';
import { useEngine } from './hooks/useEngine';
import { ProjectBotsDialog } from './features/project-bots/ProjectBotsDialog';
import { TeamLiveBar } from './features/project-bots/TeamLiveBar';
import { hasWaitingStep, isActiveTeam, useProjectTeams } from './features/project-bots/useProjectTeams';
import { ComputerPip } from './features/computer-use/ComputerPip';
import { GroupChatView } from './features/group-chat/GroupChatView';
import { GroupDialog } from './features/group-chat/GroupDialog';
import { useGroups } from './features/group-chat/useGroups';
import type { GroupInfo } from './features/group-chat/types';
import { useBots } from './features/bots/useBots';
import { NewBotPage, EditBotPage } from './features/bots/NewBotPage';
import { BotWorkspaceView } from './features/bots/BotWorkspaceView';
import { OverviewPage } from './features/bots/OverviewPage';
import { WorkflowsPage } from './features/bots/WorkflowsPage';
import { planWorkflow, startWorkflowTaskWithConfig } from './features/workflows/api';
import { RoutinesPage } from './features/bots/RoutinesPage';
import { ProjectPage } from './features/bots/ProjectPage';
import { BotAvatarBadge } from './features/bots/BotAvatarBadge';
import { MarkdownView } from './components/MarkdownView';
import type { ActiveView, SessionDetail, SessionRecord } from './features/bots/types';
import { Workbench } from './features/workbench/Workbench';
import type { WorkbenchTab } from './features/workbench/Workbench';
import type { EditorTarget } from './types';
import './styles/file-review.css';

// 按需加载体积较大的抽屉、编辑器与设置面板，降低首屏包体积。
const ContextInsightsDrawer = lazy(() =>
  import('./features/context-insights/ContextInsightsDrawer').then((m) => ({ default: m.ContextInsightsDrawer })),
);
const FileEditor = lazy(() => import('./components/FileEditor').then((m) => ({ default: m.FileEditor })));
const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);
const FileTreePanel = lazy(() =>
  import('./features/workbench/FileTreePanel').then((m) => ({ default: m.FileTreePanel })),
);
const ArtifactsPanel = lazy(() =>
  import('./features/workbench/ArtifactsPanel').then((m) => ({ default: m.ArtifactsPanel })),
);
const GitWorkspace = lazy(() =>
  import('./features/workbench/GitWorkspace').then((m) => ({ default: m.GitWorkspace })),
);
const ComputerPreviewPanel = lazy(() =>
  import('./features/workbench/ComputerPreviewPanel').then((m) => ({ default: m.ComputerPreviewPanel })),
);
const TerminalDock = lazy(() =>
  import('./features/terminal/TerminalDock').then((m) => ({ default: m.TerminalDock })),
);

const SIDEBAR_WIDTH_KEY = 'xingzhou.ui.sidebarWidth';
const WORKBENCH_WIDTH_KEY = 'xingzhou.ui.workbenchWidth';
const WORKBENCH_TAB_KEY = 'xingzhou.ui.workbenchTab';
const DEFAULT_SIDEBAR_WIDTH = 228;
const DEFAULT_WORKBENCH_WIDTH = 580;
const VALID_WORKBENCH_TABS: WorkbenchTab[] = ['changes', 'files', 'artifacts', 'git', 'terminal', 'ask', 'insights', 'preview'];

/** 读取上次选中的工作台标签，非法值回退为「改动」。 */
function readStoredWorkbenchTab(): WorkbenchTab {
  try {
    const raw = window.localStorage.getItem(WORKBENCH_TAB_KEY);
    return VALID_WORKBENCH_TABS.includes(raw as WorkbenchTab) ? (raw as WorkbenchTab) : 'changes';
  } catch {
    return 'changes';
  }
}
const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 360;
const MIN_RIGHT_WIDTH = 300;
const MIN_CENTER_WIDTH = 360;
const COMPUTER_TOOL_RE = /^(desktop_(inspect|screenshot|action)|browser_control|computer_use)$/;

/** 从 localStorage 读取上次保存的面板宽度，异常或无效时返回默认值。 */
function readStoredWidth(key: string, fallback: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  } catch {
    return fallback;
  }
}

/** 将面板宽度取整持久化到 localStorage。 */
function writeStoredWidth(key: string, value: number) {
  try {
    window.localStorage.setItem(key, String(Math.round(value)));
  } catch {
    // 忽略受限存储错误
  }
}

/** 将数值限制在 [min, max] 区间内。 */
function clamp(val: number, min: number, max: number): number {
  return Math.min(Math.max(val, min), Math.max(min, max));
}

/** 行舟桌面端根组件，协调侧边栏、主对话区、右侧抽屉与各类弹窗。 */
export function App() {
  const engine = useEngine();
  const botStore = useBots(engine.connected, engine.uiPrefs.notifications !== false);
  const [activeView, setActiveView] = useState<ActiveView>({ kind: 'chat' });
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab>(readStoredWorkbenchTab);
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [sideFocusSeq, setSideFocusSeq] = useState(0);
  const [reviewSelection, setReviewSelection] = useState<{ chatId: string | null; taskId: string; path: string } | null>(null);
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [botsProjectId, setBotsProjectId] = useState<string | null>(null);
  const [groupDialog, setGroupDialog] = useState<{ mode: 'create' } | { mode: 'edit'; group: GroupInfo } | null>(null);
  const [workSessionModal, setWorkSessionModal] = useState<{ loading: boolean; detail: SessionDetail | null; error: string } | null>(null);
  const [workflowDraft, setWorkflowDraft] = useState<{ name: string; yaml: string; nonce: number } | null>(null);
  const [blueprintWorkflowId, setBlueprintWorkflowId] = useState<string | null>(null);
  const [editingWorkflowId, setEditingWorkflowId] = useState<string | null>(null);
  const [workflowTaskId, setWorkflowTaskId] = useState<string | null>(null);
  const botsProject = engine.projects.find((project) => project.id === botsProjectId);
  const botsEnabled = Boolean(engine.connected && engine.hello?.capabilities.projectBots);
  const groups = useGroups(botsEnabled);
  const activeGroup = groups.activeGroupId
    ? groups.detail?.group.id === groups.activeGroupId
      ? groups.detail.group
      : groups.groups.find((group) => group.id === groups.activeGroupId) || null
    : null;
  const groupActive = Boolean(botsEnabled && groups.activeGroupId && activeGroup);
  const chatViewActive = activeView.kind === 'chat' && !groupActive;
  const activeProjectId = engine.activeProject?.id || engine.activeChat?.projectId || null;
  const observedProjectId = botsEnabled ? botsProjectId || activeProjectId : null;
  const teamHistory = useProjectTeams(observedProjectId, engine.watchBotTask);
  const activeProjectBotsCount = activeProjectId
    ? engine.chats.filter((chat) => chat.projectId === activeProjectId && chat.botModelId && !chat.archived).length
    : 0;
  const activeProjectTeams = activeProjectId && observedProjectId === activeProjectId ? teamHistory.teams : [];
  const activeTeamRunning = activeProjectTeams.some(isActiveTeam);
  const activeTeamWaiting = activeProjectTeams.some(hasWaitingStep);
  const closeBots = useCallback(() => setBotsProjectId(null), []);
  const openWorkflowDraft = useCallback((draft: { name: string; yaml: string }) => {
    setWorkflowDraft({ ...draft, nonce: Date.now() });
    setActiveView({ kind: 'workflows' });
  }, []);
  const clearWorkflowDraft = useCallback(() => setWorkflowDraft(null), []);
  const handlePlanWorkflow = useCallback(
    async (
      description: string,
      opts: { allowParallel: boolean; humanDecision: boolean; modelId?: string },
    ) => {
      const result = await planWorkflow({
        description,
        modelId: opts.modelId || engine.activeModelId || undefined,
        allowParallel: opts.allowParallel,
        humanDecision: opts.humanDecision,
      });
      if (result.decision === 'reuse' && result.matchedWorkflowId) {
        setBlueprintWorkflowId(result.matchedWorkflowId);
        setActiveView({ kind: 'workflows' });
        return result;
      }
      openWorkflowDraft({ name: result.name, yaml: result.yaml });
      return result;
    },
    [engine.activeModelId, openWorkflowDraft],
  );
  const clearBlueprintId = useCallback(() => setBlueprintWorkflowId(null), []);
  const clearEditId = useCallback(() => setEditingWorkflowId(null), []);
  const clearIncomingTask = useCallback(() => setWorkflowTaskId(null), []);
  const handleOpenWorkflowBlueprint = useCallback((workflowId: string) => {
    setBlueprintWorkflowId(workflowId);
    setActiveView({ kind: 'workflows' });
  }, []);
  const handleEditWorkflow = useCallback((workflowId: string) => {
    setEditingWorkflowId(workflowId);
    setActiveView({ kind: 'workflows' });
  }, []);
  const handleStartWorkflow = useCallback(
    async (
      workflowId: string,
      description: string,
      opts: {
        modelId?: string;
        permission: string;
        pinsJson?: string;
        autoModel?: boolean;
        maxRounds?: number;
        maxDurationMinutes?: number;
      },
    ) => {
      const task = await startWorkflowTaskWithConfig({
        workflowId,
        projectPath: engine.activeProject?.path || '',
        title: (description || '工作流任务').slice(0, 40),
        text: description,
        pinsJson: opts.pinsJson,
        permissionJson: JSON.stringify({
          mode: opts.permission,
          sessionModel: opts.modelId || engine.activeModelId || undefined,
          auto: Boolean(opts.autoModel),
          maxRounds: opts.maxRounds || undefined,
          maxDurationMinutes: opts.maxDurationMinutes || undefined,
        }),
      });
      void botStore.reload();
      setWorkflowTaskId(task.id);
      setActiveView({ kind: 'workflows' });
      return task;
    },
    [botStore.reload, engine.activeModelId, engine.activeProject?.path],
  );
  const openActiveProjectBots = useCallback(() => {
    if (activeProjectId) setBotsProjectId(activeProjectId);
  }, [activeProjectId]);

  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [sidebarWidth, setSidebarWidth] = useState(() => readStoredWidth(SIDEBAR_WIDTH_KEY, DEFAULT_SIDEBAR_WIDTH));
  const [workbenchWidth, setWorkbenchWidth] = useState(() => readStoredWidth(WORKBENCH_WIDTH_KEY, DEFAULT_WORKBENCH_WIDTH));
  const [resizingSide, setResizingSide] = useState<'left' | 'right' | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const startNewChatRef = useRef<(projectId?: string | null) => void>(() => {});

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  /** 切换工作台标签；再次点击当前已打开的标签会收起工作台。 */
  const toggleWorkbenchTab = useCallback(
    (tab: WorkbenchTab) => {
      if (workbenchOpen && workbenchTab === tab) {
        setWorkbenchOpen(false);
        return;
      }
      setWorkbenchTab(tab);
      setWorkbenchOpen(true);
    },
    [workbenchOpen, workbenchTab],
  );

  /** 打开指定工作台标签（不因重复点击收起），用于划词提问/查看文件等明确动作。 */
  const openWorkbenchTab = useCallback((tab: WorkbenchTab) => {
    setWorkbenchTab(tab);
    setWorkbenchOpen(true);
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(WORKBENCH_TAB_KEY, workbenchTab);
    } catch {
      // 忽略受限存储错误
    }
    if (workbenchTab === 'terminal') setTerminalMounted(true);
  }, [workbenchTab]);

  // 与顶栏终端按钮/快捷键联动：⌘J 或自定义事件切换工作台终端标签。
  useEffect(() => {
    const toggleTerminal = () => {
      // 右侧工作台只服务于主聊天视图；在 Bot/工作流等页面按 ⌘J 不打开，避免挤占画面。
      if (!chatViewActive) return;
      setWorkbenchOpen((open) => {
        if (open && workbenchTab === 'terminal') return false;
        setWorkbenchTab('terminal');
        return true;
      });
      setTerminalMounted(true);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() === 'j') {
        e.preventDefault();
        toggleTerminal();
      }
    };
    const onQuery = () => {
      window.dispatchEvent(
        new CustomEvent('xz:terminal-state', {
          detail: { open: chatViewActive && workbenchOpen && workbenchTab === 'terminal' },
        }),
      );
    };
    const onState = () => {
      window.dispatchEvent(
        new CustomEvent('xz:terminal-state', {
          detail: { open: chatViewActive && workbenchOpen && workbenchTab === 'terminal' },
        }),
      );
    };
    window.addEventListener('xz:toggle-terminal', toggleTerminal);
    window.addEventListener('xz:terminal-query', onQuery);
    window.addEventListener('keydown', onKeyDown);
    window.dispatchEvent(
      new CustomEvent('xz:terminal-state', {
        detail: { open: chatViewActive && workbenchOpen && workbenchTab === 'terminal' },
      }),
    );
    window.addEventListener('focus', onState);
    return () => {
      window.removeEventListener('xz:toggle-terminal', toggleTerminal);
      window.removeEventListener('xz:terminal-query', onQuery);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('focus', onState);
    };
  }, [workbenchOpen, workbenchTab, chatViewActive]);

  // 全局 macOS 快捷键：⌘N 新聊天、⌘F 搜索、⌘, 设置、⌘J 终端
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (editor || !(e.metaKey || e.ctrlKey)) return;
      // 仅响应不带 Shift/Alt 的 ⌘ 快捷键，避免 ⌘⇧N、⌘⇧F 被误判为新建聊天或搜索。
      if (e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() === 'n') {
        e.preventDefault();
        startNewChatRef.current(null);
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (e.key === ',') {
        e.preventDefault();
        setSettingsOpen(true);
      } else if (e.key === '\\') {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editor, engine]);

  // 未读会话、主聊天待审批与 Bot 待审批共同驱动 Dock 角标数字。
  const unreadCount = engine.chats.filter((chat) => chat.unread).length;
  const botApprovalCount = Object.values(botStore.approvalChats).reduce((sum, ids) => sum + ids.length, 0);
  const badgeCount = unreadCount + (engine.pendingApproval ? 1 : 0) + botApprovalCount;
  useEffect(() => {
    void setDockBadge(badgeCount);
  }, [badgeCount]);

  const actions = useShellActions(
    engine,
    () => setSettingsOpen(true),
    () => openWorkbenchTab('insights'),
    () => toggleWorkbenchTab('changes'),
    () => setSidebarCollapsed(true),
    () => setReviewSelection(null),
  );
  const clearActiveGroup = groups.clearActiveGroup;
  const selectGroup = groups.selectGroup;
  const openNewBot = useCallback(() => {
    clearActiveGroup();
    setActiveView({ kind: 'new_bot' });
  }, [clearActiveGroup]);
  const handleNavigate = useCallback((view: ActiveView) => {
    if (view.kind !== 'group') clearActiveGroup();
    setActiveView(view);
  }, [clearActiveGroup]);
  const handleOpenProjectPage = useCallback((projectId: string) => {
    clearActiveGroup();
    setActiveView({ kind: 'project', projectId });
  }, [clearActiveGroup]);
  const handleSelectWorkflowTask = useCallback((taskId: string) => {
    clearActiveGroup();
    setWorkflowTaskId(taskId);
    setActiveView({ kind: 'workflows' });
  }, [clearActiveGroup]);
  const handleSelectWorkSession = useCallback((sess: SessionRecord) => {
    setWorkSessionModal({ loading: true, detail: null, error: '' });
    void botStore.getSessionDetail(sess.id)
      .then((detail) => setWorkSessionModal({ loading: false, detail, error: '' }))
      .catch((err) => setWorkSessionModal({ loading: false, detail: null, error: err instanceof Error ? err.message : '加载会话失败' }));
  }, [botStore.getSessionDetail]);
  // 侧栏 Bot 卡片里新建对话：创建后直接切到该对话。
  const handleNewBotChat = useCallback(async (botId: string) => {
    clearActiveGroup();
    try {
      const created = await botStore.createBotChat(botId, '新对话');
      setActiveView({ kind: 'bot', botId, chatId: created.id });
    } catch {
      setActiveView({ kind: 'bot', botId });
    }
  }, [clearActiveGroup, botStore.createBotChat]);
  const selectChatFromSidebar = useCallback((chatId: string) => {
    clearActiveGroup();
    setActiveView({ kind: 'chat' });
    actions.selectChat(chatId);
  }, [clearActiveGroup, actions]);
  const handleSelectGroup = useCallback((groupId: string) => {
    setGroupDialog(null);
    setActiveView({ kind: 'group' });
    selectGroup(groupId);
  }, [selectGroup]);
  const openNewGroup = useCallback(() => setGroupDialog({ mode: 'create' }), []);
  const renameGroupFromSidebar = useCallback(async (groupId: string, name: string) => {
    await groups.updateGroup(groupId, { name });
  }, [groups.updateGroup]);
  const manageGroupFromSidebar = useCallback((group: GroupInfo) => setGroupDialog({ mode: 'edit', group }), []);
  const deleteGroupFromSidebar = useCallback((group: GroupInfo) => groups.deleteGroup(group.id), [groups.deleteGroup]);
  const engineRef = useRef(engine);
  engineRef.current = engine;
  const startNewChat = useCallback((projectId?: string | null) => {
    clearActiveGroup();
    setActiveView({ kind: 'chat' });
    void engineRef.current.createNewChat(projectId);
  }, [clearActiveGroup]);
  startNewChatRef.current = startNewChat;
  useEffect(() => {
    if (botStore.error) engineRef.current.raiseNotice('error', botStore.error);
  }, [botStore.error]); // eslint-disable-line react-hooks/exhaustive-deps
  const reviewFocus = reviewSelection?.chatId === engine.activeChatId ? reviewSelection : null;
  const activeReviewTaskId = reviewFocus?.taskId || engine.activeTask?.id || engine.latestResult?.taskId || null;
  const activeReviewResult =
    (activeReviewTaskId ? engine.resultsByTask[activeReviewTaskId] : null) || engine.latestResult || null;

  // 右侧工作台仅跟随主聊天视图，切换 Bot / 工作流 / 群聊等页面时自动收起，避免四栏挤压。
  const reviewOpen = chatViewActive && workbenchOpen && workbenchTab === 'changes';
  const sideAskOpen = chatViewActive && workbenchOpen && workbenchTab === 'ask';
  const insightsOpen = chatViewActive && workbenchOpen && workbenchTab === 'insights';
  const hasRightDrawer = chatViewActive && workbenchOpen;
  const editableChatId = engine.hello?.capabilities.fileEditor ? engine.activeChatId : null;

  const activeRightRaw = workbenchWidth;
  const maxSidebarAllowed = Math.min(
    MAX_SIDEBAR_WIDTH,
    viewportWidth - MIN_CENTER_WIDTH - (hasRightDrawer ? MIN_RIGHT_WIDTH : 0),
  );
  const effectiveSidebarW = sidebarCollapsed ? 0 : clamp(sidebarWidth, MIN_SIDEBAR_WIDTH, maxSidebarAllowed);
  const maxRightAllowed = Math.max(MIN_RIGHT_WIDTH, viewportWidth - effectiveSidebarW - MIN_CENTER_WIDTH);
  const effectiveRightW = hasRightDrawer ? clamp(activeRightRaw, MIN_RIGHT_WIDTH, maxRightAllowed) : 0;

  /** 启动左/右侧分割线指针拖拽，实时调整面板宽度并在松手时持久化。 */
  const startResize = useCallback(
    (side: 'left' | 'right', e: ReactPointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = side === 'left' ? effectiveSidebarW : effectiveRightW;
      setResizingSide(side);

      let latestW = startW;
      const onMove = (ev: PointerEvent) => {
        const vw = window.innerWidth;
        if (side === 'left') {
          const maxS = Math.min(MAX_SIDEBAR_WIDTH, vw - MIN_CENTER_WIDTH - (workbenchOpen ? MIN_RIGHT_WIDTH : 0));
          latestW = clamp(startW + (ev.clientX - startX), MIN_SIDEBAR_WIDTH, maxS);
          setSidebarWidth(latestW);
        } else {
          const sbW = sidebarCollapsed ? 0 : effectiveSidebarW;
          const maxR = Math.max(MIN_RIGHT_WIDTH, vw - sbW - MIN_CENTER_WIDTH);
          latestW = clamp(startW - (ev.clientX - startX), MIN_RIGHT_WIDTH, maxR);
          setWorkbenchWidth(latestW);
        }
      };

      const onUp = () => {
        setResizingSide(null);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (side === 'left') {
          writeStoredWidth(SIDEBAR_WIDTH_KEY, latestW);
        } else {
          writeStoredWidth(WORKBENCH_WIDTH_KEY, latestW);
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [effectiveRightW, effectiveSidebarW, workbenchOpen, sidebarCollapsed],
  );

  /** 双击分割线时将对应侧栏或抽屉宽度恢复为默认值。 */
  const resetPaneWidth = useCallback(
    (side: 'left' | 'right') => {
      if (side === 'left') {
        setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
        writeStoredWidth(SIDEBAR_WIDTH_KEY, DEFAULT_SIDEBAR_WIDTH);
      } else {
        setWorkbenchWidth(DEFAULT_WORKBENCH_WIDTH);
        writeStoredWidth(WORKBENCH_WIDTH_KEY, DEFAULT_WORKBENCH_WIDTH);
      }
    },
    [],
  );

  const shellStyle = {
    '--sidebar-w': `${effectiveSidebarW}px`,
    '--right-w': `${effectiveRightW}px`,
  } as CSSProperties;
  const activeTaskId = engine.activeChat?.activeTaskId || null;
  const activeTaskSteps = activeTaskId ? engine.toolStepsByTask[activeTaskId] : undefined;
  const computerActive = Boolean(
    engine.isRunning &&
      ((engine.pendingApproval &&
        COMPUTER_TOOL_RE.test(engine.pendingApproval.tool)) ||
        (engine.toolStatus?.name && COMPUTER_TOOL_RE.test(engine.toolStatus.name)) ||
        (engine.activeActivity?.tool && COMPUTER_TOOL_RE.test(engine.activeActivity.tool)) ||
        (activeTaskSteps && activeTaskSteps.some((step) => COMPUTER_TOOL_RE.test(step.name)))),
  );
  const computerStatus =
    engine.pendingApproval && COMPUTER_TOOL_RE.test(engine.pendingApproval.tool)
      ? `等待确认：${engine.pendingApproval.action}`
      : engine.activeActivity?.label
        ? `${engine.activeActivity.label}${engine.activeActivity.detail ? ` · ${engine.activeActivity.detail}` : ''}`
        : '正在操作电脑';

  return (
    <div
      className={`app-shell ${sidebarCollapsed ? 'sidebar-collapsed' : ''} ${hasRightDrawer ? 'with-review' : ''} ${resizingSide ? 'is-resizing' : ''}`}
      style={shellStyle}
    >
      <div
        className="window-titlebar wails-drag"
        aria-hidden="true"
        onDoubleClick={handleTitlebarDoubleClick}
      />
      <DesktopActions startFresh={engine.startFresh} raiseNotice={engine.raiseNotice} />
      {!sidebarCollapsed && (
        <>
          <Sidebar
            mode={engine.hello?.mode || 'core'}
            connected={engine.connected}
            version={engine.hello?.engineVersion}
            chats={engine.chats}
            projects={engine.projects}
            activeChatId={engine.activeChatId}
            onChangeChatProject={engine.setChatProject}
            onPickProjectForChat={engine.pickAndAddProjectForChat}
            searchInputRef={searchInputRef}
            onNewChat={startNewChat}
            onNewBot={openNewBot}
            onSelectChat={selectChatFromSidebar}
            groups={groups.groups}
            activeGroupId={groups.activeGroupId}
            onSelectGroup={handleSelectGroup}
            onNewGroup={botsEnabled ? openNewGroup : undefined}
            onRenameGroup={renameGroupFromSidebar}
            onManageGroup={manageGroupFromSidebar}
            onDeleteGroup={deleteGroupFromSidebar}
            onPickAddProject={actions.addProject}
            onRenameProject={engine.renameProject}
            onRemoveProject={engine.removeProject}
            onRevealProject={engine.revealProject}
            onArchiveProjectChats={engine.archiveProjectChats}
            onRenameChat={engine.renameChat}
            onTogglePin={engine.togglePinChat}
            onToggleUnread={engine.toggleUnreadChat}
            onToggleArchive={engine.toggleArchiveChat}
            onForkChat={engine.forkChat}
            onCopyChatPart={actions.copy}
            onExportChat={actions.exportChat}
            onDeleteChat={engine.deleteChat}
            onToggleCollapse={actions.collapse}
            onOpenSettings={actions.openSettings}
            activeView={activeView}
            bots={botStore.bots}
            botConversations={botStore.botChats}
            approvalChats={botStore.approvalChats}
            workSessions={botStore.workSessions}
            workflowTasks={botStore.workflowTasks}
            onNavigate={handleNavigate}
            onNewBotChat={handleNewBotChat}
            onOpenProjectPage={handleOpenProjectPage}
            onSelectWorkSession={handleSelectWorkSession}
            onSelectWorkflowTask={handleSelectWorkflowTask}
            onRenameBotChat={botStore.renameBotChat}
            onArchiveBotChat={botStore.setBotChatArchived}
            onDeleteBotChat={botStore.deleteBotChat}
            onUpdateBot={botStore.updateBot}
          />
          <div
            className={`pane-resizer ${resizingSide === 'left' ? 'active' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整左侧栏宽度"
            title="拖动调整左侧栏宽度（双击重置）"
            onPointerDown={(e) => startResize('left', e)}
            onDoubleClick={() => resetPaneWidth('left')}
          />
        </>
      )}

      <main
        className={`center-pane${
          activeView.kind === 'bot' && botStore.bots.some((b) => b.id === activeView.botId) ? ' bot-ws-host' : ''
        }`}
      >
        {sidebarCollapsed && activeView.kind !== 'chat' && !groupActive && (
          <button
            type="button"
            className="sb-expand-floating"
            onClick={() => setSidebarCollapsed(false)}
            title="展开侧栏（⌘\）"
            aria-label="展开侧栏"
          >
            <IconSidebar className="ico sm" />
          </button>
        )}
        {activeView.kind === 'new_bot' ? (
          <NewBotPage
            existingBots={botStore.bots}
            models={engine.models}
            agents={botStore.agents}
            projects={engine.projects}
            sshServers={botStore.sshServers}
            defaultModelId={engine.activeModelId}
            onCreate={botStore.createBot}
            onRetryAvatar={botStore.setBotAvatar}
            onCreated={(created) => setActiveView({ kind: 'bot', botId: created.id })}
            onCancel={() => setActiveView({ kind: 'overview' })}
            onOpenSettings={actions.openSettings}
          />
        ) : activeView.kind === 'edit_bot' && botStore.bots.find((b) => b.id === activeView.botId) ? (
          <EditBotPage
            key={activeView.botId}
            bot={botStore.bots.find((b) => b.id === activeView.botId)!}
            existingBots={botStore.bots}
            models={engine.models}
            agents={botStore.agents}
            projects={engine.projects}
            sshServers={botStore.sshServers}
            defaultModelId={engine.activeModelId}
            onUpdate={botStore.updateBot}
            onSaved={(saved) => setActiveView({ kind: 'bot', botId: saved.id, tab: 'settings' })}
            onCancel={() => setActiveView({ kind: 'bot', botId: activeView.botId, tab: 'settings' })}
            onOpenSettings={actions.openSettings}
          />
        ) : activeView.kind === 'bot' && botStore.bots.find((b) => b.id === activeView.botId) ? (
          <BotWorkspaceView
            bot={botStore.bots.find((b) => b.id === activeView.botId)!}
            initialTab={activeView.tab}
            initialChatId={activeView.chatId}
            pendingApprovalChat={botStore.approvalChats[activeView.botId]?.[0]}
            pendingApprovalChatIds={botStore.approvalChats[activeView.botId] || []}
            listChats={botStore.listBotChats}
            createChat={botStore.createBotChat}
            setChatModel={botStore.setBotChatModel}
            models={engine.models}
            renameChat={botStore.renameBotChat}
            setChatArchived={botStore.setBotChatArchived}
            deleteChat={botStore.deleteBotChat}
            onActiveChatChange={(chatId) => {
              setActiveView((prev) => (prev.kind === 'bot' ? { ...prev, chatId } : prev));
            }}
            listFiles={botStore.listBotFiles}
            readFile={botStore.readBotFile}
            listWork={botStore.listBotWork}
            getChatHistory={botStore.getBotChatHistory}
            sendChat={botStore.sendBotChat}
            loadImage={botStore.loadBotImage}
            cancelChat={botStore.cancelBotChat}
            resolveApproval={botStore.resolveBotApproval}
            subscribeBotEvents={botStore.subscribeBotEvents}
            listMemory={botStore.listBotMemory}
            addMemory={botStore.addBotMemory}
            deleteMemory={botStore.deleteBotMemory}
            routines={botStore.routines}
            onRunRoutine={botStore.runRoutine}
            onToggleRoutine={async (routine) => botStore.upsertRoutine(routine)}
            onOpenRoutinesPage={() => setActiveView({ kind: 'routines' })}
            groups={groups.groups}
            onOpenGroup={handleSelectGroup}
            onOpenWorkSession={(sessionId) => {
              const sess = botStore.workSessions.find((s) => s.id === sessionId);
              if (sess) handleSelectWorkSession(sess);
            }}
            onUpdateBot={botStore.updateBot}
            onDeleteBot={botStore.deleteBot}
            onEditBot={(botId) => setActiveView({ kind: 'edit_bot', botId })}
            onDeleted={() => setActiveView({ kind: 'overview' })}
          />
        ) : activeView.kind === 'overview' ? (
          <OverviewPage
            bots={botStore.bots}
            projects={engine.projects}
            groups={groups.groups}
            workflows={botStore.workflows}
            routines={botStore.routines}
            botConversations={botStore.botChats}
            onNewBot={openNewBot}
            onNewGroup={botsEnabled ? openNewGroup : undefined}
            onOpenBot={(botId) => setActiveView({ kind: 'bot', botId })}
            onOpenProject={handleOpenProjectPage}
            onOpenWorkflows={() => setActiveView({ kind: 'workflows' })}
            onOpenRoutines={() => setActiveView({ kind: 'routines' })}
            onOpenGroup={handleSelectGroup}
          />
        ) : activeView.kind === 'workflows' ? (
          <WorkflowsPage
            workflows={botStore.workflows}
            tasks={botStore.workflowTasks}
            onCreate={botStore.createWorkflow}
            onDelete={botStore.deleteWorkflow}
            incomingDraft={workflowDraft}
            onDraftConsumed={clearWorkflowDraft}
            incomingBlueprintId={blueprintWorkflowId}
            onBlueprintConsumed={clearBlueprintId}
            incomingEditId={editingWorkflowId}
            onEditConsumed={clearEditId}
            incomingTaskId={workflowTaskId}
            onTaskConsumed={clearIncomingTask}
            models={engine.models}
            onChanged={() => void botStore.reload()}
          />
        ) : activeView.kind === 'routines' ? (
          <RoutinesPage
            routines={botStore.routines}
            bots={botStore.bots}
            agents={botStore.agents}
            models={engine.models}
            projects={engine.projects}
            onUpsert={botStore.upsertRoutine}
            onDelete={botStore.deleteRoutine}
            onRun={botStore.runRoutine}
          />
        ) : activeView.kind === 'project' && engine.projects.find((p) => p.id === activeView.projectId) ? (
          (() => {
            const proj = engine.projects.find((p) => p.id === activeView.projectId)!;
            return (
              <ProjectPage
                key={proj.id}
                project={proj}
                meta={botStore.projectMetas.find((m) => m.path === proj.path)}
                chats={engine.chats.filter((c) => c.projectId === proj.id && !c.archived)}
                tasks={botStore.workflowTasks.filter((t) => t.projectPath === proj.path)}
                models={engine.models}
                bots={botStore.bots}
                workSessions={botStore.workSessions}
                onNewChat={startNewChat}
                onSelectChat={selectChatFromSidebar}
                onRenameProject={engine.renameProject}
                onUpsertMeta={botStore.upsertProjectMeta}
                onOpenWorkflowDraft={openWorkflowDraft}
                onOpenWorkflowBlueprint={handleOpenWorkflowBlueprint}
                onSelectWorkflowTask={handleSelectWorkflowTask}
                onOpenBot={(botId) => setActiveView({ kind: 'bot', botId })}
                onOpenWorkSession={handleSelectWorkSession}
              />
            );
          })()
        ) : groupActive && activeGroup ? (
          <GroupChatView
            key={activeGroup.id}
            detail={groups.detail && groups.detail.group.id === activeGroup.id ? groups.detail : { group: activeGroup, messages: [] }}
            loading={groups.loading}
            error={groups.error}
            projectName={engine.projects.find((project) => project.id === activeGroup.projectId)?.name}
            sidebarCollapsed={sidebarCollapsed}
            onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
            onSend={(text, images, replyTo) => groups.sendMessage(text, images, replyTo, !engine.uiPrefs.fullAccess)}
            onCompactContext={() => groups.compactGroup()}
            onStop={groups.stopGroup}
            onUpdateReplyMode={(mode) => groups.updateGroup(activeGroup.id, { replyMode: mode })}
            onUpdateDiscussion={(discussion) => groups.updateGroup(activeGroup.id, { discussion })}
            onResolveApproval={groups.resolveApproval}
            onRetryTurn={(messageId, turnId) => { void groups.retryTurn(messageId, turnId, !engine.uiPrefs.fullAccess); }}
            onReactTurn={(messageId, turnId, reaction) => { void groups.reactTurn(activeGroup.id, messageId, turnId, reaction); }}
            onDiscussionAction={(messageId, action) => groups.controlDiscussion(messageId, action)}
            onManageMembers={() => setGroupDialog({ mode: 'edit', group: activeGroup })}
          />
        ) : (
        <>
        <Header
          onWorktree={actions.worktree}
          chat={engine.activeChat}
          project={engine.activeProject}
          task={engine.activeTask}
          sidebarCollapsed={sidebarCollapsed}
          reviewOpen={reviewOpen}
          sideAskOpen={sideAskOpen}
          insightsOpen={insightsOpen}
          planMode={Boolean(engine.isRunning ? engine.activeTask?.planOnly : engine.composerContext.planOnly)}
          onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
          onToggleReview={() => toggleWorkbenchTab('changes')}
          onToggleSideAsk={() => {
            toggleWorkbenchTab('ask');
            setSideFocusSeq((n) => n + 1);
          }}
          onToggleInsights={() => toggleWorkbenchTab('insights')}
          botCount={activeProjectBotsCount}
          teamActive={activeTeamRunning}
          teamWaiting={activeTeamWaiting}
          onOpenProjectBots={botsEnabled && activeProjectId ? openActiveProjectBots : undefined}
        />

        {engine.notice && (
          <div className="notice-host">
            <div className={`notice-banner level-${engine.notice.level}`}>
              <span>{engine.notice.message}</span>
              <div className="notice-actions">
                {!engine.connected && (
                  <button type="button" className="btn-outline sm" onClick={() => void engine.handleRestartEngine()}>
                    <IconRefresh />
                    <span>重新连接</span>
                  </button>
                )}
                <button type="button" className="icon-btn" onClick={engine.dismissNotice}>
                  <IconClose />
                </button>
              </div>
            </div>
          </div>
        )}

        {botsEnabled && activeProjectId && activeProjectTeams.length > 0 && (
          <TeamLiveBar
            teams={activeProjectTeams}
            models={engine.models}
            activeChatId={engine.activeChatId}
            openBot={selectChatFromSidebar}
            openConsole={openActiveProjectBots}
            reload={teamHistory.reload}
            onNotice={engine.raiseNotice}
          />
        )}

        <MessageContext.Provider value={engine.activeMessages}>
        {engine.activeMessages.length === 0 && !engine.isRunning ? (
          <NewChatHome
            composerProps={{
              mode: engine.hello?.mode || 'core',
              canSend: Boolean(engine.connected && engine.hello?.capabilities.chatSend),
              isRunning: engine.isRunning,
              activeProject: engine.activeProject,
              models: engine.composerModels,
              activeModelId: engine.activeModelId,
              reasoningOverride: engine.reasoningOverride,
              usage: engine.latestResult?.usage,
              uiPrefs: engine.uiPrefs,
              draftText: engine.draftText,
              draftImages: engine.draftImages,
              composerContext: engine.composerContext,
              retryReady: engine.retryReady,
              pendingInstructions: engine.pendingInstructions,
              pendingApproval: engine.pendingApproval,
              activeTaskId: engine.activeChat?.activeTaskId || null,
              focusSeq: engine.composerFocusSeq,
              onDraftTextChange: engine.setDraftText,
              onAddImages: engine.addDraftImages,
              onRemoveImage: engine.removeDraftImage,
              onComposerContextChange: engine.setComposerContext,
              onUpdatePending: engine.updatePendingInstruction,
              onResolveApproval: engine.resolveApproval,
              onSetFullAccess: engine.setFullAccess,
              onListProjectFiles: engine.listProjectFiles,
              onSelectModel: engine.selectModel,
              onSelectReasoning: engine.setReasoningOverride,
              onOpenSettings: actions.openSettings,
              onOpenInsights: actions.insights,
              onPlanWorkflow: handlePlanWorkflow,
              workflows: botStore.workflows,
              onStartWorkflow: handleStartWorkflow,
              onOpenWorkflowBlueprint: handleOpenWorkflowBlueprint,
              onSteer: engine.steer,
              onSend: engine.sendMessage,
              onCancel: engine.cancelActiveTask,
              onWarn: actions.warn,
              onCancelRetry: engine.cancelRetry,
            }}
            chats={engine.chats}
            activeChatId={engine.activeChatId}
            projects={engine.projects}
            activeProject={engine.activeProject}
            workflows={botStore.workflows}
            models={engine.composerModels}
            onSelectChat={selectChatFromSidebar}
            onSelectProject={(projectId) => {
              void engine.setActiveChatProject(projectId);
            }}
            onPickProject={() => {
              if (engine.activeChatId) void engine.pickAndAddProjectForChat(engine.activeChatId);
              else void engine.pickAndAddProject();
            }}
            onEditWorkflow={handleEditWorkflow}
            onOpenWorkflowBlueprint={handleOpenWorkflowBlueprint}
            onOpenWorkflowsPage={() => setActiveView({ kind: 'workflows' })}
            onWorkflowApproved={() => void botStore.reload()}
            onStartWorkflowWithConfig={handleStartWorkflow}
          />
        ) : (
          <>
            <MessageList
              chatId={engine.activeChatId}
              project={engine.activeProject}
              messages={engine.activeMessages}
              tasksById={engine.tasksById}
              resultsByTask={engine.resultsByTask}
              toolStepsByTask={engine.toolStepsByTask}
              loadTaskResult={engine.fetchTaskResult}
              toolStatus={engine.toolStatus}
              activity={engine.activeActivity}
              expandToolSteps={engine.uiPrefs.expandToolSteps}
              isRunning={engine.isRunning}
              loadRemoteImage={engine.loadRemoteImage}
              onOpenReviewFile={(taskId, path) => {
                setReviewSelection({ chatId: engine.activeChatId, taskId, path });
                openWorkbenchTab('changes');
              }}
              onOpenProjectFile={(taskId, path) => void engine.handleOpenProjectFile(taskId, path)}
              onRevealProjectFile={(taskId, path) => void engine.handleRevealProjectFile(taskId, path)}
              onUndoTask={(taskId) => void engine.undoTask(taskId)}
              onForkAt={(id,rollback) => void engine.forkChat(engine.activeChatId!, id,rollback)}
              onRetryMessage={(taskId) => void engine.retryMessage(taskId)}
              onQuoteSelection={(text) => engine.quoteToComposer(text)}
              onSideAskSelection={(text, sourceText) => {
                engine.startSideAsk({ text, sourceText }, false);
                openWorkbenchTab('ask');
                setSideFocusSeq((n) => n + 1);
              }}
              onCopiedSelection={() => engine.raiseNotice('info', '已复制选中文本。')}
              onReactMessage={(messageId, reaction) => {
                if (engine.activeChatId) void engine.reactMessage(engine.activeChatId, messageId, reaction);
              }}
            />

            <Composer
              mode={engine.hello?.mode || 'core'}
              canSend={Boolean(engine.connected && engine.hello?.capabilities.chatSend)}
              isRunning={engine.isRunning}
              activeProject={engine.activeProject}
              models={engine.composerModels}
              activeModelId={engine.activeModelId}
              reasoningOverride={engine.reasoningOverride}
              usage={engine.latestResult?.usage}
              uiPrefs={engine.uiPrefs}
              draftText={engine.draftText}
              draftImages={engine.draftImages}
              composerContext={engine.composerContext}
              retryReady={engine.retryReady}
              pendingInstructions={engine.pendingInstructions}
              pendingApproval={engine.pendingApproval}
              activeTaskId={engine.activeChat?.activeTaskId || null}
              focusSeq={engine.composerFocusSeq}
              onDraftTextChange={engine.setDraftText}
              onAddImages={engine.addDraftImages}
              onRemoveImage={engine.removeDraftImage}
              onComposerContextChange={engine.setComposerContext}
              onUpdatePending={engine.updatePendingInstruction}
              onResolveApproval={engine.resolveApproval}
              onSetFullAccess={engine.setFullAccess}
              onListProjectFiles={engine.listProjectFiles}
              onSelectModel={engine.selectModel}
              onSelectReasoning={engine.setReasoningOverride}
              onOpenSettings={actions.openSettings}
              onOpenInsights={actions.insights}
              onPlanWorkflow={handlePlanWorkflow}
              workflows={botStore.workflows}
              onStartWorkflow={handleStartWorkflow}
              onOpenWorkflowBlueprint={handleOpenWorkflowBlueprint}
              onSteer={engine.steer}
              onSend={engine.sendMessage}
              onCancel={engine.cancelActiveTask}
              onWarn={actions.warn}
              onCancelRetry={engine.cancelRetry}
            />
          </>
        )}
        </MessageContext.Provider>
        </>
        )}
      </main>

      {hasRightDrawer && (
        <div
          className={`pane-resizer ${resizingSide === 'right' ? 'active' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整右侧抽屉宽度"
          title="拖动调整右侧宽度（双击重置）"
          onPointerDown={(e) => startResize('right', e)}
          onDoubleClick={() => resetPaneWidth('right')}
        />
      )}

      <Workbench
        tab={workbenchTab}
        onSelectTab={(tab) => setWorkbenchTab(tab)}
        onClose={() => setWorkbenchOpen(false)}
        hidden={!hasRightDrawer}
        badges={{
          changes: activeReviewResult?.files?.length || undefined,
          ask: engine.sideMessages.length || undefined,
        }}
      >
        {hasRightDrawer && workbenchTab === 'changes' && (
          <ReviewDrawer
            result={activeReviewResult}
            focus={reviewFocus}
            onClose={() => setWorkbenchOpen(false)}
            onUndo={engine.undoTask}
            onComment={text => {
              engine.setDraftText([engine.draftText,text].filter(Boolean).join('\n'));
              engine.raiseNotice('info','返工要求已放入输入框。');
            }}
            onOpenLocal={(taskId, path) => void engine.handleOpenProjectFile(taskId, path)}
            onRevealFinder={(taskId, path) => void engine.handleRevealProjectFile(taskId, path)}
            onBrowse={editableChatId ? () => setEditor({ chatId: editableChatId }) : undefined}
            onEdit={editableChatId ? (taskId, path) => setEditor({ chatId: editableChatId, taskId, path }) : undefined}
          />
        )}

        {hasRightDrawer && workbenchTab === 'files' && (
          <Suspense fallback={null}>
            <FileTreePanel
              project={engine.activeProject}
              onOpenFile={(relPath) => {
                if (editableChatId) {
                  setEditor({ chatId: editableChatId, path: relPath });
                } else if (engine.activeProject) {
                  void openProjectFile(engine.activeProject.path, relPath).catch(() => {});
                }
              }}
            />
          </Suspense>
        )}

        {hasRightDrawer && workbenchTab === 'artifacts' && (
          <Suspense fallback={null}>
            <ArtifactsPanel
              chatId={engine.activeChatId}
              projects={engine.projects}
              revisionKey={`${engine.activeTask?.id || ''}:${engine.activeTask?.status || ''}:${engine.latestResult?.taskId || ''}:${engine.activeMessages.length}:${engine.composerContext.planOnly ? 1 : 0}`}
              onOpenLocal={(taskId, path) => void engine.handleOpenProjectFile(taskId, path)}
              onRevealFinder={(taskId, path) => void engine.handleRevealProjectFile(taskId, path)}
              onEdit={editableChatId ? (taskId, path) => setEditor({ chatId: editableChatId, taskId, path }) : undefined}
            />
          </Suspense>
        )}

        {hasRightDrawer && workbenchTab === 'git' && (
          engine.activeProject ? (
            <Suspense fallback={null}>
              <GitWorkspace project={engine.activeProject} onWorktree={engine.openWorktree} embedded />
            </Suspense>
          ) : (
            <div className="workbench-empty">
              <strong>当前对话未绑定项目</strong>
              Git 操作需要先为会话绑定本地项目目录：在左侧栏右键会话选择「更换文件夹」。
            </div>
          )
        )}

        {terminalMounted && (
          <Suspense fallback={null}>
            <TerminalDock
              embedded
              active={hasRightDrawer && workbenchTab === 'terminal'}
              projectPath={engine.activeProject?.path || ''}
              contextReady={engine.bootstrapped}
            />
          </Suspense>
        )}

        {hasRightDrawer && workbenchTab === 'ask' && (
          <SideAskDrawer
            canSend={Boolean(engine.connected && engine.hello?.capabilities.chatSend)}
            isRunning={engine.sideIsRunning}
            quote={engine.sideQuote}
            messages={engine.sideMessages}
            tasksById={engine.tasksById}
            uiPrefs={engine.uiPrefs}
            focusSeq={sideFocusSeq}
            onClearQuote={() => engine.startSideAsk(null, false)}
            onClearThread={() => void engine.clearSideAsk()}
            onSend={(q) => void engine.sendSideAsk(q)}
            onCancel={() => void engine.cancelSideAsk()}
            onQuoteToMain={(text) => engine.quoteToComposer(text)}
            onClose={() => setWorkbenchOpen(false)}
          />
        )}

        {hasRightDrawer && workbenchTab === 'insights' && (
          <Suspense fallback={null}>
            <ContextInsightsDrawer
              chatId={engine.activeChatId}
              isRunning={engine.isRunning}
              revisionKey={`${engine.activeTask?.id || ''}:${engine.activeTask?.status || ''}:${engine.latestResult?.taskId || ''}:${engine.activeMessages.length}`}
              onClose={() => setWorkbenchOpen(false)}
            />
          </Suspense>
        )}

        {hasRightDrawer && workbenchTab === 'preview' && (
          <Suspense fallback={null}>
            <ComputerPreviewPanel />
          </Suspense>
        )}
      </Workbench>

      {botsEnabled && botsProject && (
        <ProjectBotsDialog
          key={botsProject.id}
          project={botsProject}
          bots={engine.chats.filter((chat) => chat.projectId === botsProject.id && chat.botModelId && !chat.archived)}
          models={engine.models}
          teams={teamHistory.teams}
          loadError={teamHistory.error}
          requireApproval={!engine.uiPrefs.fullAccess}
          createBot={engine.createProjectBot}
          setBotModel={engine.setBotModel}
          renameBot={engine.renameChat}
          deleteBot={engine.deleteChat}
          sendBotCommand={engine.sendBotCommand}
          openBot={(chatId) => { closeBots(); selectChatFromSidebar(chatId); }}
          openSettings={actions.openSettings}
          onRefreshModels={() => {
            void engine.refreshModelsAndHello();
            // 注册或移除本地 CLI 后同步刷新 Bot Agent 目录，新建/编辑 Bot 页无需重启即可选到最新引擎。
            void botStore.reload();
          }}
          reload={teamHistory.reload}
          close={closeBots}
        />
      )}
      {botsEnabled && groupDialog && (
        <GroupDialog
          mode={groupDialog.mode}
          projects={engine.projects}
          bots={engine.chats.filter((chat) => Boolean(chat.botModelId) && !chat.archived)}
          newBots={botStore.bots}
          models={engine.models}
          initial={groupDialog.mode === 'edit' ? groupDialog.group : null}
          defaultProjectId={activeProjectId}
          onSave={async ({ groupId, projectId, name, memberIds, discussion }) => {
            if (groupDialog.mode === 'edit' && groupId) {
              await groups.updateGroup(groupId, { name, memberIds, discussion });
            } else {
              const created = await groups.createGroup({ projectId, name, memberIds, discussion });
              handleSelectGroup(created.id);
            }
          }}
          onDelete={groupDialog.mode === 'edit' ? () => groups.deleteGroup(groupDialog.group.id) : undefined}
          onClose={() => setGroupDialog(null)}
        />
      )}
      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsModal
            providerSettingsEnabled={Boolean(engine.connected && engine.hello?.capabilities.providerSettings)}
            engineVersion={engine.hello?.engineVersion}
            uiPrefs={engine.uiPrefs}
            onUpdateUiPrefs={engine.updateUiPrefs}
            onEngineConfigChanged={() => engine.refreshModelsAndHello()}
            onSshServersChanged={() => void botStore.reload()}
            onRestartEngine={engine.handleRestartEngine}
            onClose={() => setSettingsOpen(false)}
          />
        </Suspense>
      )}
      {workSessionModal && (
        <div className="modal-backdrop" onMouseDown={() => setWorkSessionModal(null)}>
          <section
            className="work-session-modal"
            role="dialog"
            aria-modal="true"
            aria-label="Bot 工作会话详情"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <header className="work-session-modal-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                {workSessionModal.detail?.session.botAvatar && (
                  <BotAvatarBadge
                    avatar={workSessionModal.detail.session.botAvatar}
                    name={workSessionModal.detail.session.botName || 'Bot'}
                    size={24}
                  />
                )}
                <div style={{ minWidth: 0 }}>
                  <h3 style={{ margin: 0, fontSize: 14 }}>
                    {workSessionModal.detail?.session.title || '工作会话'}
                  </h3>
                  {workSessionModal.detail?.session.projectPath && (
                    <small style={{ color: 'var(--dimmer)' }}>
                      {workSessionModal.detail.session.botName ? `${workSessionModal.detail.session.botName} · ` : ''}
                      {workSessionModal.detail.session.projectPath}
                    </small>
                  )}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {workSessionModal.detail?.session.botId && (
                  <button
                    type="button"
                    className="wb-btn-ghost"
                    onClick={() => {
                      const botId = workSessionModal.detail?.session.botId;
                      setWorkSessionModal(null);
                      if (botId) handleNavigate({ kind: 'bot', botId, tab: 'work' });
                    }}
                  >
                    前往 Bot 任务面板
                  </button>
                )}
                <button type="button" className="icon-btn" onClick={() => setWorkSessionModal(null)} aria-label="关闭">
                  <IconClose />
                </button>
              </div>
            </header>
            <div className="work-session-modal-body">
              {workSessionModal.loading ? (
                <div className="wb-empty">正在加载工作会话详情…</div>
              ) : workSessionModal.error ? (
                <p className="wb-error">{workSessionModal.error}</p>
              ) : workSessionModal.detail ? (
                <div className="bot-chat-list">
                  {workSessionModal.detail.entries.length === 0 ? (
                    <div className="wb-empty">暂无线程记录。</div>
                  ) : (
                    workSessionModal.detail.entries.map((entry) => (
                      <div key={entry.seq} className={`bot-entry bot-entry-${entry.kind}`}>
                        <div className="bot-work-card">
                          <div className="bot-work-card-head">
                            <strong>
                              {entry.kind === 'user' ? '任务指令' : entry.kind === 'tool' ? `工具 · ${String(entry.payload?.name || '')}` : '执行结果'}
                            </strong>
                            <small style={{ color: 'var(--dimmer)' }}>{entry.kind}</small>
                          </div>
                          <div className="bot-work-summary">
                            <MarkdownView text={String(entry.payload?.text || entry.payload?.output || entry.payload?.summary || '')} />
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              ) : null}
            </div>
          </section>
        </div>
      )}
      {editor && (
        <Suspense fallback={null}>
          <FileEditor target={editor} onClose={() => setEditor(null)} />
        </Suspense>
      )}
      <ComputerPip active={computerActive} status={computerStatus} />
    </div>
  );
}
