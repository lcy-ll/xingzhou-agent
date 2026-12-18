/** 右侧统一工作台：左侧竖向图标栏 + 右侧当前标签内容，聚合改动、文件、产物、Git、终端、提问、洞察与画面预览。 */

import type { ComponentType, ReactNode } from 'react';
import {
  IconBranch,
  IconClose,
  IconEye,
  IconFolderOpen,
  IconReview,
  IconSideAsk,
  IconSparkle,
  IconTerminal,
} from '../../components/Icons';
import { IconInsights } from '../context-insights/InsightsIcon';
import './workbench.css';

/** 工作台可用标签页。 */
export type WorkbenchTab =
  | 'changes'
  | 'files'
  | 'artifacts'
  | 'git'
  | 'terminal'
  | 'ask'
  | 'insights'
  | 'preview';

interface TabDef {
  id: WorkbenchTab;
  label: string;
  title: string;
  icon: ComponentType<{ className?: string }>;
}

const TABS: TabDef[] = [
  { id: 'changes', label: '改动', title: '查看本轮与历史文件改动（撤销、行内批注、命令日志）', icon: IconReview },
  { id: 'files', label: '文件', title: '浏览项目文件树并打开内置编辑器', icon: IconFolderOpen },
  { id: 'artifacts', label: '产物', title: '查看任务生成的网页、文档、表格、图片等产物', icon: IconSparkle },
  { id: 'git', label: 'Git', title: '分支、暂存、提交与工作树', icon: IconBranch },
  { id: 'terminal', label: '终端', title: '内置终端（⌘J 切换）', icon: IconTerminal },
  { id: 'ask', label: '提问', title: '针对划词片段的独立侧边提问', icon: IconSideAsk },
  { id: 'insights', label: '洞察', title: '上下文用量、耗时与活动时间线', icon: IconInsights },
  { id: 'preview', label: '画面', title: '电脑操控实时画面（浏览器/桌面预览）', icon: IconEye },
];

interface WorkbenchProps {
  tab: WorkbenchTab;
  onSelectTab: (tab: WorkbenchTab) => void;
  onClose: () => void;
  /** 各标签的可选徽标（数字或文本）。 */
  badges?: Partial<Record<WorkbenchTab, number | string>>;
  /** 工作台关闭时只隐藏 DOM，保留终端等子状态。 */
  hidden?: boolean;
  children: ReactNode;
}

/** 右侧统一工作台容器；子内容由外层按当前标签渲染，切页不丢失外部状态。 */
export function Workbench({ tab, onSelectTab, onClose, badges, hidden = false, children }: WorkbenchProps) {
  return (
    <aside className={`workbench ${hidden ? 'is-closed' : ''}`} aria-label="右侧工作台" hidden={hidden}>
      <nav className="workbench-rail" aria-label="工作台标签">
        <div className="workbench-rail-tabs">
          {TABS.map((item) => {
            const Icon = item.icon;
            const badge = badges?.[item.id];
            const active = item.id === tab;
            return (
              <button
                key={item.id}
                type="button"
                className={`workbench-tab ${active ? 'active' : ''}`}
                title={item.title}
                aria-label={item.label}
                aria-pressed={active}
                onClick={() => onSelectTab(item.id)}
              >
                <span className="workbench-tab-icon">
                  <Icon className="ico sm" />
                  {badge !== undefined && badge !== 0 && badge !== '' && (
                    <em className="workbench-tab-badge">{badge}</em>
                  )}
                </span>
                <span className="workbench-tab-label">{item.label}</span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="workbench-rail-close icon-btn sm"
          onClick={onClose}
          title="关闭右侧工作台"
          aria-label="关闭右侧工作台"
        >
          <IconClose className="ico sm" />
        </button>
      </nav>
      <div className="workbench-content" data-tab={tab}>
        {children}
      </div>
    </aside>
  );
}
