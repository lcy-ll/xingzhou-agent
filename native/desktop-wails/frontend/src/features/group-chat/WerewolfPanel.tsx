/** 群聊 AI 狼人杀面板：仿手机狼人杀的圆桌座位与发言记录布局，全部 Bot 自动轮流行动，旁观者上帝视角观战与复盘。 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { IconClose } from '../../components/Icons';
import { CrewAvatar } from '../crew-avatars/CrewAvatar';
import { CrewAvatarModal } from '../crew-avatars/CrewAvatarPicker';
import type { GroupMember } from './types';
import {
  WEREWOLF_ROLE_LABEL,
  getWerewolf,
  startWerewolf,
  stopWerewolf,
  type WerewolfGame,
  type WerewolfLine,
  type WerewolfSeat,
} from './werewolf';
import './werewolf.css';

interface Props {
  groupId: string;
  groupName: string;
  projectId: string | null;
  members: GroupMember[];
  /** 关闭本面板并打开群聊的「管理成员」弹窗，用于在开局前增减 Bot。 */
  onEditMembers?: () => void;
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

const ACTION_LABEL: Record<string, string> = {
  speech: '发言中',
  vote: '投票中',
  night_wolves: '行动中',
  night_seer: '查验中',
  night_witch: '行动中',
  hunter: '开枪中',
};

/** 按座位数的角色配置预览（与引擎 werewolf.RolesForSeats 一致的展示文案，发牌结果以引擎为准）。 */
const ROLE_PREVIEW: Record<number, string> = {
  4: '1 狼人 · 预言家 · 2 平民',
  5: '1 狼人 · 预言家 · 女巫 · 2 平民',
  6: '2 狼人 · 预言家 · 女巫 · 2 平民',
  7: '2 狼人 · 预言家 · 女巫 · 猎人 · 2 平民',
  8: '3 狼人 · 预言家 · 女巫 · 3 平民',
  9: '3 狼人 · 预言家 · 女巫 · 猎人 · 3 平民',
};

function kindLabel(kind: string): string {
  return KIND_LABEL[kind] || kind;
}

function actionLabel(phase: string): string {
  return ACTION_LABEL[phase] || '行动中';
}

function seatColorClass(seat: number): string {
  return `seat-c${((seat - 1) % 6) + 1}`;
}

function roleLabelOf(line: WerewolfLine): string {
  return WEREWOLF_ROLE_LABEL[line.role || ''] || '';
}

