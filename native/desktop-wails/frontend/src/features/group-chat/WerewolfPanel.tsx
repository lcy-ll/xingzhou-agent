/** 群聊 AI 狼人杀面板：从群聊右上角按钮打开，全部 Bot 自动轮流行动，旁观者以上帝视角观看并进行赛后复盘。 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { IconClose } from '../../components/Icons';
import type { GroupMember } from './types';
import { getWerewolf, startWerewolf, stopWerewolf, type WerewolfGame, type WerewolfLine } from './werewolf';
import './werewolf.css';

interface Props {
  groupId: string;
  groupName: string;
  projectId: string | null;
  members: GroupMember[];
  onClose: () => void;
}

const KIND_LABEL: Record<string, string> = {
  narration: '旁白',
  action: '行动',
  speech: '发言',
  vote: '投票',
  result: '结果',
  thought: '内心',
};

/** 按座位数的角色配置预览（与引擎 werewolf.RolesForSeats 一致的展示文案，发牌结果以引擎为准）。 */
const ROLE_PREVIEW: Record<number, string> = {
  4: '1 狼人 · 预言家 · 2 平民',
  5: '1 狼人 · 预言家 · 女巫 · 2 平民',
  6: '2 狼人 · 预言家 · 女巫 · 2 平民',
  7: '2 狼人 · 预言家 · 女巫 · 猎人 · 2 平民',
  8: '2 狼人 · 预言家 · 女巫 · 猎人 · 3 平民',
};

function kindLabel(kind: string): string {
  return KIND_LABEL[kind] || kind;
}

