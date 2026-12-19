/** 主界面多 Bot 协作实时横幅与可展开协作看板：让多 Bot 流水线、待审批提醒、独立评议并排对比直接在主屏幕可见。 */

import { memo, useState } from 'react';
import { engineCall } from '../../bridge';
import type { ModelInfo } from '../../types';
import { IconClose } from '../../components/Icons';
import { STEP_STATUS_LABELS, TEAM_ROLE_LABELS, TEAM_STATUS_LABELS, teamOutcomeLabel, teamStanceLabel } from './TeamHistory';
import { formatTokens, hasWaitingStep, isActiveTeam, isPausedTeam, type TeamRun, type TeamStep } from './useProjectTeams';
import './projectBots.css';

/** 主界面多 Bot 实时协作横幅属性。 */
interface Props {
  teams: TeamRun[];
  models: ModelInfo[];
  activeChatId: string | null;
  openBot: (chatId: string) => void;
  openConsole: () => void;
  reload: () => void;
  onNotice?: (level: 'info' | 'error', message: string) => void;
}

/** 单条协作实时横幅属性。 */
interface ItemProps extends Omit<Props, 'teams'> {
  team: TeamRun;
  dismissed: boolean;
  onDismiss: (teamId: string) => void;
}

/** 生成步骤的稳定标识，用于看板中切换焦点步骤。 */
function stepKey(step: TeamStep, idx: number) {
  return step.id || `${step.chatId}-${step.role}-${step.round || 0}-${idx}`;
}

/** 返回步骤尚无输出时的占位说明。 */
function stepPlaceholder(status: string, waitingApproval?: string): string {
  if (status === 'running') return '正在执行中，产出将自动同步…';
  if (status === 'waiting') return `等待审批：${waitingApproval || '工具权限确认'}`;
  if (status === 'queued') return '排队等待中…';
  return '暂无输出';
}

/** 展示当前项目所有活跃、暂停、待决策或待合并 Worktree 的协作；并行协作时逐条展示、互不遮挡。 */
export const TeamLiveBar = memo(function TeamLiveBar({
  teams, models, activeChatId, openBot, openConsole, reload, onNotice,
}: Props) {
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  // 同时展示所有需要用户关注或处理的协作；没有时退回最近一条（可手动隐藏）。
  const live = teams.filter((team) =>
    isActiveTeam(team) || isPausedTeam(team) || team.status === 'needs_decision' ||
    (Boolean(team.worktreePath) && team.worktreeStatus === 'active'));
  const visible = live.length > 0 ? live : teams.slice(0, 1).filter((team) => team.id !== dismissedId);
  if (!visible.length) return null;
  return (
    <div className="team-live-stack" aria-label="多 Bot 实时协作列表">
      {visible.map((team) => (
        <TeamLiveBarItem
          key={team.id}
          team={team}
          models={models}
          activeChatId={activeChatId}
          openBot={openBot}
          openConsole={openConsole}
          reload={reload}
          onNotice={onNotice}
          dismissed={dismissedId === team.id}
          onDismiss={setDismissedId}
        />
      ))}
    </div>
  );
});

