/** 极简 macOS 顶栏：项目位置、会话标题、状态轻提示、上下文圆环与代码审查开关。 */

import type { ChatRecord, ContextUsage, ProjectRecord, TaskInfo } from '../types';
import { ContextUsagePopover } from './ContextUsagePopover';
import { IconFolder, IconReview } from './Icons';

const STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  failed: '失败',
  cancelled: '已停止',
  interrupted: '运行已中断',
};

interface HeaderProps {
  chat: ChatRecord | null;
  project: ProjectRecord | null;
  task: TaskInfo | null;
  usage?: ContextUsage;
  reviewOpen: boolean;
  onToggleReview: () => void;
}

export function Header({ chat, project, task, usage, reviewOpen, onToggleReview }: HeaderProps) {
  const showStatus = task && task.status !== 'completed';

  return (
    <header className="chat-header wails-drag">
      <div className="header-left wails-no-drag">
        <span className={`header-project ${project ? 'bound' : ''}`} title={project?.path || '当前聊天未绑定项目'}>
          <IconFolder />
          <span>{project ? project.name : '未选项目'}</span>
        </span>
        <span className="header-sep" />
        <h1 className="header-title">{chat?.title || '新聊天'}</h1>
      </div>

      <div className="header-right wails-no-drag">
        {showStatus && (
          <span className={`status-badge state-${task.status}`}>
            <i />
            {STATUS_LABELS[task.status] || task.status}
          </span>
        )}
        <ContextUsagePopover usage={usage} />
        <button
          type="button"
          className={`icon-btn ${reviewOpen ? 'active' : ''}`}
          onClick={onToggleReview}
          title="切换代码审查面板"
          aria-pressed={reviewOpen}
        >
          <IconReview />
        </button>
      </div>
    </header>
  );
}
