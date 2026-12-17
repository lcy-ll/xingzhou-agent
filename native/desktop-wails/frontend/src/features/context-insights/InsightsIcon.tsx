/** 上下文洞察入口图标：三根柱状条。 */

import type { SVGProps } from 'react';

/** 图标 SVG 属性。 */
type IconProps = SVGProps<SVGSVGElement>;

/** 渲染三柱状“上下文洞察”入口图标。 */
export const IconInsights = ({ className = 'ico', ...rest }: IconProps) => (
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
    <path d="M3 16.8h14" />
    <rect x="4.2" y="11.2" width="2.6" height="5.6" rx="0.8" fill="currentColor" stroke="none" />
    <rect x="8.7" y="7.6" width="2.6" height="9.2" rx="0.8" fill="currentColor" stroke="none" />
    <rect x="13.2" y="4.2" width="2.6" height="12.6" rx="0.8" fill="currentColor" stroke="none" />
  </svg>
);