/** 座位头像：用 Bot 名称首字符渲染圆形头像，不依赖船员头像模块，保证面板独立可用。 */
function SeatAvatar({ name }: { name: string }) {
  const initial = Array.from((name || '?').trim())[0] || '?';
  return <span className="ww-avatar" aria-hidden="true">{initial.toUpperCase()}</span>;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function lineSpeaker(line: WerewolfLine): string {
  if (!line.name) return '';
  if (line.kind === 'speech') return `${line.name} 发言`;
  if (line.kind === 'thought') return `${line.name} 的内心`;
  return line.name;
}

/** 狼人杀观战面板组件。 */
export function WerewolfPanel({ groupId, groupName, projectId, members, onClose }: Props) {
  const [game, setGame] = useState<WerewolfGame | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showThoughts, setShowThoughts] = useState(false);
  const feedRef = useRef<HTMLDivElement | null>(null);

  // 首次加载与运行中轮询对局快照（本地 IPC，间隔 1 秒）。
  useEffect(() => {
    let cancelled = false;
    const load = async (silent: boolean) => {
      try {
        const res = await getWerewolf(groupId);
        if (cancelled) return;
        setGame(res);
        setLoaded(true);
        if (!silent) setError('');
      } catch (err) {
        if (cancelled) return;
        if (!silent) setError(errorText(err));
        setLoaded(true);
      }
    };
    void load(false);
    const timer = window.setInterval(() => void load(true), 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [groupId]);

  // Esc 关闭面板。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // 对局结束或中断后默认展示复盘用的内心独白。
  useEffect(() => {
    if (game && game.status !== 'running') setShowThoughts(true);
  }, [game?.status]);

  const displayLines = useMemo(
    () => (game ? game.lines.filter((line) => showThoughts || line.kind !== 'thought') : []),
    [game, showThoughts],
  );

  const lastLine = useMemo(() => {
    if (!game) return null;
    for (let i = game.lines.length - 1; i >= 0; i--) {
      if (game.lines[i].kind !== 'thought') return game.lines[i];
    }
    return null;
  }, [game]);

  // 时间线有新内容时滚动到底部。
  useEffect(() => {
    const node = feedRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [displayLines.length, game?.updatedAt]);

  const handleStart = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await startWerewolf(groupId);
      setShowThoughts(false);
      setGame(res);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await stopWerewolf(groupId);
      setGame(res);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const count = members.length;
  const validSeats = count >= 4 && count <= 8;
  const running = game?.status === 'running';

  return (
    <div
      className="ww-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`狼人杀 · ${groupName}`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="ww-panel">
        <header className="ww-head">
          <div className="ww-head-title">
            <span className="ww-logo">狼人杀</span>
            <span className="ww-group-chip">{groupName}</span>
          </div>
          <div className="ww-head-actions">
            {running ? (
              <button type="button" className="btn-outline sm" onClick={() => void handleStop()} disabled={busy}>
                停止对局
              </button>
            ) : game ? (
              <button
                type="button"
                className="btn-outline sm"
                onClick={() => void handleStart()}
                disabled={busy || !validSeats || projectId !== null}
              >
                {busy ? '开局中…' : '再来一局'}
              </button>
            ) : null}
            <button type="button" className="ww-close" onClick={onClose} title="关闭" aria-label="关闭">
              <IconClose />
            </button>
          </div>
        </header>
        {error ? <div className="ww-banner-error">{error}</div> : null}
        {!loaded ? (
          <div className="ww-loading">正在读取对局…</div>
        ) : !game ? (
          <div className="ww-lobby">
            <div className="ww-lobby-title">让群里 {count} 个 Bot 自己玩一局狼人杀</div>
            <p className="ww-lobby-desc">
              引擎担任裁判并按人数自动发牌，Bot 依次在夜晚行动、白天发言与投票；你以上帝视角全程观战，结束后可看复盘。
            </p>
            {projectId !== null ? <div className="ww-notice">当前群聊绑定了项目，狼人杀仅支持未绑定项目的群聊。</div> : null}
            {!validSeats ? (
              <div className="ww-notice">需要 4–8 名群成员才能开局，当前 {count} 名，请先在「管理成员」里调整成员。</div>
            ) : (
              <div className="ww-role-preview">本局配置：{ROLE_PREVIEW[count]}</div>
            )}
            <div className="ww-lobby-seats">
              {members.map((member, idx) => (
                <div className="ww-lobby-seat" key={member.botId}>
                  <span className="ww-lobby-seat-no">{idx + 1}</span>
                  <SeatAvatar name={member.name} />
                  <span className="ww-lobby-seat-name">{member.name}</span>
                </div>
              ))}
            </div>
            <button
              type="button"
              className="ww-start-btn"
              onClick={() => void handleStart()}
              disabled={busy || !validSeats || projectId !== null}
            >
              {busy ? '正在开局…' : '开始对局'}
            </button>
          </div>
        ) : (
          <div className={`ww-stage ${game.night ? 'is-night' : 'is-day'}`} data-status={game.status}>
            <div className="ww-stage-top">
              <span className={`ww-phase ${running ? 'is-live' : ''}`}>{game.phaseLabel}</span>
              {game.winnerLabel ? <span className="ww-winner">{game.winnerLabel}</span> : null}
              {running && game.waiting && game.activeSeat ? (
                <span className="ww-thinking">
                  {game.activeSeat} 号回应中
                  <span className="ww-dots" aria-hidden="true"><i /><i /><i /></span>
                </span>
              ) : null}
              <label className="ww-thought-toggle">
                <input type="checkbox" checked={showThoughts} onChange={(event) => setShowThoughts(event.target.checked)} /> 显示内心独白
              </label>
            </div>
            <div className="ww-board">
              <div className="ww-seats" aria-label="座位表">
                {game.seats.map((seat) => (
                  <div
                    key={seat.seat}
                    className={`ww-seat role-${seat.role} ${seat.alive ? '' : 'is-dead'} ${game.activeSeat === seat.seat ? 'is-active' : ''}`}
                  >
                    <SeatAvatar name={seat.name} />
                    <div className="ww-seat-meta">
                      <span className="ww-seat-name">{seat.seat} 号 · {seat.name}</span>
                      <span className="ww-role-tag">{seat.roleLabel}</span>
                    </div>
                    {!seat.alive ? <span className="ww-out-tag">出局</span> : null}
                  </div>
                ))}
              </div>
              <div className="ww-stage-main">
                <div className="ww-subtitle" aria-live="polite">
                  {lastLine ? (
                    <div key={lastLine.seq} className={`ww-subtitle-line kind-${lastLine.kind}`}>
                      {lineSpeaker(lastLine) ? <span className="ww-subtitle-name">{lineSpeaker(lastLine)}</span> : null}
                      <span className="ww-subtitle-text">{lastLine.text}</span>
                    </div>
                  ) : (
                    <div className="ww-subtitle-line"><span className="ww-subtitle-text">等待开局…</span></div>
                  )}
                </div>
                <div className="ww-feed" ref={feedRef} aria-label="对局时间线">
                  {displayLines.map((line) => (
                    <div key={line.seq} className={`ww-line kind-${line.kind} ${line.public ? '' : 'is-private'}`}>
                      <span className="ww-line-kind">{kindLabel(line.kind)}</span>
                      <span className="ww-line-text">{line.text}</span>
                    </div>
                  ))}
                  {running && game.waiting ? (
                    <div className="ww-waiting-line">
                      <span className="ww-dots" aria-hidden="true"><i /><i /><i /></span>
                      {game.activeSeat ? `${game.activeSeat} 号正在思考…` : '正在思考…'}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
            {game.status === 'finished' ? (
              <div className="ww-result-note">对局已结束。内心独白来自每回合的私有推理草稿，结算后展示；可在右上角点「再来一局」重新发牌。</div>
            ) : null}
            {game.status === 'failed' && game.error ? (
              <div className="ww-result-note ww-result-failed">对局中断：{game.error}。可在右上角点「再来一局」重新开始。</div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
