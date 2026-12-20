/** 船员小动物透明头像渲染组件，支持纯展示或点击打开更换头像弹窗。 */

import type { CSSProperties, MouseEvent } from 'react';
import { getCrewAvatarInfo, useBotAvatar, type CrewAvatarId } from './crewAvatars';
import './crewAvatars.css';

interface CrewAvatarProps {
  botId?: string | null;
  avatarId?: CrewAvatarId;
  size?: number;
  className?: string;
  style?: CSSProperties;
  title?: string;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
}

/** 渲染透明背景小动物船员头像。 */
export function CrewAvatar({
  botId,
  avatarId,
  size = 24,
  className = '',
  style,
  title,
  onClick,
}: CrewAvatarProps) {
  const fromBot = useBotAvatar(botId);
  const info = avatarId ? getCrewAvatarInfo(avatarId) : fromBot;
  const dim = { width: `${size}px`, height: `${size}px`, ...style };

  if (onClick) {
    return (
      <button
        type="button"
        className={`crew-avatar-btn ${className}`}
        style={dim}
        title={title || `${info.name}（点击更换头像）`}
        aria-label={title || `更换头像（当前：${info.name}）`}
        onClick={onClick}
      >
        <img className="crew-avatar-img" src={info.src} alt={info.name} draggable={false} />
      </button>
    );
  }

  return (
    <span
      className={`crew-avatar ${className}`}
      style={dim}
      title={title || info.name}
    >
      <img className="crew-avatar-img" src={info.src} alt={info.name} draggable={false} />
    </span>
  );
}
