/** 行舟麻将面板：在未绑定项目的群聊里以内嵌独立页（/mahjong/index.html）打开四川麻将·血战到底，你对战三位 AI。 */

import { useCallback, useEffect, useRef, useState } from 'react';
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
  const picked = (members || [])
    .map((member) => (member.name || '').trim())
    .filter(Boolean)
    .slice(0, 3);
  for (const fallback of DEFAULT_OPPONENTS) {
    if (picked.length >= 3) break;
    picked.push(fallback);
  }
  return picked;
}

interface FrameState {
  speed: 'normal' | 'fast';
  sound: boolean;
}

/** 行舟麻将内嵌面板组件：顶栏承载节奏 / 音效 / 规则 / 重开本局，通过 postMessage 控制内嵌麻将页。 */
export function MahjongPanel({ groupName, members, onClose }: Props) {
  const opponents = mahjongOpponents(members);
  const src = `/mahjong/index.html?embed=1&opponents=${encodeURIComponent(JSON.stringify(opponents))}`;
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [frameState, setFrameState] = useState<FrameState>({ speed: 'normal', sound: true });

  const sendCmd = useCallback((cmd: string) => {
    frameRef.current?.contentWindow?.postMessage({ type: 'mj-cmd', cmd }, '*');
  }, []);

  // 接收麻将内嵌页回传的节奏 / 音效状态，用于刷新面板顶栏按钮文字。
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      const data = event.data as { type?: string; speed?: string; sound?: boolean } | null;
      if (!data || data.type !== 'mj-state') return;
      setFrameState({ speed: data.speed === 'fast' ? 'fast' : 'normal', sound: data.sound !== false });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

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
            <div className="mj-controls">
              <button
                type="button"
                className="mj-tbtn"
                onClick={() => sendCmd('toggle-speed')}
                title="切换电脑玩家行动节奏"
              >
                节奏 · {frameState.speed === 'fast' ? '快速' : '正常'}
              </button>
              <button
                type="button"
                className={`mj-tbtn${frameState.sound ? '' : ' off'}`}
                onClick={() => sendCmd('toggle-sound')}
                title="开关音效"
              >
                音效 · {frameState.sound ? '开' : '关'}
              </button>
              <button type="button" className="mj-tbtn" onClick={() => sendCmd('rules')}>
                规则
              </button>
              <button
                type="button"
                className="mj-tbtn"
                onClick={() => sendCmd('restart')}
                title="放弃当前这局重新发牌，本局分数回滚"
              >
                重开本局
              </button>
            </div>
            <button type="button" className="mj-close" onClick={onClose} title="关闭" aria-label="关闭">
              <IconClose />
            </button>
          </div>
        </header>
        <iframe
          ref={frameRef}
          key={src}
          className="mj-frame"
          src={src}
          title="行舟麻将"
          allow="autoplay"
          onLoad={() => sendCmd('query-state')}
        />
      </div>
    </div>
  );
}
