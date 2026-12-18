/** 行舟主应用壳：装配三栏原生 macOS 布局（可拖拽调宽侧栏 / 主对话 / 右侧代码审查或侧边提问抽屉）、快捷键与通知条。 */

import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { useShellActions } from "./hooks/useShellActions";
import { MessageContext } from './components/ContextUsagePopover';
import { DesktopActions } from './components/DesktopActions';
import { Composer } from './components/Composer';
import { Header } from './components/Header';
import { IconClose, IconRefresh } from './components/Icons';
import { MessageList } from './components/MessageList';
import { ReviewDrawer } from './components/ReviewDrawer';
import { SideAskDrawer } from './components/SideAskDrawer';
import { Sidebar } from './components/Sidebar';
import { useEngine } from './hooks/useEngine';
import { ProjectBotsDialog } from './features/project-bots/ProjectBotsDialog';
import { NewBotDialog } from './features/project-bots/NewBotDialog';
import { TeamLiveBar } from './features/project-bots/TeamLiveBar';
import { hasWaitingStep, isActiveTeam, useProjectTeams } from './features/project-bots/useProjectTeams';
import { ComputerPip } from './features/computer-use/ComputerPip';
import { GroupChatView } from './features/group-chat/GroupChatView';
import { GroupDialog } from './features/group-chat/GroupDialog';
import { useGroups } from './features/group-chat/useGroups';
import type { GroupInfo } from './features/group-chat/types';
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

type RightDrawer = 'none' | 'review' | 'sideAsk' | 'insights';

