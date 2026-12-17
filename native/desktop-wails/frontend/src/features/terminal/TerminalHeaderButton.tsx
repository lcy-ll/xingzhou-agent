/** 顶栏「终端」开关按钮：通过自定义事件与底部终端面板通信，避免额外 prop 穿透。 */

import { useEffect, useState } from 'react';
import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement>;

const IconTerminal = ({ className = 'ico', ...rest }: IconProps) => (
  <svg
    viewBox="0 0 20 20"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.6}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
    {...rest}
  >
    <rect x="2.8" y="3.6" width="14.4" height="12.8" rx="2.4" />
    <path d="M6 8l2.4 2L6 12M10.4 12h3.6" />
  </svg>
);

/** 顶栏终端图标按钮，监听并派发自定义事件以切换底部终端展开状态。 */
export function TerminalHeaderButton() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onState = (event: Event) => {
      const detail = (event as CustomEvent<{ open?: boolean }>).detail;
      setOpen(Boolean(detail?.open));
    };
    window.addEventListener('xz:terminal-state', onState);
    window.dispatchEvent(new CustomEvent('xz:terminal-query'));
    return () => window.removeEventListener('xz:terminal-state', onState);
  }, []);

  return (
    <button
      type="button"
      className={`icon-btn ${open ? 'active' : ''}`}
      onClick={() => window.dispatchEvent(new Event('xz:toggle-terminal'))}
      title="切换底部终端（⌘J）"
      aria-pressed={open}
    >
      <IconTerminal />
    </button>
  );
}
