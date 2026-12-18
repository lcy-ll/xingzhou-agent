/** 多 Bot 协作历史记录列表与状态文案映射，支持查看步骤详情、重试、打回返工与 Worktree 合并/丢弃。 */

import { useState } from 'react';
import type { ModelInfo } from '../../types';
import { IconChevronRight } from '../../components/Icons';
import { formatTokens, isActiveTeam, isPausedTeam, type TeamRun, type TeamStep, type TeamStance } from './useProjectTeams';

/** 协作整体状态的中文展示文案映射。 */
export const TEAM_STATUS_LABELS: Record<string, string> = {
  investigating: '并行调查',
  implementing: '正在开发',
  reviewing: '指挥官审查',
  deliberating: '并行独立评议',
  paused: '已暂停',
  needs_decision: '待人工决策',
  completed: '协作结束',
  failed: '执行有中断',
  cancelled: '已停止',
  interrupted: '引擎已中断',
};

/** 协作步骤角色的中文展示文案映射。 */
export const TEAM_ROLE_LABELS: Record<string, string> = {
  investigator: '调查',
  implementer: '开发',
  reviewer: '审查',
  deliberator: '评议',
};

/** 单个协作步骤执行状态的中文展示文案映射。 */
export const STEP_STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  waiting: '等待审批',
  completed: '已交付',
  failed: '失败',
  cancelled: '已停止',
  interrupted: '已中断',
  skipped: '未开始',
  unavailable: '会话已移除',
};

// 判断协作已结束后某个异常或跳过步骤是否允许单独重试
function canRetryStep(team: TeamRun, step: TeamStep) {
  return !isActiveTeam(team) && team.status !== 'paused' && ['failed', 'cancelled', 'interrupted', 'skipped'].includes(step.status);
}

/** 将结构化立场转换为简短标签文案。 */
export function teamStanceLabel(stance?: TeamStance): string {
  if (!stance) return '';
  switch (stance.kind) {
    case 'propose':
      return `提议 ${stance.proposalId || ''}`.trim();
    case 'agree':
      return `同意 ${stance.proposalId || ''}`.trim();
    case 'disagree':
      return '反对';
    case 'abstain':
      return '弃权';
    default:
      return '';
  }
}

/** 协作结果标签文案。 */
export function teamOutcomeLabel(outcome?: string): string {
  switch (outcome) {
    case 'consensus':
      return '达成共识';
    case 'different_views':
      return '评议结论';
    case 'passed':
      return '协作结论';
    case 'needs_decision':
      return '待人工决策';
    case 'accepted':
      return '已接受结果';
    default:
      return '结论';
  }
}

/** 协作历史列表属性。 */
interface Props {
  teams: TeamRun[];
  models?: ModelInfo[];
  busy: boolean;
  openBot?: (chatId: string) => void;
  stopTeam?: (teamId: string) => void;
  pauseTeam?: (teamId: string) => void;
  resumeTeam?: (teamId: string) => void;
  noteTeam?: (teamId: string, text: string) => void;
  retryStep?: (teamId: string, stepIndex: number) => void;
  reworkTeam?: (teamId: string, feedback: string) => void;
  acceptTeam?: (teamId: string) => void;
  worktreeAction?: (teamId: string, action: 'merge' | 'discard') => void;
  title?: string;
  readOnly?: boolean;
}

