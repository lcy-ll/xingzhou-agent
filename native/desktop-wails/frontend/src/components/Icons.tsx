/** 统一 1.6px 细线 SVG 图标集，与 macOS SF Symbols 视觉密度对齐。 */

import type { SVGProps } from 'react';
import brandIconUrl from '../assets/brand-icon.png';
import brandIconLightUrl from '../assets/brand-icon-light.png';

/** 通用 SVG 图标属性。 */
type IconProps = SVGProps<SVGSVGElement>;

// 所有线框图标共用的 20x20 SVG 容器
function BaseIcon({ children, className = 'ico', ...rest }: IconProps) {
  return (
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
      {children}
    </svg>
  );
}

// 会话、导航与常用动作图标
export const IconNewChat = (p: IconProps) => (
  <BaseIcon {...p}>
    <rect x="3.5" y="3.5" width="13" height="13" rx="3.4" />
    <path d="M10 7v6M7 10h6" />
  </BaseIcon>
);

export const IconFolder = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M2.8 6.2a1.8 1.8 0 0 1 1.8-1.8h3.4l1.5 1.8h5.9a1.8 1.8 0 0 1 1.8 1.8v6.2a1.8 1.8 0 0 1-1.8 1.8H4.6a1.8 1.8 0 0 1-1.8-1.8V6.2z" />
  </BaseIcon>
);

export const IconFolderOpen = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M2.8 14.4V6.2a1.8 1.8 0 0 1 1.8-1.8h3.3l1.5 1.8h5.2a1.6 1.6 0 0 1 1.6 1.6v.9" />
    <path d="M2.9 14.5l1.4-4.7a1.5 1.5 0 0 1 1.4-1.1h10.5a1.3 1.3 0 0 1 1.2 1.7l-1.3 4.3a1.6 1.6 0 0 1-1.5 1.1H4.4a1.5 1.5 0 0 1-1.5-1.3z" />
  </BaseIcon>
);

export const IconChat = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M4.5 4.8h11a2 2 0 0 1 2 2v5.4a2 2 0 0 1-2 2H9l-3.2 2.4v-2.4H4.5a2 2 0 0 1-2-2V6.8a2 2 0 0 1 2-2z" />
  </BaseIcon>
);

export const IconImage = (p: IconProps) => (
  <BaseIcon {...p}>
    <rect x="3" y="4" width="14" height="12" rx="2.4" />
    <circle cx="7.4" cy="8.2" r="1.2" />
    <path d="M4.2 14l3.8-3.6 2.7 2.5 2-1.8 3.1 2.9" />
  </BaseIcon>
);

export const IconSend = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M10 15.2V5M5.8 9.1L10 4.8l4.2 4.3" />
  </BaseIcon>
);

export const IconStop = (p: IconProps) => (
  <BaseIcon {...p}>
    <rect x="6" y="6" width="8" height="8" rx="1.6" fill="currentColor" stroke="none" />
  </BaseIcon>
);

export const IconReview = (p: IconProps) => (
  <BaseIcon {...p}>
    <rect x="3" y="4" width="14" height="12" rx="2.4" />
    <path d="M11.8 4v12" />
  </BaseIcon>
);

export const IconSettings = (p: IconProps) => (
  <BaseIcon {...p}>
    <circle cx="10" cy="10" r="2.6" />
    <path d="M10 3.2v1.9M10 14.9v1.9M3.2 10h1.9M14.9 10h1.9M5.2 5.2l1.3 1.3M13.5 13.5l1.3 1.3M14.8 5.2l-1.3 1.3M6.5 13.5l-1.3 1.3" />
  </BaseIcon>
);

export const IconSearch = (p: IconProps) => (
  <BaseIcon {...p}>
    <circle cx="9.2" cy="9.2" r="4.8" />
    <path d="M13 13l3.6 3.6" />
  </BaseIcon>
);

export const IconClose = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M5.8 5.8l8.4 8.4M14.2 5.8l-8.4 8.4" />
  </BaseIcon>
);

export const IconUndo = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M5.2 8.2H12a3.8 3.8 0 1 1 0 7.6H8.6" />
    <path d="M7.6 5.5L4.8 8.2l2.8 2.7" />
  </BaseIcon>
);

export const IconFile = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M6 3.5h5.4l3.6 3.6v9.4a1.2 1.2 0 0 1-1.2 1.2H6a1.2 1.2 0 0 1-1.2-1.2V4.7A1.2 1.2 0 0 1 6 3.5z" />
    <path d="M11.2 3.6v3.7h3.7" />
  </BaseIcon>
);