/** 发言用时（秒）：优先用引擎实测时长，旧数据缺失时按字数估算，至少 3 秒。 */
function speechSeconds(line: WerewolfLine): number {
  if (line.durationMs && line.durationMs > 0) return Math.max(1, Math.round(line.durationMs / 1000));
  return Math.max(3, Math.round(Array.from(line.text || '').length / 4));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 狼人杀观战面板组件。 */
export function WerewolfPanel({ groupId, groupName, projectId, members, onEditMembers, onClose }: Props) {
  const [game, setGame] = useState<WerewolfGame | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showThoughts, setShowThoughts] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [avatarTarget, setAvatarTarget] = useState<{ id: string; name: string } | null>(null);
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

  // Esc 关闭面板（头像选择弹窗打开时让弹窗优先处理）。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !avatarTarget) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, avatarTarget]);

  // 对局结束或中断后默认展示复盘用的内心独白。
  useEffect(() => {
    if (game && game.status !== 'running') setShowThoughts(true);
  }, [game?.status]);

  // 当前等待回复的座位切换时重置并累计「发言中…… N 秒」计时。
  useEffect(() => {
    setElapsed(0);
    if (!game || game.status !== 'running' || !game.waiting || !game.activeSeat) return;
    const started = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 400);
    return () => window.clearInterval(timer);
  }, [game?.status, game?.waiting, game?.activeSeat, game?.phase]);

  const displayLines = useMemo(
    () => (game ? game.lines.filter((line) => showThoughts || line.kind !== 'thought') : []),
    [game, showThoughts],
  );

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
  const validSeats = count >= 4 && count <= 9;
  const running = game?.status === 'running';
  const activeSeat = game?.seats.find((seat) => seat.seat === game.activeSeat) || null;

  // 按座位号找到对应 Bot 的 ID，用来展示该 Bot 自己的船员头像。
  const botIdOfSeat = (seatNo?: number): string => {
    if (!game || !seatNo) return '';
    return game.seats.find((item) => item.seat === seatNo)?.botId || '';
  };

  // 单个座位：圆形头像框（Bot 自己的船员头像，点击可更换）+ 座位号角标 + 角色标签；当前行动座位叠加发光与麦克风。
  const renderSeat = (seat: WerewolfSeat) => {
    const active = running && game?.activeSeat === seat.seat;
    return (
      <div
        key={seat.seat}
        className={`ww-seat ${seatColorClass(seat.seat)} ${seat.alive ? '' : 'is-dead'} ${active ? 'is-active' : ''}`}
        title={`${seat.seat} 号 ${seat.name} · ${seat.roleLabel}`}
      >
        <div className="ww-avatar-ring">
          <CrewAvatar
            botId={seat.botId}
            size={54}
            className="ww-seat-avatar"
            title={`${seat.name}（点击更换头像）`}
            onClick={() => setAvatarTarget({ id: seat.botId, name: seat.name })}
          />
          {active ? (
            <span className="ww-mic-badge" aria-label="正在发言">
              <svg width="18" height="24" viewBox="0 0 18 24" fill="none" aria-hidden="true">
                <rect x="5" y="1" width="8" height="13" rx="4" fill="currentColor" />
                <path d="M2 10a7 7 0 0 0 14 0" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                <path d="M9 17v4M5 21h8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
            </span>
          ) : null}
          {!seat.alive ? <span className="ww-dead-mask">出局</span> : null}
        </div>
        <div className="ww-seat-no">{seat.seat}</div>
        <div className="ww-seat-tags">
          <span className="ww-role-tag">{seat.roleLabel}</span>
          <span className="ww-seat-name">{seat.name}</span>
        </div>
      </div>
    );
  };

  // 发言用彩色气泡卡片呈现，其余系统事件用紧凑行呈现。
  const renderLine = (line: WerewolfLine) => {
    if (line.kind === 'speech' && line.seat) {
      const speakerBotId = botIdOfSeat(line.seat);
      return (
        <div key={line.seq} className={`ww-chat-item ww-speech-card ${seatColorClass(line.seat)}`}>
          <div className="ww-bubble-head">
            {speakerBotId ? (
              <CrewAvatar
                botId={speakerBotId}
                size={22}
                className="ww-bubble-avatar"
                title={`${line.name || ''}（点击更换头像）`}
                onClick={() => setAvatarTarget({ id: speakerBotId, name: line.name || '' })}
              />
            ) : null}
            <span className="ww-no">{line.seat}</span>
            <span className="ww-who">{line.name}</span>
            {roleLabelOf(line) ? <span className="ww-role-mini">{roleLabelOf(line)}</span> : null}
          </div>
          <div className="ww-bubble">
            <span className="ww-bubble-text">{line.text}</span>
            <span className="ww-duration">发言结束，用时 {speechSeconds(line)} 秒。</span>
          </div>
        </div>
      );
    }
    return (
      <div key={line.seq} className={`ww-chat-item kind-${line.kind} ${line.public ? '' : 'is-private'}`}>
        <span className="ww-line-kind">{kindLabel(line.kind)}</span>
        <span className="ww-line-text">{line.text}</span>
      </div>
    );
  };

  const half = game ? Math.ceil(game.seats.length / 2) : 0;
  const leftSeats = game ? game.seats.slice(0, half) : [];
  const rightSeats = game ? game.seats.slice(half) : [];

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
            {game && !running && onEditMembers ? (
              <button type="button" className="btn-outline sm" onClick={onEditMembers} disabled={busy}>
                调整成员
              </button>
            ) : null}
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
              <div className="ww-notice">
                需要 4–9 名群成员才能开局，当前 {count} 名{onEditMembers ? '，点下方「调整成员」增减 Bot。' : '，请先在「管理成员」里调整成员。'}
              </div>
            ) : (
              <div className="ww-role-preview">本局配置：{ROLE_PREVIEW[count]}</div>
            )}
            <div className="ww-lobby-seats">
              {members.map((member, idx) => (
                <div className="ww-lobby-seat" key={member.botId}>
                  <span className="ww-lobby-seat-no">{idx + 1}</span>
                  <CrewAvatar
                    botId={member.botId}
                    size={32}
                    className="ww-lobby-seat-avatar"
                    title={`${member.name}（点击更换头像）`}
                    onClick={() => setAvatarTarget({ id: member.botId, name: member.name })}
                  />
                  <span className="ww-lobby-seat-name">{member.name}</span>
                </div>
              ))}
            </div>
            <div className="ww-lobby-actions">
              <button
                type="button"
                className="ww-start-btn"
                onClick={() => void handleStart()}
                disabled={busy || !validSeats || projectId !== null}
              >
                {busy ? '正在开局…' : '开始对局'}
              </button>
              {onEditMembers ? (
                <button type="button" className="ww-members-btn" onClick={onEditMembers} disabled={busy}>
                  调整成员
                </button>
              ) : null}
            </div>
            <p className="ww-lobby-hint">4–9 名成员都能上场；点「调整成员」可勾选群里的 Bot 增减成员，保存后回到这里重新开局面。</p>
          </div>
        ) : (
          <div className={`ww-stage ${game.night ? 'is-night' : 'is-day'}`} data-status={game.status}>
            <div className="ww-gamebar">
              <div className="ww-gamebar-left">
                <span className="ww-room-label">房间</span>
                <span className="ww-room-name">{game.groupName}</span>
              </div>
              <div className={`ww-day-emblem ${game.night ? 'is-night' : 'is-day'}`} aria-label={`第 ${game.day} ${game.night ? '夜' : '天'}`}>
                <span className="ww-day-small">第</span>
                <span className="ww-day-num">{game.day}</span>
                <span className="ww-day-small">{game.night ? '夜' : '天'}</span>
              </div>
              <div className="ww-gamebar-right">
                <span className="ww-mode-pill">{game.seats.length} 人标准局 · 上帝视角</span>
                <label className="ww-thought-toggle">
                  <input type="checkbox" checked={showThoughts} onChange={(event) => setShowThoughts(event.target.checked)} /> 内心独白
                </label>
              </div>
            </div>
            <div className="ww-arena">
              <div className="ww-seat-col left" aria-label="左列座位">
                {leftSeats.map(renderSeat)}
              </div>
              <div className="ww-center">
                <div className="ww-tabs" role="tablist">
                  <span className="ww-tab" aria-disabled="true">房间信息</span>
                  <span className="ww-tab is-active" role="tab" aria-selected="true">聊天信息</span>
                </div>
                <div className="ww-feed" ref={feedRef} aria-label="对局时间线">
                  {displayLines.map(renderLine)}
                  {running && game.waiting ? (
                    <div className="ww-waiting-line">
                      <span className="ww-dots" aria-hidden="true"><i /><i /><i /></span>
                      {game.activeSeat ? `${game.activeSeat} 号正在思考…` : '正在思考…'}
                    </div>
                  ) : null}
                </div>
              </div>
              <div className="ww-seat-col right" aria-label="右列座位">
                {rightSeats.map(renderSeat)}
              </div>
            </div>
            {game.status === 'finished' ? (
              <div className="ww-bottom-bar is-end">
                <span className="ww-bottom-end">对局结束 · {game.winnerLabel} · 点右上角「再来一局」重新发牌，或「调整成员」增减 Bot</span>
              </div>
            ) : game.status === 'failed' ? (
              <div className="ww-bottom-bar is-end is-failed">
                <span className="ww-bottom-end">对局中断：{game.error || '未知原因'} · 可点右上角「再来一局」重开，或「调整成员」增减 Bot</span>
              </div>
            ) : game.status === 'cancelled' ? (
              <div className="ww-bottom-bar is-end">
                <span className="ww-bottom-end">对局已停止 · 点右上角「再来一局」重新发牌，或「调整成员」增减 Bot</span>
              </div>
            ) : (
              <div className="ww-bottom-bar">
                {activeSeat ? (
                  <span className="ww-bottom-avatar">
                    <CrewAvatar
                      botId={activeSeat.botId}
                      size={28}
                      title={`${activeSeat.name}（点击更换头像）`}
                      onClick={() => setAvatarTarget({ id: activeSeat.botId, name: activeSeat.name })}
                    />
                  </span>
                ) : null}
                <span className="ww-bottom-text">
                  {activeSeat ? `【${activeSeat.seat} 号 ${activeSeat.name}】` : ''}
                  {running && game.waiting ? `${actionLabel(game.phase)}……` : game.phaseLabel}
                  {running && game.waiting ? <b className="ww-bottom-count">{elapsed} 秒</b> : null}
                </span>
                <span className="ww-bottom-horn" aria-hidden="true">
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                    <path d="M2 6h3l4-3v10L5 10H2z" fill="currentColor" />
                    <path d="M11 5.5a4 4 0 0 1 0 5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                  </svg>
                </span>
              </div>
            )}
            {game.status === 'finished' ? (
              <div className="ww-result-note">复盘：内心独白来自每回合的私有推理草稿，结算后自动展开。</div>
            ) : null}
          </div>
        )}
      </div>
      {avatarTarget ? (
        <CrewAvatarModal
          botId={avatarTarget.id}
          botName={avatarTarget.name}
          onClose={() => setAvatarTarget(null)}
        />
      ) : null}
    </div>
  );
}