const SIDEBAR_WIDTH_KEY = 'xingzhou.ui.sidebarWidth';
const REVIEW_WIDTH_KEY = 'xingzhou.ui.reviewWidth';
const SIDE_ASK_WIDTH_KEY = 'xingzhou.ui.sideAskWidth';
const INSIGHTS_WIDTH_KEY = 'xingzhou.ui.insightsWidth';
const DEFAULT_SIDEBAR_WIDTH = 228;
const DEFAULT_REVIEW_WIDTH = 520;
const DEFAULT_SIDE_ASK_WIDTH = 380;
const DEFAULT_INSIGHTS_WIDTH = 430;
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
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [rightDrawer, setRightDrawer] = useState<RightDrawer>('none');
  const [sideFocusSeq, setSideFocusSeq] = useState(0);
  const [reviewSelection, setReviewSelection] = useState<{ chatId: string | null; taskId: string; path: string } | null>(null);
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [botsProjectId, setBotsProjectId] = useState<string | null>(null);
  const [newBotOpen, setNewBotOpen] = useState(false);
  const [groupDialog, setGroupDialog] = useState<{ mode: 'create' } | { mode: 'edit'; group: GroupInfo } | null>(null);
  const botsProject = engine.projects.find((project) => project.id === botsProjectId);
  const botsEnabled = Boolean(engine.connected && engine.hello?.capabilities.projectBots);
  const groups = useGroups(botsEnabled);
  const activeGroup = groups.activeGroupId
    ? groups.detail?.group.id === groups.activeGroupId
      ? groups.detail.group
      : groups.groups.find((group) => group.id === groups.activeGroupId) || null
    : null;
  const groupActive = Boolean(botsEnabled && groups.activeGroupId && activeGroup);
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
  const openNewBot = useCallback(() => setNewBotOpen(true), []);
  const closeNewBot = useCallback(() => setNewBotOpen(false), []);
  const openActiveProjectBots = useCallback(() => {
    if (activeProjectId) setBotsProjectId(activeProjectId);
  }, [activeProjectId]);

  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [sidebarWidth, setSidebarWidth] = useState(() => readStoredWidth(SIDEBAR_WIDTH_KEY, DEFAULT_SIDEBAR_WIDTH));
  const [reviewWidth, setReviewWidth] = useState(() => readStoredWidth(REVIEW_WIDTH_KEY, DEFAULT_REVIEW_WIDTH));
  const [sideAskWidth, setSideAskWidth] = useState(() => readStoredWidth(SIDE_ASK_WIDTH_KEY, DEFAULT_SIDE_ASK_WIDTH));
  const [insightsWidth, setInsightsWidth] = useState(() => readStoredWidth(INSIGHTS_WIDTH_KEY, DEFAULT_INSIGHTS_WIDTH));
  const [resizingSide, setResizingSide] = useState<'left' | 'right' | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 全局 macOS 快捷键：⌘N 新聊天、⌘F 搜索、⌘, 设置
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (editor || !(e.metaKey || e.ctrlKey)) return;
      if (e.key.toLowerCase() === 'n') {
        e.preventDefault();
        void engine.createNewChat();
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

  const actions = useShellActions(engine, () => setSettingsOpen(true), () => setRightDrawer('insights'),
    () => setRightDrawer(d => d === 'review' ? 'none' : 'review'), () => setSidebarCollapsed(true),
    () => setReviewSelection(null));
  const clearActiveGroup = groups.clearActiveGroup;
  const selectGroup = groups.selectGroup;
  const selectChatFromSidebar = useCallback((chatId: string) => {
    clearActiveGroup();
    actions.selectChat(chatId);
  }, [clearActiveGroup, actions]);
  const handleSelectGroup = useCallback((groupId: string) => {
    setGroupDialog(null);
    selectGroup(groupId);
  }, [selectGroup]);
  const openNewGroup = useCallback(() => setGroupDialog({ mode: 'create' }), []);
  const renameGroupFromSidebar = useCallback((groupId: string, name: string) => {
    void groups.updateGroup(groupId, { name });
  }, [groups.updateGroup]);
  const manageGroupFromSidebar = useCallback((group: GroupInfo) => setGroupDialog({ mode: 'edit', group }), []);
  const deleteGroupFromSidebar = useCallback((group: GroupInfo) => groups.deleteGroup(group.id), [groups.deleteGroup]);
  const engineRef = useRef(engine);
  engineRef.current = engine;
  const startNewChat = useCallback((projectId?: string | null) => {
    clearActiveGroup();
    void engineRef.current.createNewChat(projectId);
  }, [clearActiveGroup]);
  const reviewFocus = reviewSelection?.chatId === engine.activeChatId ? reviewSelection : null;
  const activeReviewTaskId = reviewFocus?.taskId || engine.activeTask?.id || engine.latestResult?.taskId || null;
  const activeReviewResult =
    (activeReviewTaskId ? engine.resultsByTask[activeReviewTaskId] : null) || engine.latestResult || null;
  // 仅在当前对话确实有文件改动、命令或网页来源时才在侧栏显示「代码审查」入口，避免空聊天出现无效入口。
  const reviewAvailable = Boolean(
    !groupActive &&
      engine.activeChatId &&
      activeReviewResult &&
      ((activeReviewResult.files?.length ?? 0) > 0 ||
        (activeReviewResult.commands?.length ?? 0) > 0 ||
        (activeReviewResult.sources?.length ?? 0) > 0),
  );

  const reviewOpen = rightDrawer === 'review';
  const sideAskOpen = rightDrawer === 'sideAsk';
  const insightsOpen = rightDrawer === 'insights';
  const hasRightDrawer = rightDrawer !== 'none';
  const editableChatId = engine.hello?.capabilities.fileEditor ? engine.activeChatId : null;

  const activeRightRaw = reviewOpen ? reviewWidth : insightsOpen ? insightsWidth : sideAskWidth;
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
      const targetDrawer = rightDrawer;
      setResizingSide(side);

      let latestW = startW;
      const onMove = (ev: PointerEvent) => {
        const vw = window.innerWidth;
        if (side === 'left') {
          const maxS = Math.min(MAX_SIDEBAR_WIDTH, vw - MIN_CENTER_WIDTH - (targetDrawer !== 'none' ? MIN_RIGHT_WIDTH : 0));
          latestW = clamp(startW + (ev.clientX - startX), MIN_SIDEBAR_WIDTH, maxS);
          setSidebarWidth(latestW);
        } else {
          const sbW = sidebarCollapsed ? 0 : effectiveSidebarW;
          const maxR = Math.max(MIN_RIGHT_WIDTH, vw - sbW - MIN_CENTER_WIDTH);
          latestW = clamp(startW - (ev.clientX - startX), MIN_RIGHT_WIDTH, maxR);
          if (targetDrawer === 'review') setReviewWidth(latestW);
          else if (targetDrawer === 'insights') setInsightsWidth(latestW);
          else setSideAskWidth(latestW);
        }
      };

      const onUp = () => {
        setResizingSide(null);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (side === 'left') {
          writeStoredWidth(SIDEBAR_WIDTH_KEY, latestW);
        } else if (targetDrawer === 'review') {
          writeStoredWidth(REVIEW_WIDTH_KEY, latestW);
        } else if (targetDrawer === 'sideAsk') {
          writeStoredWidth(SIDE_ASK_WIDTH_KEY, latestW);
        } else if (targetDrawer === 'insights') {
          writeStoredWidth(INSIGHTS_WIDTH_KEY, latestW);
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [effectiveRightW, effectiveSidebarW, rightDrawer, sidebarCollapsed],
  );

  /** 双击分割线时将对应侧栏或抽屉宽度恢复为默认值。 */
  const resetPaneWidth = useCallback(
    (side: 'left' | 'right') => {
      if (side === 'left') {
        setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
        writeStoredWidth(SIDEBAR_WIDTH_KEY, DEFAULT_SIDEBAR_WIDTH);
      } else if (rightDrawer === 'review') {
        setReviewWidth(DEFAULT_REVIEW_WIDTH);
        writeStoredWidth(REVIEW_WIDTH_KEY, DEFAULT_REVIEW_WIDTH);
      } else if (rightDrawer === 'sideAsk') {
        setSideAskWidth(DEFAULT_SIDE_ASK_WIDTH);
        writeStoredWidth(SIDE_ASK_WIDTH_KEY, DEFAULT_SIDE_ASK_WIDTH);
      } else if (rightDrawer === 'insights') {
        setInsightsWidth(DEFAULT_INSIGHTS_WIDTH);
        writeStoredWidth(INSIGHTS_WIDTH_KEY, DEFAULT_INSIGHTS_WIDTH);
      }
    },
    [rightDrawer],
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
      <DesktopActions startFresh={engine.startFresh} raiseNotice={engine.raiseNotice} ready={Boolean(engine.connected && engine.hello?.capabilities.providerSettings)}/>
      {!sidebarCollapsed && (
        <>
          <Sidebar
            mode={engine.hello?.mode || 'core'}
            connected={engine.connected}
            version={engine.hello?.engineVersion}
            chats={engine.chats}
            projects={engine.projects}
            activeChatId={engine.activeChatId}
            reviewOpen={reviewOpen}
            reviewAvailable={reviewAvailable}
            searchInputRef={searchInputRef}
            onNewChat={startNewChat}
            onNewBot={botsEnabled ? openNewBot : undefined}
            onToggleReview={actions.review}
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
            onOpenProjectBots={botsEnabled ? setBotsProjectId : undefined}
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

      <main className="center-pane">
        {groupActive && activeGroup ? (
          <GroupChatView
            key={activeGroup.id}
            detail={groups.detail && groups.detail.group.id === activeGroup.id ? groups.detail : { group: activeGroup, messages: [] }}
            loading={groups.loading}
            error={groups.error}
            projectName={engine.projects.find((project) => project.id === activeGroup.projectId)?.name}
            sidebarCollapsed={sidebarCollapsed}
            onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
            onSend={(text, images, replyTo) => groups.sendMessage(text, images, replyTo, !engine.uiPrefs.fullAccess)}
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
          onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
          onToggleReview={() => setRightDrawer((d) => (d === 'review' ? 'none' : 'review'))}
          onToggleSideAsk={() => {
            setRightDrawer((d) => (d === 'sideAsk' ? 'none' : 'sideAsk'));
            setSideFocusSeq((n) => n + 1);
          }}
          onToggleInsights={() => setRightDrawer((d) => (d === 'insights' ? 'none' : 'insights'))}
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
            setRightDrawer('review');
          }}
          onOpenProjectFile={(taskId, path) => void engine.handleOpenProjectFile(taskId, path)}
          onRevealProjectFile={(taskId, path) => void engine.handleRevealProjectFile(taskId, path)}
          onUndoTask={(taskId) => void engine.undoTask(taskId)}
          onForkAt={(id,rollback) => void engine.forkChat(engine.activeChatId!, id,rollback)}
          onRetryMessage={(taskId) => void engine.retryMessage(taskId)}
          onQuoteSelection={(text) => engine.quoteToComposer(text)}
          onSideAskSelection={(text, sourceText) => {
            engine.startSideAsk({ text, sourceText }, false);
            setRightDrawer('sideAsk');
            setSideFocusSeq((n) => n + 1);
          }}
          onCopiedSelection={() => engine.raiseNotice('info', '已复制选中文本。')}
          onReactMessage={(messageId, reaction) => {
            if (engine.activeChatId) void engine.reactMessage(engine.activeChatId, messageId, reaction);
          }}
        />

        <MessageContext.Provider value={engine.activeMessages}>
        <Composer
          mode={engine.hello?.mode || 'core'}
          canSend={Boolean(engine.connected && engine.hello?.capabilities.chatSend)}
          isRunning={engine.isRunning}
          projects={engine.projects}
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
          onSelectProject={engine.setActiveChatProject}
          onPickNewProject={actions.pickProject}
          onSelectModel={engine.selectModel}
          onSelectReasoning={engine.setReasoningOverride}
          onOpenSettings={actions.openSettings}
          onOpenInsights={actions.insights}
          onSteer={engine.steer}
          onSend={engine.sendMessage}
          onCancel={engine.cancelActiveTask}
          onWarn={actions.warn}
          onCancelRetry={engine.cancelRetry}
        />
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

      {insightsOpen && (
        <Suspense fallback={null}>
          <ContextInsightsDrawer
            chatId={engine.activeChatId}
            isRunning={engine.isRunning}
            revisionKey={`${engine.activeTask?.id || ''}:${engine.activeTask?.status || ''}:${engine.latestResult?.taskId || ''}:${engine.activeMessages.length}`}
            onClose={() => setRightDrawer('none')}
          />
        </Suspense>
      )}

      {reviewOpen && (
        <ReviewDrawer
          result={activeReviewResult}
          focus={reviewFocus}
          onClose={() => setRightDrawer('none')}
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

      {editor && (
        <Suspense fallback={null}>
          <FileEditor target={editor} onClose={() => setEditor(null)} />
        </Suspense>
      )}

      {sideAskOpen && (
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
          onClose={() => setRightDrawer('none')}
        />
      )}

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
          onRefreshModels={() => { void engine.refreshModelsAndHello(); }}
          reload={teamHistory.reload}
          close={closeBots}
        />
      )}
      {botsEnabled && newBotOpen && (
        <NewBotDialog
          projects={engine.projects}
          models={engine.models}
          defaultProjectId={engine.activeProject?.id || engine.activeChat?.projectId || null}
          defaultModelId={engine.activeModelId}
          createBot={engine.createProjectBot}
          openBot={(chatId) => { setNewBotOpen(false); selectChatFromSidebar(chatId); }}
          openSettings={actions.openSettings}
          addProject={actions.addProject}
          close={closeNewBot}
        />
      )}
      {botsEnabled && groupDialog && (
        <GroupDialog
          mode={groupDialog.mode}
          projects={engine.projects}
          bots={engine.chats.filter((chat) => Boolean(chat.botModelId) && !chat.archived)}
          models={engine.models}
          initial={groupDialog.mode === 'edit' ? groupDialog.group : null}
          defaultProjectId={activeProjectId}
          onSave={async ({ groupId, projectId, name, memberIds, discussion }) => {
            if (groupDialog.mode === 'edit' && groupId) {
              await groups.updateGroup(groupId, { name, memberIds, discussion });
            } else {
              const created = await groups.createGroup({ projectId, name, memberIds, discussion });
              groups.selectGroup(created.id);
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
            onRestartEngine={engine.handleRestartEngine}
            onClose={() => setSettingsOpen(false)}
          />
        </Suspense>
      )}
      <ComputerPip active={computerActive} status={computerStatus} />
    </div>
  );
}