const TeamLiveBarItem = memo(function TeamLiveBarItem({
  team: featured, models, activeChatId, openBot, openConsole, reload, onNotice, dismissed, onDismiss,
}: ItemProps) {
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reworkDraft, setReworkDraft] = useState('');
  const [noteDraft, setNoteDraft] = useState('');
  const [focusKey, setFocusKey] = useState<string | null>(null);

  const active = isActiveTeam(featured);
  const paused = isPausedTeam(featured);
  const pausing = active && Boolean(featured.paused);
  const mustShow = active || paused || featured.status === 'needs_decision' || featured.worktreeStatus === 'active';
  if (!mustShow && dismissed) return null;

  const waitingStep = featured.steps.find((s) => s.status === 'waiting');
  const isDeliberate = featured.mode === 'deliberate';
  const modelName = (id?: string) => (id ? models.find((m) => m.id === id)?.name || id : '');

  // 在主条上展示当前轮次的步骤，避免多轮返工把顶部撑爆。
  const currentRound = featured.reworkRound || 0;
  const visibleSteps = isDeliberate
    ? featured.steps
    : featured.steps.filter((s) => (s.round || 0) === currentRound || s.role === 'investigator');
  const stageSteps = visibleSteps;
  const hiddenOlderRounds = !isDeliberate && featured.steps.length > stageSteps.length;

  // 展开看板默认聚焦在需要处理的步骤；没有等待/执行中的步骤时聚焦最近完成的步骤。
  const preferred = stageSteps.find((s) => s.status === 'waiting')
    || stageSteps.find((s) => s.status === 'running')
    || [...stageSteps].reverse().find((s) => s.status !== 'queued')
    || stageSteps[0];
  const selectedIndex = focusKey == null ? -1 : stageSteps.findIndex((step, idx) => stepKey(step, idx) === focusKey);
  const focused = selectedIndex >= 0 ? stageSteps[selectedIndex] : preferred;
  const focusedKey = focused ? stepKey(focused, Math.max(stageSteps.indexOf(focused), 0)) : '';

  // 执行停止协作或 Worktree 合并/丢弃动作并触发刷新与提示
  async function runAction(fn: () => Promise<void>, okMsg?: string) {
    if (busy) return false;
    setBusy(true);
    try {
      await fn();
      reload();
      if (okMsg) onNotice?.('info', okMsg);
      return true;
    } catch (err) {
      onNotice?.('error', err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  }

  // 人工决策：按填写的意见发起新一轮返工，或接受当前结果结束协作
  async function startRework() {
    const feedback = reworkDraft.trim();
    if (!feedback) return;
    const ok = await runAction(
      () => engineCall('bot.team.rework', { teamId: featured.id, feedback }).then(() => undefined),
      '已发起新一轮返工，负责开发的协作人员会按你的意见修改，再由指挥官审查。',
    );
    if (ok) setReworkDraft('');
  }

  async function acceptResult() {
    await runAction(
      () => engineCall('bot.team.accept', { teamId: featured.id }).then(() => undefined),
      '已接受当前结果。',
    );
  }

  // 向进行中或已暂停的协作追加补充要求
  async function addNote() {
    const text = noteDraft.trim();
    if (!text) return;
    const ok = await runAction(
      () => engineCall('bot.team.note', { teamId: featured.id, text }).then(() => undefined),
      '已追加补充要求，后续步骤与返工都会按此执行。',
    );
    if (ok) setNoteDraft('');
  }

  return (
    <section
      className={`team-live-bar ${active ? 'is-active' : ''} ${paused ? 'is-paused' : ''} ${hasWaitingStep(featured) ? 'is-waiting' : ''}`}
      aria-label="多 Bot 实时协作状态"
    >
      <div className="team-live-head">
        <div className="team-live-main">
          <div className="team-live-topline">
            <span className={`team-live-dot ${active && !pausing ? 'pulsing' : `st-${featured.status}`}`} />
            <strong className="team-live-status">{TEAM_STATUS_LABELS[featured.status] || featured.status}</strong>
            <span className={`team-live-mode mode-${featured.mode || 'pipeline'}`}>
              {isDeliberate ? '独立评议' : '工程协作'}
            </span>
            {!isDeliberate && !!featured.reworkRound && (
              <span className="team-live-round">
                返工第 {featured.reworkRound}{featured.maxRework != null ? `/${featured.maxRework}` : ''} 轮
              </span>
            )}
            {pausing && <span className="team-live-round">阶段结束后暂停</span>}
            {featured.worktreeBranch && featured.worktreeStatus === 'active' && (
              <span className="team-wt-pill wt-active" title={`隔离分支 ${featured.worktreeBranch}`}>Worktree 隔离</span>
            )}
            {formatTokens(featured.usage?.totalTokens) && (
              <span
                className="team-usage-pill"
                title={`已累计 ${featured.usage?.totalTokens || 0} tokens（输入 ${featured.usage?.inputTokens || 0} / 输出 ${featured.usage?.outputTokens || 0}）`}
              >
                {formatTokens(featured.usage?.totalTokens)} tokens
              </span>
            )}
          </div>
          <span className="team-live-goal" title={featured.goal}>{featured.goal}</span>
        </div>

        <div className="team-live-controls">
          {waitingStep && (
            <button type="button" className="btn-primary sm" onClick={() => openBot(waitingStep.chatId)}>
              去审批 · {waitingStep.name}
            </button>
          )}
          {active && !pausing && !isDeliberate && (
            <button
              type="button"
              className="btn-outline sm"
              disabled={busy}
              onClick={() => void runAction(
                () => engineCall('bot.team.pause', { teamId: featured.id }).then(() => undefined),
                '将在当前阶段结束后暂停，可随时继续。',
              )}
            >
              暂停
            </button>
          )}
          {(paused || pausing) && (
            <button
              type="button"
              className="btn-primary sm"
              disabled={busy}
              onClick={() => void runAction(
                () => engineCall('bot.team.resume', { teamId: featured.id }).then(() => undefined),
                paused ? '已继续协作，将从下一阶段接着执行。' : '已取消暂停，将照常推进后续阶段。',
              )}
            >
              继续协作
            </button>
          )}
          {!active && !paused && featured.worktreePath && featured.worktreeStatus === 'active' && (
            <>
              <button
                type="button"
                className="btn-primary sm"
                disabled={busy}
                onClick={() => void runAction(
                  () => engineCall('bot.team.worktree', { teamId: featured.id, action: 'merge' }).then(() => undefined),
                  '已将协作 Worktree 改动合并回主分支。',
                )}
              >
                合并到主分支
              </button>
              <button
                type="button"
                className="btn-ghost sm danger-text"
                disabled={busy}
                onClick={() => void runAction(
                  () => engineCall('bot.team.worktree', { teamId: featured.id, action: 'discard' }).then(() => undefined),
                  '已丢弃隔离 Worktree。',
                )}
              >
                丢弃
              </button>
            </>
          )}
          <button type="button" className="btn-ghost sm" onClick={() => setExpanded((v) => !v)}>
            {expanded ? '收起看板' : isDeliberate ? '并排对比' : '展开详情'}
          </button>
          {(active || paused) && (
            <button
              type="button"
              className="btn-ghost sm danger-text"
              disabled={busy}
              onClick={() => void runAction(() => engineCall('bot.team.cancel', { teamId: featured.id }).then(() => undefined))}
            >
              停止
            </button>
          )}
          {!mustShow ? (
            <button type="button" className="icon-btn sm" title="暂时隐藏" onClick={() => onDismiss(featured.id)}>
              <IconClose />
            </button>
          ) : null}
        </div>
      </div>

      {/* 协作步骤轨道：只保留角色、负责人与状态，避免顶部信息过载 */}
      <div className="team-live-pills" role="tablist" aria-label="协作步骤">
        {visibleSteps.map((step, idx) => {
          const isCurrentChat = step.chatId === activeChatId;
          const key = stepKey(step, idx);
          const focusedHere = expanded && !isDeliberate && focusedKey === key;
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={focusedHere || undefined}
              className={`team-step-pill st-${step.status} ${isCurrentChat ? 'current' : ''} ${focusedHere ? 'is-focused' : ''}`}
              title={`点击切换到「${step.name}」会话（${STEP_STATUS_LABELS[step.status] || step.status}）`}
              onClick={() => openBot(step.chatId)}
            >
              <i className={`step-dot st-${step.status}`} />
              <span className="pill-role">{TEAM_ROLE_LABELS[step.role] || step.role}</span>
              <span className="pill-name">{step.name}</span>
              {step.verdict === 'pass' && <span className="pill-verdict pass">✓</span>}
              {step.verdict === 'rework' && <span className="pill-verdict rework">↻</span>}
              <small>{STEP_STATUS_LABELS[step.status] || step.status}</small>
            </button>
          );
        })}
      </div>

      {/* 展开后的协作看板：流水线用步骤列表 + 单步详情，独立评议保留并排对比 */}
      {expanded && (
        <div className="team-live-stage">
          {featured.error && <p className="bot-error">{featured.error}</p>}
          {featured.status === 'needs_decision' && (
            <div className="team-decision-bar" role="group" aria-label="人工决策">
              <div className="team-decision-copy">
                <strong>需要你决定</strong>
                <span>接受当前结果直接收尾，或写下返工意见让负责开发的协作人员继续修改并由指挥官审查。</span>
              </div>
              <div className="team-decision-form">
                <input
                  type="text"
                  value={reworkDraft}
                  placeholder="输入返工意见（例如：按审查意见修复剩余问题）…"
                  aria-label="返工意见"
                  onChange={(e) => setReworkDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && reworkDraft.trim()) {
                      e.preventDefault();
                      void startRework();
                    }
                  }}
                />
                <button type="button" className="btn-primary sm" disabled={busy || !reworkDraft.trim()} onClick={() => void startRework()}>
                  继续返工
                </button>
                <button type="button" className="btn-outline sm" disabled={busy} onClick={() => void acceptResult()}>
                  接受当前结果
                </button>
              </div>
            </div>
          )}
          {featured.conclusion && (
            <div className={`team-conclusion out-${featured.outcome || 'none'}`}>
              <strong>{teamOutcomeLabel(featured.outcome)}</strong>
              <p>{featured.conclusion}</p>
            </div>
          )}
          {featured.notes && featured.notes.length > 0 && (
            <div className="team-notes">
              <span>补充要求</span>
              <ul>
                {featured.notes.map((note, idx) => (
                  <li key={note.id || idx}>{note.text}</li>
                ))}
              </ul>
            </div>
          )}

          {isDeliberate ? (
            <div className="team-compare-grid">
              {featured.steps.map((step, idx) => (
                <article key={step.id || `${step.chatId}-${idx}`} className={`team-compare-card st-${step.status}`}>
                  <header className="team-compare-head">
                    <div>
                      <strong>{step.name}</strong>
                      {step.modelId && <small>{modelName(step.modelId)}</small>}
                    </div>
                    <span className="team-compare-tags">
                      {step.stance && teamStanceLabel(step.stance) && (
                        <i className={`team-stance-tag st-${step.stance.kind}`} title={step.stance.proposal || step.stance.summary || ''}>
                          {teamStanceLabel(step.stance)}
                        </i>
                      )}
                      {formatTokens(step.usage?.totalTokens) && (
                        <i className="team-usage-pill" title={`输入 ${step.usage?.inputTokens || 0} / 输出 ${step.usage?.outputTokens || 0} tokens`}>
                          {formatTokens(step.usage?.totalTokens)}
                        </i>
                      )}
                      <span className={`step-badge st-${step.status}`}>
                        {STEP_STATUS_LABELS[step.status] || step.status}
                      </span>
                    </span>
                  </header>
                  <div className="team-compare-body">
                    {step.excerpt ? (
                      <p>{step.excerpt}</p>
                    ) : (
                      <p className="team-compare-placeholder">{stepPlaceholder(step.status, step.waitingApproval)}</p>
                    )}
                  </div>
                  <footer className="team-compare-foot">
                    {step.files && step.files.length > 0 && (
                      <span className="files-pill" title={step.files.join('\n')}>{step.files.length} 个改动文件</span>
                    )}
                    <button type="button" className="btn-ghost sm" onClick={() => openBot(step.chatId)}>
                      {step.status === 'waiting' ? '立即审批' : '进入会话'}
                    </button>
                  </footer>
                </article>
              ))}
            </div>
          ) : focused ? (
            <div className="team-focus">
              <div className="team-focus-list" role="tablist" aria-label="选择查看的协作步骤">
                {stageSteps.map((step, idx) => {
                  const key = stepKey(step, idx);
                  const isFocused = focused === step;
                  return (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      aria-selected={isFocused}
                      className={`team-focus-item st-${step.status} ${isFocused ? 'active' : ''}`}
                      onClick={() => setFocusKey(key)}
                    >
                      <i className={`step-dot st-${step.status}`} />
                      <span className="team-focus-item-main">
                        <small>
                          {TEAM_ROLE_LABELS[step.role] || step.role}
                          {step.round ? ` · 第 ${step.round} 轮` : ''}
                        </small>
                        <strong>{step.name}</strong>
                      </span>
                      {step.verdict === 'pass' && <span className="pill-verdict pass">✓</span>}
                      {step.verdict === 'rework' && <span className="pill-verdict rework">↻</span>}
                      <small className="team-focus-item-state">{STEP_STATUS_LABELS[step.status] || step.status}</small>
                    </button>
                  );
                })}
              </div>
              <article className={`team-focus-card st-${focused.status}`}>
                <header className="team-focus-head">
                  <div className="team-focus-title">
                    <strong>
                      {TEAM_ROLE_LABELS[focused.role] || focused.role}
                      {focused.round ? ` #${focused.round}` : ''} · {focused.name}
                    </strong>
                    {focused.modelId && <small>{modelName(focused.modelId)}</small>}
                  </div>
                  <span className="team-compare-tags">
                    {formatTokens(focused.usage?.totalTokens) && (
                      <i className="team-usage-pill" title={`输入 ${focused.usage?.inputTokens || 0} / 输出 ${focused.usage?.outputTokens || 0} tokens`}>
                        {formatTokens(focused.usage?.totalTokens)}
                      </i>
                    )}
                    <span className={`step-badge st-${focused.status}`}>
                      {STEP_STATUS_LABELS[focused.status] || focused.status}
                    </span>
                  </span>
                </header>
                <div className="team-compare-body team-focus-body">
                  {focused.excerpt ? (
                    <p>{focused.excerpt}</p>
                  ) : (
                    <p className="team-compare-placeholder">{stepPlaceholder(focused.status, focused.waitingApproval)}</p>
                  )}
                </div>
                <footer className="team-compare-foot">
                  {focused.files && focused.files.length > 0 && (
                    <span className="files-pill" title={focused.files.join('\n')}>{focused.files.length} 个改动文件</span>
                  )}
                  {focused.waitingApproval && <span className="team-focus-waiting">等待确认：{focused.waitingApproval}</span>}
                  <button type="button" className="btn-ghost sm" onClick={() => openBot(focused.chatId)}>
                    {focused.status === 'waiting' ? '立即审批' : '查看完整会话'}
                  </button>
                </footer>
              </article>
            </div>
          ) : null}

          {(active || paused) && (
            <div className="team-note-bar">
              <input
                type="text"
                value={noteDraft}
                placeholder={paused ? '追加补充要求（继续协作后随下一阶段简报生效）…' : '追加补充要求（后续步骤与返工生效，运行中的步骤同步可见）…'}
                aria-label="协作补充要求"
                onChange={(e) => setNoteDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && noteDraft.trim()) {
                    e.preventDefault();
                    void addNote();
                  }
                }}
              />
              <button type="button" className="btn-outline sm" disabled={busy || !noteDraft.trim()} onClick={() => void addNote()}>
                追加要求
              </button>
            </div>
          )}

          <div className="team-stage-foot">
            <span>
              {hiddenOlderRounds
                ? `仅展示当前轮次步骤（共 ${featured.steps.length} 步）`
                : isDeliberate
                  ? `${featured.steps.length} 个评议成员`
                  : `${stageSteps.length} 个步骤`}
            </span>
            <button type="button" className="btn-ghost sm" onClick={openConsole}>打开指挥台</button>
          </div>
        </div>
      )}
    </section>
  );
});