export const IconLink = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M8.6 11.4l2.8-2.8" />
    <path d="M7.2 8.8L5.6 10.4a2.8 2.8 0 0 0 4 4l1.6-1.6" />
    <path d="M12.8 11.2l1.6-1.6a2.8 2.8 0 0 0-4-4L8.8 7.2" />
  </BaseIcon>
);

// 设置、状态与辅助工具图标
export const IconChevronDown = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M5.8 8l4.2 4.2L14.2 8" />
  </BaseIcon>
);

export const IconEye = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M2.6 10s2.8-4.6 7.4-4.6 7.4 4.6 7.4 4.6-2.8 4.6-7.4 4.6S2.6 10 2.6 10z" />
    <circle cx="10" cy="10" r="2.1" />
  </BaseIcon>
);

export const IconEyeOff = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M3.4 3.4l13.2 13.2" />
    <path d="M8.2 5.7A7.6 7.6 0 0 1 10 5.4c4.6 0 7.4 4.6 7.4 4.6a12.8 12.8 0 0 1-2.5 2.9" />
    <path d="M11.7 14.3A7.4 7.4 0 0 1 10 14.6C5.4 14.6 2.6 10 2.6 10a13 13 0 0 1 2.9-3.2" />
  </BaseIcon>
);

export const IconSparkle = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M10 3.2l1.4 4.2 4.2 1.4-4.2 1.4-1.4 4.2-1.4-4.2-4.2-1.4 4.2-1.4z" />
  </BaseIcon>
);

export const IconCpu = (p: IconProps) => (
  <BaseIcon {...p}>
    <rect x="5.5" y="5.5" width="9" height="9" rx="2" />
    <path d="M8 3.2v2.3M12 3.2v2.3M8 14.5v2.3M12 14.5v2.3M3.2 8h2.3M3.2 12h2.3M14.5 8h2.3M14.5 12h2.3" />
  </BaseIcon>
);

export const IconGlobe = (p: IconProps) => (
  <BaseIcon {...p}>
    <circle cx="10" cy="10" r="6.8" />
    <path d="M3.4 10h13.2M10 3.2a10 10 0 0 1 0 13.6M10 3.2a10 10 0 0 0 0 13.6" />
  </BaseIcon>
);

export const IconSliders = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M4 6h12M4 10h12M4 14h12" />
    <circle cx="7.5" cy="6" r="1.5" fill="var(--panel)" />
    <circle cx="12.5" cy="10" r="1.5" fill="var(--panel)" />
    <circle cx="8.5" cy="14" r="1.5" fill="var(--panel)" />
  </BaseIcon>
);

export const IconRefresh = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M15.8 10a5.8 5.8 0 1 1-1.5-3.9" />
    <path d="M15.8 4.4v3h-3" />
  </BaseIcon>
);

export const IconCopy = (p: IconProps) => (
  <BaseIcon {...p}>
    <rect x="7" y="7" width="9" height="9" rx="1.8" />
    <path d="M5 13H4.6A1.6 1.6 0 0 1 3 11.4V4.6A1.6 1.6 0 0 1 4.6 3h6.8A1.6 1.6 0 0 1 13 4.6V5" />
  </BaseIcon>
);

export const IconPin = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M7.2 4.2h5.6l-1 4.2 2.4 2.4v1.2H5.8v-1.2l2.4-2.4-1-4.2zM10 12v4.6" />
  </BaseIcon>
);

export const IconTrash = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M4.5 6h11M8 6V4.4h4V6M6 6l.7 9.6a1.4 1.4 0 0 0 1.4 1.3h3.8a1.4 1.4 0 0 0 1.4-1.3L14 6" />
  </BaseIcon>
);

/** 行舟品牌图标（深色珠光白 / 浅色深海蓝双版本自动切换）。 */
export const IconBoat = ({ className = 'ico' }: { className?: string }) => (
  <>
    <img
      src={brandIconUrl}
      alt=""
      draggable={false}
      aria-hidden="true"
      className={`brand-icon-img brand-icon-dark ${className}`}
    />
    <img
      src={brandIconLightUrl}
      alt=""
      draggable={false}
      aria-hidden="true"
      className={`brand-icon-img brand-icon-light ${className}`}
    />
  </>
);

// 侧栏、分支、终端、抽屉与多 Bot 图标
export const IconPlus = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M10 4.5v11M4.5 10h11" />
  </BaseIcon>
);

export const IconChevronRight = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M8 5.8L12.2 10 8 14.2" />
  </BaseIcon>
);

export const IconArchive = (p: IconProps) => (
  <BaseIcon {...p}>
    <rect x="3" y="4" width="14" height="3.4" rx="1.2" />
    <path d="M4.4 7.4v7.4a1.6 1.6 0 0 0 1.6 1.6h8a1.6 1.6 0 0 0 1.6-1.6V7.4M8.2 11h3.6" />
  </BaseIcon>
);

