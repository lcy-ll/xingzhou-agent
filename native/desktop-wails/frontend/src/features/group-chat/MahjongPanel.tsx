/** 行舟麻将面板：在未绑定项目的群聊里以内嵌独立页（/mahjong/index.html）打开四川麻将·血战到底，你对战三位 AI。 */

import { useEffect } from 'react';
import { IconClose } from '../../components/Icons';
import type { GroupMember } from './types';
import './mahjong.css';

interface Props {
  groupName: string;
  members: GroupMember[];
  onClose: () => void;
}

/** 群成员不足 3 名时补齐的默认 AI 对手名。 */
const DEFAULT_OPPONENTS = ['船长', '导航员', '工程师'];

/** 取群成员名称作为三位 AI 对手：最多 3 名，不足用默认对手名补齐。 */
export function mahjongOpponents(members: GroupMember[]): string[] {
  const names = (members || [])
    .map((member) => (member.name || '').trim())
    .filter(Boolean)
    .slice(0, 3);
  for (const fallback of DEFAULT_OPPONENTS) {
    if (names.length >= 3) break;
    names.push(fallback);
  }
  return names;
}

/** 行舟麻将内嵌面板组件。 */
export function MahjongPanel({ groupName, members, onClose }: Props) {
  const opponents = mahjongOpponents(members);
  const src = `/mahjong/index.html?embed=1&opponents=${encodeURIComponent(JSON.stringify(opponents))}`;

  // Esc 关闭面板（焦点在 iframe 内时由麻将页优先处理自己的弹窗）。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="mj-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`行舟麻将 · ${groupName}`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="mj-panel">
        <header className="mj-head">
          <div className="mj-head-title">
            <span className="mj-logo">麻将</span>
            <span className="mj-sub">四川麻将 · 血战到底</span>
            <span className="mj-group-chip" title={groupName}>{groupName}</span>
          </div>
          <div className="mj-head-actions">
            <span className="mj-opponents" title={`本局对手：${opponents.join('、')}`}>
              你 vs {opponents.join('、')}
            </span>
            <button type="button" className="mj-close" onClick={onClose} title="关闭" aria-label="关闭">
              <IconClose />
            </button>
          </div>
        </header>
        <iframe key={src} className="mj-frame" src={src} title="行舟麻将" allow="autoplay" />
      </div>
    </div>
  );
}