/** 渲染项目历史协作卡片（工程流水线步骤列表与独立评议并排对比网格）。 */
export function TeamHistory({
  teams, models = [], busy, openBot, stopTeam, pauseTeam, resumeTeam, noteTeam, retryStep, reworkTeam, acceptTeam, worktreeAction,
  title = '协作记录', readOnly = false,
}: Props) {
  const [reworkDrafts, setReworkDrafts] = useState<Record<string, string>>({});
  const [reworkOpenId, setReworkOpenId] = useState<string | null>(null);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});

  if (!teams.length) return null;
  const modelName = (id?: string) => (id ? models.find((m) => m.id === id)?.name || id : '');

  return (
    <section className="bot-run-list" aria-label={title}>
      <h3>{title}</h3>
      {teams.map((team, teamIdx) => {
        const active = isActiveTeam(team);
        const paused = isPausedTeam(team);
        const pausing = active && Boolean(team.paused);
        const isDeliberate = team.mode === 'deliberate';
        const totalTokens = formatTokens(team.usage?.totalTokens);
        const canNote = !readOnly && Boolean(noteTeam) && (active || paused);
        const showReworkBox = !readOnly && (reworkOpenId === team.id || team.status === 'needs_decision');
        const canRework = !readOnly && !active && !isDeliberate &&
          ['completed', 'needs_decision'].includes(team.status) &&
          (!team.worktreePath || team.worktreeStatus === 'active');

        return (
          <details className={`bot-run status-${team.status}`} key={team.id} open={active || teamIdx === 0 || undefined}>
            <summary>
              <span className="bot-run-chevron"><IconChevronRight className="ico sm" /></span>
              <span className="bot-run-summary-title">
                <i className={`team-mode-pill mode-${team.mode || 'pipeline'}`}>
                  {isDeliberate ? '独立评议' : '工程协作'}
                </i>
                {!isDeliberate && (team.reworkRound || team.maxRework != null) && (
                  <i className="team-round-pill">
                    {team.reworkRound
                      ? `返工第 ${team.reworkRound}${team.maxRework != null ? `/${team.maxRework}` : ''} 轮`
                      : `自动返工上限 ${team.maxRework} 轮`}
                  </i>
                )}
                {team.worktreeBranch && (
                  <i
                    className={`team-wt-pill wt-${team.worktreeStatus || 'active'}`}
                    title={`隔离分支 ${team.worktreeBranch}${team.worktreePath ? ` · ${team.worktreePath}` : ''}`}
                  >
                    {team.worktreeStatus === 'merged'
                      ? '已合并'
                      : team.worktreeStatus === 'discarded'
                        ? '已丢弃'
                        : 'Worktree 隔离'}
                  </i>
                )}
                {totalTokens && (
                  <i className="team-usage-pill" title={`输入 ${team.usage?.inputTokens || 0} / 输出 ${team.usage?.outputTokens || 0} tokens`}>
                    {totalTokens} tokens
                  </i>
                )}
                {team.paused && team.status !== 'paused' && (
                  <i className="team-round-pill">阶段结束后暂停</i>
                )}
                <span className="bot-run-goal">{team.goal}</span>
              </span>
              <small className={`team-status-tag st-${team.status}`}>{TEAM_STATUS_LABELS[team.status] || team.status}</small>
            </summary>

            {team.error && <p className="bot-error">{team.error}</p>}
            {team.conclusion && (
              <div className={`team-conclusion out-${team.outcome || 'none'}`}>
                <strong>{teamOutcomeLabel(team.outcome)}</strong>
                <p>{team.conclusion}</p>
              </div>
            )}
            {team.notes && team.notes.length > 0 && (
              <div className="team-notes">
                <span>补充要求</span>
                <ul>
                  {team.notes.map((note, idx) => (
                    <li key={note.id || idx}>{note.text}</li>
                  ))}
                </ul>
              </div>
            )}

            {isDeliberate ? (
              <div className="team-compare-grid">
                {team.steps.map((step, idx) => (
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
                        <p className="team-compare-placeholder">
                          {step.status === 'running'
                            ? '正在独立分析项目代码…'
                            : step.status === 'queued'
                              ? '等待输出…'
                              : '暂无输出'}
                        </p>
                      )}
                    </div>
                    <footer className="team-compare-foot">
                      {openBot && step.taskId && step.status !== 'unavailable' && (
                        <button type="button" className="btn-ghost sm" onClick={() => openBot(step.chatId)}>
                          {step.status === 'waiting' ? '处理审批' : '查看完整会话'}
                        </button>
                      )}
                      {retryStep && canRetryStep(team, step) && (
                        <button type="button" className="btn-outline sm" disabled={busy} onClick={() => retryStep(team.id, idx)}>
                          重试此步
                        </button>
                      )}
                    </footer>
                  </article>
                ))}
              </div>
            ) : (
              <ul className="team-step-cards">
                {team.steps.map((step, idx) => (
                  <li key={step.id || `${step.chatId}-${step.role}-${idx}`} className={`team-step-card st-${step.status}`}>
                    <div className="team-step-top">
                      <span className="team-step-title">
                        <i className={`step-dot st-${step.status}`} />
                        <strong>
                          {TEAM_ROLE_LABELS[step.role] || step.role}
                          {step.round ? ` · 返工 #${step.round}` : ''}
                        </strong>
                        <span>{step.name}</span>
                        {step.modelId && <small className="step-model-note">{modelName(step.modelId)}</small>}
                      </span>
                      <span className="team-step-right">
                        {step.verdict === 'pass' && <i className="verdict-pill pass">✓ 审查通过</i>}
                        {step.verdict === 'rework' && <i className="verdict-pill rework">↻ 需返工</i>}
                        {step.files && step.files.length > 0 && (
                          <i className="files-pill" title={step.files.join('\n')}>{step.files.length} 个文件</i>
                        )}
                        {formatTokens(step.usage?.totalTokens) && (
                          <i className="team-usage-pill" title={`输入 ${step.usage?.inputTokens || 0} / 输出 ${step.usage?.outputTokens || 0} tokens`}>
                            {formatTokens(step.usage?.totalTokens)}
                          </i>
                        )}
                        <small className={`step-badge st-${step.status}`}>
                          {STEP_STATUS_LABELS[step.status] || step.status}
                        </small>
                        {openBot && step.taskId && step.status !== 'unavailable' && (
                          <button
                            type="button"
                            className={step.status === 'waiting' ? 'btn-primary sm' : 'btn-ghost sm'}
                            onClick={() => openBot(step.chatId)}
                          >
                            {step.status === 'waiting' ? '处理审批' : '查看会话'}
                          </button>
                        )}
                        {retryStep && canRetryStep(team, step) && (
                          <button type="button" className="btn-outline sm" disabled={busy} onClick={() => retryStep(team.id, idx)}>
                            重试此步
                          </button>
                        )}
                      </span>
                    </div>
                    {step.waitingApproval && (
                      <div className="team-step-waiting">等待确认：{step.waitingApproval}</div>
                    )}
                    {step.excerpt && <p className="team-step-excerpt">{step.excerpt}</p>}
                  </li>
                ))}
              </ul>
            )}

            <div className="team-run-actions">
              {active && !pausing && !paused && pauseTeam && (
                <button type="button" className="btn-outline sm" disabled={busy} onClick={() => pauseTeam(team.id)}>
                  暂停协作
                </button>
              )}
              {(paused || pausing) && resumeTeam && (
                <button type="button" className="btn-primary sm" disabled={busy} onClick={() => resumeTeam(team.id)}>
                  继续协作
                </button>
              )}
              {(active || paused) && stopTeam && (
                <button type="button" className="btn-outline sm" disabled={busy} onClick={() => stopTeam(team.id)}>
                  停止协作
                </button>
              )}
              {!active && !paused && worktreeAction && team.worktreePath && team.worktreeStatus === 'active' && (
                <>
                  <button type="button" className="btn-primary sm" disabled={busy} onClick={() => worktreeAction(team.id, 'merge')}>
                    合并到主分支
                  </button>
                  <button type="button" className="btn-ghost sm danger-text" disabled={busy} onClick={() => worktreeAction(team.id, 'discard')}>
                    丢弃 Worktree
                  </button>
                </>
              )}
              {reworkTeam && canRework && !showReworkBox && (
                <button type="button" className="btn-outline sm" disabled={busy} onClick={() => setReworkOpenId(team.id)}>
                  打回返工
                </button>
              )}
              {acceptTeam && team.status === 'needs_decision' && (
                <button type="button" className="btn-primary sm" disabled={busy} onClick={() => acceptTeam(team.id)}>
                  接受当前结果
                </button>
              )}
            </div>

            {canNote && (
              <div className="team-note-form">
                <input
                  type="text"
                  value={noteDrafts[team.id] || ''}
                  placeholder={paused ? '追加补充要求（恢复后随下一阶段简报生效）…' : '追加补充要求（后续步骤与返工生效，运行中的步骤同步可见）…'}
                  aria-label="协作补充要求"
                  onChange={(e) => setNoteDrafts((prev) => ({ ...prev, [team.id]: e.target.value }))}
                  onKeyDown={(e) => {
                    const text = (noteDrafts[team.id] || '').trim();
                    if (e.key === 'Enter' && text && noteTeam) {
                      e.preventDefault();
                      noteTeam(team.id, text);
                      setNoteDrafts((prev) => ({ ...prev, [team.id]: '' }));
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn-outline sm"
                  disabled={busy || !(noteDrafts[team.id] || '').trim()}
                  onClick={() => {
                    const text = (noteDrafts[team.id] || '').trim();
                    if (!text || !noteTeam) return;
                    noteTeam(team.id, text);
                    setNoteDrafts((prev) => ({ ...prev, [team.id]: '' }));
                  }}
                >
                  追加要求
                </button>
              </div>
            )}

            {reworkTeam && canRework && showReworkBox && (
              <div className="team-rework-form">
                <input
                  type="text"
                  value={reworkDrafts[team.id] || ''}
                  placeholder="输入返工意见（例如：补齐边界单测、修复审查指出的问题）…"
                  onChange={(e) => setReworkDrafts((prev) => ({ ...prev, [team.id]: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (reworkDrafts[team.id] || '').trim()) {
                      e.preventDefault();
                      reworkTeam(team.id, (reworkDrafts[team.id] || '').trim());
                      setReworkDrafts((prev) => ({ ...prev, [team.id]: '' }));
                      setReworkOpenId(null);
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn-primary sm"
                  disabled={busy || !(reworkDrafts[team.id] || '').trim()}
                  onClick={() => {
                    reworkTeam(team.id, (reworkDrafts[team.id] || '').trim());
                    setReworkDrafts((prev) => ({ ...prev, [team.id]: '' }));
                    setReworkOpenId(null);
                  }}
                >
                  启动返工轮
                </button>
                {team.status !== 'needs_decision' && (
                  <button type="button" className="btn-ghost sm" onClick={() => setReworkOpenId(null)}>取消</button>
                )}
              </div>
            )}
          </details>
        );
      })}
    </section>
  );
}
