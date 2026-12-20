/** 船员头像选择器：支持新建 Bot 内联 2×5 选择器与独立磨砂弹窗快速切换。 */

import { useEffect } from 'react';
import { IconClose } from '../../components/Icons';
import {
  CREW_AVATARS,
  getCrewAvatarInfo,
  setBotAvatarId,
  useBotAvatar,
  type CrewAvatarId,
} from './crewAvatars';
import './crewAvatars.css';

/** 内联 2×5 圆形船员头像选择器（用于新建 Bot 表单），下方展示当前选中头像的名称与定位。 */
export function CrewAvatarInlinePicker({
  value,
  onChange,
  compact = false,
}: {
  value: CrewAvatarId;
  onChange: (id: CrewAvatarId) => void;
  compact?: boolean;
}) {
  const current = getCrewAvatarInfo(value);
  return (
    <div className={`crew-inline-wrap ${compact ? 'compact' : ''}`}>
      <div className="crew-inline-picker" role="radiogroup" aria-label="选择船员头像">
        {CREW_AVATARS.map((item) => {
          const selected = item.id === value;
          return (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={`${item.name} · ${item.role}`}
              className={`crew-inline-item ${selected ? 'selected' : ''}`}
              onClick={() => onChange(item.id)}
              title={`${item.name} · ${item.role}`}
            >
              <img src={item.src} alt="" draggable={false} />
            </button>
          );
        })}
      </div>
      <small className="crew-inline-current">{current.name} · {current.role}</small>
    </div>
  );
}

/** 独立船员头像更换弹窗（点击任意 Bot 头像或右键菜单触发）。 */
export function CrewAvatarModal({
  botId,
  botName,
  onClose,
}: {
  botId: string;
  botName: string;
  onClose: () => void;
}) {
  const current = useBotAvatar(botId);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  function pick(id: CrewAvatarId) {
    setBotAvatarId(botId, id);
    onClose();
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <section
        className="crew-picker-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`为 ${botName} 选择船员头像`}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="crew-picker-head">
          <div className="crew-picker-head-left">
            <img className="crew-picker-current" src={current.src} alt={current.name} draggable={false} />
            <div>
              <h3>选择船员头像</h3>
              <small>{botName} · 当前为「{current.name}」</small>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <IconClose />
          </button>
        </header>
        <div className="crew-picker-grid">
          {CREW_AVATARS.map((item) => {
            const selected = item.id === current.id;
            return (
              <button
                key={item.id}
                type="button"
                className={`crew-picker-card ${selected ? 'selected' : ''}`}
                onClick={() => pick(item.id)}
              >
                <img src={item.src} alt={item.name} draggable={false} />
                <strong>{item.name}</strong>
                <small>{item.role}</small>
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}