export const IconBranch = (p: IconProps) => (
  <BaseIcon {...p}>
    <circle cx="6.2" cy="5.2" r="1.7" />
    <circle cx="6.2" cy="14.8" r="1.7" />
    <circle cx="13.8" cy="7.6" r="1.7" />
    <path d="M6.2 6.9v6.2M13.8 9.3c0 2.5-1.8 3.2-7.6 3.5" />
  </BaseIcon>
);

export const IconTarget = (p: IconProps) => (
  <BaseIcon {...p}>
    <circle cx="10" cy="10" r="6.4" />
    <circle cx="10" cy="10" r="3.1" />
    <circle cx="10" cy="10" r="0.9" fill="currentColor" stroke="none" />
  </BaseIcon>
);

export const IconCompass = (p: IconProps) => (
  <BaseIcon {...p}>
    <circle cx="10" cy="10" r="6.8" />
    <polygon points="12.6,7.4 11.1,11.1 7.4,12.6 8.9,8.9" />
  </BaseIcon>
);

export const IconDownload = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M10 4v8.2M6.8 9.4L10 12.6l3.2-3.2M4 15.2h12" />
  </BaseIcon>
);

export const IconTerminal = (p: IconProps) => (
  <BaseIcon {...p}>
    <rect x="3" y="4.2" width="14" height="11.6" rx="2.2" />
    <path d="M6.4 8.2L9 10.2l-2.6 2M10.8 12.2h3" />
  </BaseIcon>
);

export const IconEdit = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M12.8 4.4l2.8 2.8-8.2 8.2-3.2.6.6-3.2 8-8.4z" />
  </BaseIcon>
);

export const IconExternal = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M11 4.2h4.8V9M15.6 4.4L9.4 10.6M13.6 12v2.4a1.4 1.4 0 0 1-1.4 1.4H5.6a1.4 1.4 0 0 1-1.4-1.4V7.8a1.4 1.4 0 0 1 1.4-1.4H8" />
  </BaseIcon>
);

export const IconLightbulb = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M7.6 14.2h4.8M8.3 16.4h3.4M6.4 11.4A4.6 4.6 0 1 1 13.6 11.4c-.7.8-1.2 1.6-1.3 2.8H7.7c-.1-1.2-.6-2-1.3-2.8z" />
  </BaseIcon>
);

export const IconShield = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M10 3.2l5.8 2.2v4.3c0 3.7-2.4 6.2-5.8 7.3-3.4-1.1-5.8-3.6-5.8-7.3V5.4L10 3.2z" />
    <path d="M7.6 10.2l1.7 1.7 3.3-3.5" />
  </BaseIcon>
);

export const IconShieldAlert = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M10 3.2l5.8 2.2v4.3c0 3.7-2.4 6.2-5.8 7.3-3.4-1.1-5.8-3.6-5.8-7.3V5.4L10 3.2z" />
    <path d="M10 7.2v3.4" />
    <circle cx="10" cy="13.2" r="0.7" fill="currentColor" stroke="none" />
  </BaseIcon>
);

export const IconQuote = (p: IconProps) => (
  <BaseIcon {...p}>
    <path d="M4.2 6.8h4.2v4.4L6.2 14M11.6 6.8h4.2v4.4L13.6 14" />
  </BaseIcon>
);


export const IconSideAsk = (p: IconProps) => (
  <BaseIcon {...p}>
    <rect x="3" y="4" width="14" height="12" rx="2.4" />
    <path d="M10.5 4v12M13 8.2h2.2M13 11.4h1.6" />
  </BaseIcon>
);

export const IconSidebar = (p: IconProps) => (
  <BaseIcon {...p}>
    <rect x="3" y="4" width="14" height="12" rx="2.4" />
    <path d="M8.2 4v12" />
  </BaseIcon>
);

export const IconBot = (p: IconProps) => (
  <BaseIcon {...p}>
    <rect x="3.6" y="6.4" width="12.8" height="9.4" rx="3.2" />
    <path d="M10 6.4V3.6" />
    <circle cx="10" cy="3.2" r="0.8" fill="currentColor" stroke="none" />
    <path d="M7.6 10.4v1.4M12.4 10.4v1.4" />
  </BaseIcon>
);

export const IconGroup = (p: IconProps) => (
  <BaseIcon {...p}>
    <circle cx="7.2" cy="7" r="2.2" />
    <circle cx="13.4" cy="7.8" r="1.8" />
    <path d="M3.2 15.4c.4-2.3 1.9-3.6 4-3.6s3.6 1.3 4 3.6" />
    <path d="M12.2 11.9c1.8.1 3.1 1.2 3.5 3.2" />
  </BaseIcon>
);
