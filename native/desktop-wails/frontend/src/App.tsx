/** 行舟主应用壳：装配三栏原生 macOS 布局（侧栏 / 主对话 / 右侧代码审查、侧边提问或上下文洞察抽屉）、快捷键与通知条。 */

import { useEffect, useRef, useState } from 'react';
import { useShellActions } from "./hooks/useShellActions";
import { MessageContext } from './components/ContextUsagePopover';
import { DesktopActions } from './components/DesktopActions';
import { Composer } from './components/Composer';
import { ContextInsightsDrawer } from './features/context-insights';
import { FileEditor } from './components/FileEditor';
import { Header } from './components/Header';
import { IconClose, IconRefresh } from './components/Icons';
import { MessageList } from './components/MessageList';
import { ReviewDrawer } from './components/ReviewDrawer';
import { SettingsModal } from './components/SettingsModal';
import { SideAskDrawer } from './components/SideAskDrawer';
import { Sidebar } from './components/Sidebar';
import { useEngine } from './hooks/useEngine';
import type { EditorTarget } from './types';
import './styles/file-review.css';

type RightDrawer = 'none' | 'review' | 'sideAsk' | 'insights';

export function App() {
  const engine = useEngine();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [rightDrawer, setRightDrawer] = useState<RightDrawer>('none');
  const [sideFocusSeq, setSideFocusSeq] = useState(0);
  const [reviewSelection, setReviewSelection] = useState<{ chatId: string | null; taskId: string; path: string } | null>(null);
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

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
  const reviewFocus = reviewSelection?.chatId === engine.activeChatId ? reviewSelection : null;
  const activeReviewTaskId = reviewFocus?.taskId || engine.activeTask?.id || engine.latestResult?.taskId || null;
  const activeReviewResult =
    (activeReviewTaskId ? engine.resultsByTask[activeReviewTaskId] : null) || engine.latestResult || null;

  const reviewOpen = rightDrawer === 'review';
  const sideAskOpen = rightDrawer === 'sideAsk';
  const insightsOpen = rightDrawer === 'insights';
  const editableChatId = engine.hello?.capabilities.fileEditor ? engine.activeChatId : null;

  return (
    <div
      className={`app-shell ${sidebarCollapsed ? 'sidebar-collapsed' : ''} ${rightDrawer !== 'none' ? 'with-review' : ''}`}
    >
      <DesktopActions startFresh={engine.startFresh} raiseNotice={engine.raiseNotice} ready={Boolean(engine.connected && engine.hello?.capabilities.providerSettings)}/>
      {!sidebarCollapsed && (
        <Sidebar
          mode={engine.hello?.mode || 'core'}
          connected={engine.connected}
          chats={engine.chats}
          projects={engine.projects}
          activeChatId={engine.activeChatId}
          reviewOpen={reviewOpen}
          searchInputRef={searchInputRef}
          onNewChat={engine.createNewChat}
          onToggleReview={actions.review}
          onSelectChat={actions.selectChat}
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
        />
      )}

      <main className="center-pane">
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
        />

        <MessageContext.Provider value={engine.activeMessages}>
        <Composer
          mode={engine.hello?.mode || 'core'}
          canSend={Boolean(engine.connected && engine.hello?.capabilities.chatSend)}
          isRunning={engine.isRunning}
          projects={engine.projects}
          activeProject={engine.activeProject}
          models={engine.models}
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
      </main>

      {insightsOpen && (
        <ContextInsightsDrawer
          chatId={engine.activeChatId}
          isRunning={engine.isRunning}
          revisionKey={`${engine.activeTask?.id || ''}:${engine.activeTask?.status || ''}:${engine.latestResult?.taskId || ''}:${engine.activeMessages.length}`}
          onClose={() => setRightDrawer('none')}
        />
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

      {editor && <FileEditor target={editor} onClose={() => setEditor(null)} />}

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

      {settingsOpen && (
        <SettingsModal
          providerSettingsEnabled={Boolean(engine.connected && engine.hello?.capabilities.providerSettings)}
          uiPrefs={engine.uiPrefs}
          onUpdateUiPrefs={engine.updateUiPrefs}
          onEngineConfigChanged={() => engine.refreshModelsAndHello()}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  );
}
