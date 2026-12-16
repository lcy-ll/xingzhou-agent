/** 顶栏「上下文洞察」开关按钮。 */

import { IconInsights } from './InsightsIcon';

interface InsightsHeaderButtonProps {
  open: boolean;
  onToggle: () => void;
}

export function InsightsHeaderButton({ open, onToggle }: InsightsHeaderButtonProps) {
  return (
    <button
      type="button"
      className={`icon-btn ${open ? 'active' : ''}`}
      onClick={onToggle}
      title="切换右侧「上下文洞察」抽屉"
      aria-pressed={open}
    >
      <IconInsights />
    </button>
  );
}
