/** 极简 macOS 顶栏：项目位置、会话标题、状态轻提示与代码审查抽屉开关。 */

import type { ChatRecord, ProjectRecord, TaskInfo } from '../types';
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
  reviewOpen: boolean;
  onToggleReview: () => void;
}

export function Header({ chat, project, task, reviewOpen, onToggleReview }: HeaderProps) {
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
  );
}
