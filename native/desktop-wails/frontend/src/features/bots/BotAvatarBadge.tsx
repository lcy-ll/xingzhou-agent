/** 统一 Bot 头像渲染组件：支持 12 种预设（10 船员 + 2 几何图形）、monogram 字母头像与自定义上传图片。 */

import { getPresetSrc, MONOGRAM_PALETTES } from './botPresets';
import type { BotAvatar } from './types';

interface Props {
  avatar?: BotAvatar;
  name?: string;
  size?: number;
  className?: string;
  title?: string;
}

export function BotAvatarBadge({ avatar, name = 'B', size = 24, className = '', title }: Props) {
  const style = {
    width: `${size}px`,
    height: `${size}px`,
    fontSize: `${Math.max(10, Math.round(size * 0.44))}px`,
  };

  if (avatar?.kind === 'upload' && avatar.dataUrl) {
    return (
      <span className={`xz-bot-avatar ${className}`} style={style} title={title || name}>
        <img src={avatar.dataUrl} alt={name} draggable={false} />
      </span>
    );
  }

  if (avatar?.kind === 'monogram') {
    const palette =
      MONOGRAM_PALETTES.find((p) => p.colorValue === avatar.color || p.id === avatar.color) || MONOGRAM_PALETTES[0];
    const ch = (avatar.text || name || 'B').trim().slice(0, 1).toUpperCase();
    return (
      <span
        className={`xz-bot-avatar ${className}`}
        style={{ ...style, background: palette.bgVar }}
        title={title || name}
      >
        {ch}
      </span>
    );
  }

  const presetId = avatar?.presetId || 'captain';
  if (presetId === 'geo-compass' || presetId === 'geo-anchor') {
    return (
      <span className={`xz-bot-avatar is-geo ${className}`} style={style} title={title || name}>
        <svg viewBox="0 0 20 20" width={Math.round(size * 0.65)} height={Math.round(size * 0.65)} fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {presetId === 'geo-compass' ? (
            <>
              <circle cx="10" cy="10" r="6.8" />
              <polygon points="12.6,7.4 11.1,11.1 7.4,12.6 8.9,8.9" />
            </>
          ) : (
            <>
              <circle cx="10" cy="5.2" r="1.8" />
              <path d="M10 7v8.2M6.8 9.2h6.4M4.8 11.5c0 2.9 2.3 4.8 5.2 4.8s5.2-1.9 5.2-4.8" />
            </>
          )}
        </svg>
      </span>
    );
  }

  const src = getPresetSrc(presetId) || getPresetSrc('captain');
  return (
    <span className={`xz-bot-avatar ${className}`} style={style} title={title || name}>
      {src ? <img src={src} alt={name} draggable={false} /> : (name || 'B').slice(0, 1)}
    </span>
  );
}
