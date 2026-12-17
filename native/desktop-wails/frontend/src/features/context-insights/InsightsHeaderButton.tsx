/** 顶栏「上下文洞察」开关按钮。 */

import { IconInsights } from './InsightsIcon';

/** 顶栏洞察按钮属性。 */
interface InsightsHeaderButtonProps {
  open: boolean;
  onToggle: () => void;
}

/** 顶部栏用于展开或收起上下文洞察抽屉的图标按钮。 */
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
