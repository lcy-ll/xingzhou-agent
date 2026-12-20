/** 极简 macOS 顶栏：支持双击空白处缩放铺满、折叠侧栏开关、项目位置、会话标题与 Bot 船员头像、状态轻提示、侧边提问与代码审查抽屉开关。 */

import { useState } from 'react';
import { GitPanel } from './GitPanel';
import { handleTitlebarDoubleClick } from '../bridge';
import type { ChatRecord, ProjectRecord, TaskInfo } from '../types';
import { InsightsHeaderButton } from '../features/context-insights/InsightsHeaderButton';
import { CrewAvatar } from '../features/crew-avatars/CrewAvatar';
import { CrewAvatarModal } from '../features/crew-avatars/CrewAvatarPicker';
import { TerminalHeaderButton } from '../features/terminal/TerminalHeaderButton';
import { IconBot, IconCompass, IconReview, IconSideAsk, IconSidebar } from './Icons';
import './headerExtras.css';

const STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  failed: '失败',
  cancelled: '已停止',
  interrupted: '运行已中断',
};

/** 顶部标题栏组件属性。 */
interface HeaderProps {
  onWorktree: (project: ProjectRecord) => void;
  chat: ChatRecord | null;
  project: ProjectRecord | null;
  task: TaskInfo | null;
  sidebarCollapsed: boolean;
  reviewOpen: boolean;
  sideAskOpen: boolean;
  insightsOpen: boolean;
  planMode?: boolean;
  onToggleSidebar: () => void;
  onToggleReview: () => void;
  onToggleSideAsk: () => void;
  onToggleInsights: () => void;
  botCount?: number;
  teamActive?: boolean;
  teamWaiting?: boolean;
  onOpenProjectBots?: () => void;
}

/** 应用顶部标题栏，展示当前项目与会话标题，并提供多 Bot、Git、洞察、终端及侧边抽屉入口。 */
export function Header({
  onWorktree,
  chat,
  project,
  task,
  sidebarCollapsed,
  reviewOpen,
  sideAskOpen,
  insightsOpen,
  planMode = false,
  onToggleSidebar,
  onToggleReview,
  onToggleSideAsk,
  onToggleInsights,
  botCount = 0,
  teamActive = false,
  teamWaiting = false,
  onOpenProjectBots,
}: HeaderProps) {
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const showStatus = task && task.status !== 'completed';
  const isBotChat = Boolean(chat?.botModelId);

  return (
    <>
      <header
        className={`chat-header wails-drag ${sidebarCollapsed ? 'sidebar-hidden' : ''}`}
        onDoubleClick={handleTitlebarDoubleClick}
      >
        <div className="header-left wails-no-drag">
          {sidebarCollapsed && (
            <button
              type="button"
              className="icon-btn"
              onClick={onToggleSidebar}
              title="展开侧边栏（⌘\）"
              aria-label="展开侧边栏"
            >
              <IconSidebar />
            </button>
          )}
          {isBotChat && chat && (
            <CrewAvatar
              botId={chat.id}
              size={22}
              title={`${chat.title || 'Bot'}（点击更换船员头像）`}
              onClick={() => setAvatarPickerOpen(true)}
            />
          )}
          <h1 className="header-title">{chat?.title || '新聊天'}</h1>
        </div>

        <div className="header-right wails-no-drag">
          {planMode && (
            <span className="status-badge plan-badge" title="当前任务处于仅规划模式：只分析、出方案，不修改项目文件">
              <IconCompass className="ico sm" />
              计划模式
            </span>
          )}
          {showStatus && (
            <span className={`status-badge state-${task.status}`}>
              <i />
              {STATUS_LABELS[task.status] || task.status}
            </span>
          )}
          {project && onOpenProjectBots && (
            <button
              type="button"
              className={`header-team-btn ${teamActive ? 'is-active' : ''} ${teamWaiting ? 'is-waiting' : ''}`}
              onClick={onOpenProjectBots}
              title={`打开「${project.name}」多 Bot 协作指挥台（${botCount} 个 Bot）`}
            >
              {teamActive && <i className={`step-dot ${teamWaiting ? 'st-waiting' : 'st-running'}`} />}
              <IconBot className="ico sm" />
              <span>{teamWaiting ? '待审批' : teamActive ? '协作中' : 'Bot'}</span>
              {!teamActive && botCount > 0 && <span className="header-team-count">{botCount}</span>}
            </button>
          )}
          {project && <GitPanel key={project.id} project={project} onWorktree={onWorktree}/>}
          <InsightsHeaderButton open={insightsOpen} onToggle={onToggleInsights} />
          <TerminalHeaderButton />
          <button
            type="button"
            className={`icon-btn ${sideAskOpen ? 'active' : ''}`}
            onClick={onToggleSideAsk}
            title="切换右侧「侧边提问」抽屉"
            aria-pressed={sideAskOpen}
          >
            <IconSideAsk />
          </button>
          <button
            type="button"
            className={`icon-btn ${reviewOpen ? 'active' : ''}`}
            onClick={onToggleReview}
            title="切换右侧代码审查抽屉"
            aria-pressed={reviewOpen}
          >
            <IconReview />
          </button>
        </div>
      </header>
      {avatarPickerOpen && chat && (
        <CrewAvatarModal
          botId={chat.id}
          botName={chat.title || 'Bot'}
          onClose={() => setAvatarPickerOpen(false)}
        />
      )}
    </>
  );
}
