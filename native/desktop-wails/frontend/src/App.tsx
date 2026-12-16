/** 行舟主应用壳：装配三栏原生 macOS 布局、快捷键与通知条。 */

import { useEffect, useRef, useState } from 'react';
import { Composer } from './components/Composer';
import { Header } from './components/Header';
import { IconClose, IconRefresh } from './components/Icons';
import { MessageList } from './components/MessageList';
import { ReviewDrawer } from './components/ReviewDrawer';
import { SettingsModal } from './components/SettingsModal';
import { Sidebar } from './components/Sidebar';
import { useEngine } from './hooks/useEngine';

export function App() {
  const engine = useEngine();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewTaskId, setReviewTaskId] = useState<string | null>(null);
  const [reviewFocusPath, setReviewFocusPath] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // 全局 macOS 快捷键：⌘N 新聊天、⌘F 搜索、⌘, 设置
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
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
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [engine]);

  const activeReviewTaskId = reviewTaskId || engine.activeTask?.id || engine.latestResult?.taskId || null;
  const activeReviewResult =
    (activeReviewTaskId ? engine.resultsByTask[activeReviewTaskId] : null) || engine.latestResult || null;

  return (
    <div className={`app-shell ${reviewOpen ? 'with-review' : ''}`}>
      <Sidebar
        mode={engine.hello?.mode || 'core'}
        connected={engine.connected}
        chats={engine.chats}
        projects={engine.projects}
        activeChatId={engine.activeChatId}
        reviewOpen={reviewOpen}
        searchInputRef={searchInputRef}
        onNewChat={(pid) => void engine.createNewChat(pid)}
        onToggleReview={() => setReviewOpen((v) => !v)}
        onSelectChat={(id) => {
          setReviewTaskId(null);
          void engine.selectChat(id);
        }}
        onPickAddProject={() => void engine.pickAndAddProject(false)}
        onRenameProject={(pid, name) => void engine.renameProject(pid, name)}
        onRemoveProject={(pid) => void engine.removeProject(pid)}
        onRevealProject={(path) => void engine.revealProject(path)}
        onArchiveProjectChats={(pid) => void engine.archiveProjectChats(pid)}
        onRenameChat={(id, title) => void engine.renameChat(id, title)}
        onTogglePin={(id, pinned) => void engine.togglePinChat(id, pinned)}
        onToggleUnread={(id, unread) => void engine.toggleUnreadChat(id, unread)}
        onToggleArchive={(id, archived) => void engine.toggleArchiveChat(id, archived)}
        onForkChat={(id) => void engine.forkChat(id)}
        onCopyChatPart={(chat, part) => void engine.copyChatPart(chat, part)}
        onExportChat={(chat) => void engine.exportChatMarkdown(chat)}
        onDeleteChat={(id) => void engine.deleteChat(id)}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <main className="center-pane">
        <Header
          chat={engine.activeChat}
          project={engine.activeProject}
          task={engine.activeTask}
          reviewOpen={reviewOpen}
          onToggleReview={() => setReviewOpen((v) => !v)}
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
          expandToolSteps={engine.uiPrefs.expandToolSteps}
          isRunning={engine.isRunning}
          loadRemoteImage={engine.loadRemoteImage}
          onOpenReviewFile={(taskId, path) => {
            setReviewTaskId(taskId);
            setReviewFocusPath(path);
            setReviewOpen(true);
          }}
          onOpenProjectFile={(taskId, path) => void engine.handleOpenProjectFile(taskId, path)}
          onRevealProjectFile={(taskId, path) => void engine.handleRevealProjectFile(taskId, path)}
          onUndoTask={(taskId) => void engine.undoTask(taskId)}
          onRetryMessage={(text) => void engine.retryMessage(text)}
        />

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
          messages={engine.activeMessages}
          uiPrefs={engine.uiPrefs}
          draftText={engine.draftText}
          draftImages={engine.draftImages}
          composerContext={engine.composerContext}
          pendingInstructions={engine.pendingInstructions}
          pendingApproval={engine.pendingApproval}
          activeTaskId={engine.activeChat?.activeTaskId || null}
          onDraftTextChange={engine.setDraftText}
          onAddImages={engine.addDraftImages}
          onRemoveImage={engine.removeDraftImage}
          onComposerContextChange={engine.setComposerContext}
          onUpdatePending={engine.updatePendingInstruction}
          onResolveApproval={(tid, aid, dec) => void engine.resolveApproval(tid, aid, dec)}
          onSetFullAccess={engine.setFullAccess}
          onListProjectFiles={engine.listProjectFiles}
          onSelectProject={(pid) => void engine.setActiveChatProject(pid)}
          onPickNewProject={() => void engine.pickAndAddProject(true)}
          onSelectModel={(mid) => void engine.selectModel(mid)}
          onSelectReasoning={engine.setReasoningOverride}
          onOpenSettings={() => setSettingsOpen(true)}
          onSend={(scenario) => void engine.sendMessage(scenario)}
          onCancel={() => void engine.cancelActiveTask()}
          onWarn={(msg) => engine.raiseNotice('warn', msg)}
        />
      </main>

      {reviewOpen && (
        <ReviewDrawer
          result={activeReviewResult}
          focusPath={reviewFocusPath}
          onClose={() => setReviewOpen(false)}
          onUndo={(taskId) => void engine.undoTask(taskId)}
          onOpenLocal={(taskId, path) => void engine.handleOpenProjectFile(taskId, path)}
          onRevealFinder={(taskId, path) => void engine.handleRevealProjectFile(taskId, path)}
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
