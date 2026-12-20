/** 项目多 Bot 协作指挥台弹窗，支持管理 Bot 花名册、发起工程协作/独立评议及查看协作历史。 */

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { engineCall } from '../../bridge';
import { IconBot, IconClose, IconPlus } from '../../components/Icons';
import type { ChatRecord, ModelInfo, ProjectRecord } from '../../types';
import { BotModelFields } from './BotModelFields';
import { TeamArchiveHistory } from './TeamArchiveHistory';
import { TeamHistory } from './TeamHistory';
import { isActiveTeam, isPausedTeam, type TeamHistoryResult, type TeamMode, type TeamRun } from './useProjectTeams';
import { CrewAvatar } from '../crew-avatars/CrewAvatar';
import { CrewAvatarInlinePicker, CrewAvatarModal } from '../crew-avatars/CrewAvatarPicker';
import { setBotAvatarId, type CrewAvatarId } from '../crew-avatars/crewAvatars';
import './projectBots.css';

/** 多 Bot 指挥台弹窗属性。 */
interface Props {
  project: ProjectRecord;
  bots: ChatRecord[];
  models: ModelInfo[];
  teams: TeamRun[];
  loadError?: string;
  requireApproval: boolean;
  createBot: (input: { projectId: string; modelId: string; name: string }) => Promise<ChatRecord>;
  setBotModel: (chatId: string, modelId: string) => Promise<ChatRecord>;
  renameBot: (chatId: string, title: string) => Promise<void>;
  deleteBot: (chatId: string) => Promise<void>;
  sendBotCommand: (chatId: string, goal: string) => Promise<boolean>;
  openBot: (chatId: string) => void;
  openSettings: () => void;
  onRefreshModels?: () => void;
  reload: () => void;
  close: () => void;
}

/** 展示当前项目 Bot 列表、协作发令表单与历史记录的指挥台弹窗。 */
export function ProjectBotsDialog({
  project, bots, models, teams, loadError, requireApproval,
  createBot, setBotModel, renameBot, deleteBot, sendBotCommand, openBot, openSettings, onRefreshModels, reload, close,
}: Props) {
  const [creating, setCreating] = useState(bots.length === 0);
  const [name, setName] = useState('');
  const [newAvatarId, setNewAvatarId] = useState<CrewAvatarId>('captain');
  const [avatarTarget, setAvatarTarget] = useState<{ id: string; name: string } | null>(null);
  const [selectedModel, setSelectedModel] = useState('');
  const [selectedLead, setSelectedLead] = useState('');
  const [helperIDs, setHelperIDs] = useState<string[]>([]);
  const [mode, setMode] = useState<TeamMode>('pipeline');
  const [maxRework, setMaxRework] = useState(2);
  const [useWorktree, setUseWorktree] = useState(false);
  const [goal, setGoal] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editingBot, setEditingBot] = useState<{ id: string; name: string } | null>(null);
  const [history, setHistory] = useState<TeamHistoryResult>({ teams: [], deletedChats: [] });
  const [historyTick, setHistoryTick] = useState(0);
  const lastRequest = useRef<{ payload: string; id: string }>(null);
  const modelId = selectedModel;
  // 判断该 Bot 所用模型是否支持只读模式（协作人员调查与指挥官审查都需要只读能力）
  const canHelp = (bot: ChatRecord) => {
    const model = models.find((item) => item.id === bot.botModelId);
    return !bot.botModelId?.startsWith('cli:') || Boolean(model?.cliCanReview);
  };
  const busyTeams = teams.filter((team) => isActiveTeam(team) || isPausedTeam(team));
  const activePipelines = busyTeams.filter((team) => team.mode !== 'deliberate');
  const isBotReserved = (botId?: string) => Boolean(botId && busyTeams.some((team) =>
    team.leadId === botId || team.helperIds?.includes(botId) || team.steps.some((step) => step.chatId === botId)));
  const lead = bots.find((bot) => bot.id === selectedLead) || bots.find((bot) => !isBotReserved(bot.id)) || bots[0];
  const helpers = bots.filter((bot) => bot.id !== lead?.id && helperIDs.includes(bot.id) && canHelp(bot));
  const helpersReserved = helpers.some((bot) => isBotReserved(bot.id));
  const leadReserved = isBotReserved(lead?.id);
  // 同项目已有工程协作执行时，新工程协作强制使用独立 Worktree 隔离；独立评议只读不受影响。
  const mustIsolate = mode === 'pipeline' && activePipelines.length > 0;
  const effectiveUseWorktree = useWorktree || mustIsolate;

  useEffect(() => {
    let live = true;
    void engineCall<TeamHistoryResult>('bot.team.history', { projectId: project.id })
      .then((result) => {
        if (live) setHistory({ teams: result?.teams || [], deletedChats: result?.deletedChats || [] });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [project.id, historyTick]);

  // 刷新活动协作列表与历史记录（删除 Bot、归档或更新协作后调用）
  function refreshAll() {
    reload();
    setHistoryTick((n) => n + 1);
  }

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || busy) return;
      if (editingBot) {
        setEditingBot(null);
        return;
      }
      close();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [busy, editingBot, close]);

  // 统一包裹异步操作以管理忙碌态与错误提示
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  // 保存 Bot 名称（重命名会话），成功后退出行内编辑
  function saveRename(bot: ChatRecord) {
    const next = editingBot?.name.trim() || '';
    if (!next) return;
    if (next === bot.title) {
      setEditingBot(null);
      return;
    }
    void run(async () => {
      await renameBot(bot.id, next);
      setEditingBot(null);
    });
  }

  // 在当前项目下创建新 Bot 并自动设为当前指挥官
  function addBot(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      const bot = await createBot({ projectId: project.id, name: name.trim(), modelId });
      setBotAvatarId(bot.id, newAvatarId);
      setSelectedLead(bot.id);
      setHelperIDs((ids) => ids.filter((id) => id !== bot.id));
      setName('');
      setCreating(false);
    });
  }

  // 下发单 Bot 指令或携带幂等 requestId 启动多 Bot 协作流水线/独立评议
  function command(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!lead || !goal.trim()) return;
    const text = goal.trim();
    void run(async () => {
      if (!helpers.length) {
        if (await sendBotCommand(lead.id, text)) close();
        else setError('指令发送失败，请查看会话里的提示。');
        return;
      }
      const params: Record<string, unknown> = {
        projectId: project.id,
        leadId: lead.id,
        helperIds: helpers.map((bot) => bot.id),
        goal: text,
        requireApproval,
      };
      if (mode === 'deliberate') {
        params.mode = 'deliberate';
      } else {
        params.maxRework = maxRework;
        if (effectiveUseWorktree) params.useWorktree = true;
      }
      const payload = JSON.stringify(params);
      if (lastRequest.current?.payload !== payload) lastRequest.current = { payload, id: crypto.randomUUID() };
      await engineCall('bot.team.start', { ...params, requestId: lastRequest.current.id });
      lastRequest.current = null;
      setGoal('');
      reload();
      // 协作已启动并转由主屏实时横幅接续展示，关闭指挥台避免停留在已失效的发令表单上。
      close();
    });
  }

  const leadReadOnlyBlocked = Boolean(lead) && !canHelp(lead);

  return (
    <div className="modal-backdrop" onMouseDown={() => { if (!busy) close(); }}>
      <section className="project-bots" role="dialog" aria-modal="true" aria-label="Bot 指挥台" onMouseDown={(e) => e.stopPropagation()}>
        <header className="bots-modal-head">
          <div className="bots-head-title">
            <span className="bots-header-icon" aria-hidden="true">
              <IconBot className="ico" />
            </span>
            <div>
              <h2>Bot 指挥台</h2>
              <small title={project.path}>{project.name} · Bot 管理与协作指挥台</small>
            </div>
          </div>
          <button type="button" className="icon-btn" disabled={busy} onClick={close} title="关闭" aria-label="关闭">
            <IconClose />
          </button>
        </header>
        <div className="project-bots-body">
          <section className="bots-section-card">
            <div className="project-bots-row">
              <div className="bots-section-title">
                <h3>项目 Bot</h3>
                <span className="bots-count-pill">{bots.length}</span>
              </div>
              <button type="button" className="btn-outline sm" onClick={() => setCreating((value) => !value)}>
                {creating ? '收起表单' : (<><IconPlus className="ico sm" /><span>新建 Bot</span></>)}
              </button>
            </div>
          {creating && (
            <form className="bot-new" onSubmit={addBot}>
              <label>名称<input autoFocus value={name} maxLength={80} placeholder="例如 代码审查 / 架构师 / Codex 开发" onChange={(e) => setName(e.target.value)} /></label>
              <div className="bot-avatar-field">
                <span className="bot-avatar-field-label">船员头像</span>
                <CrewAvatarInlinePicker value={newAvatarId} onChange={setNewAvatarId} compact />
              </div>
              <BotModelFields
                projectId={project.id}
                models={models}
                modelId={modelId}
                selectModel={setSelectedModel}
                openSettings={openSettings}
                onCLIChanged={onRefreshModels}
              />
              <div className="project-bots-row">
                <button type="submit" className="btn-primary sm" disabled={busy || !name.trim() || !modelId}>创建</button>
              </div>
            </form>
          )}
          {bots.length > 0 && (
            <ul className="bot-roster">
              {bots.map((bot) => {
                const running = Boolean(bot.activeTaskId);
                const reserved = !running && isBotReserved(bot.id);
                const locked = running || reserved;
                if (editingBot?.id === bot.id) {
                  return (
                    <li key={bot.id} className="bot-editing">
                      <i className={`step-dot ${running ? 'st-running' : locked ? 'st-waiting' : 'st-completed'}`} />
                      <input
                        className="bot-rename-input"
                        autoFocus
                        value={editingBot.name}
                        maxLength={80}
                        aria-label={`${bot.title} 新名称`}
                        placeholder="输入新的 Bot 名称"
                        onChange={(e) => setEditingBot({ id: bot.id, name: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            saveRename(bot);
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            setEditingBot(null);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="btn-primary sm"
                        disabled={busy || !editingBot.name.trim()}
                        onClick={() => saveRename(bot)}
                      >
                        保存
                      </button>
                      <button type="button" className="btn-ghost sm" disabled={busy} onClick={() => setEditingBot(null)}>
                        取消
                      </button>
                    </li>
                  );
                }
                return (
                  <li key={bot.id}>
                    <span className="bot-roster-name" title={bot.title}>
                      <CrewAvatar
                        botId={bot.id}
                        size={26}
                        title={`${bot.title}（点击更换船员头像）`}
                        onClick={() => setAvatarTarget({ id: bot.id, name: bot.title })}
                      />
                      <i className={`step-dot ${running ? 'st-running' : locked ? 'st-waiting' : 'st-completed'}`} />
                      <span>{bot.title}</span>
                    </span>
                    <select
                      className="bot-inline-model"
                      aria-label={`${bot.title} 模型`}
                      value={bot.botModelId || ''}
                      disabled={busy || locked}
                      onChange={(e) => void run(async () => { await setBotModel(bot.id, e.target.value); })}
                    >
                      {!models.some((m) => m.id === bot.botModelId) && bot.botModelId && (
                        <option value={bot.botModelId}>{bot.botModelId}（已移除）</option>
                      )}
                      {models.map((m) => (
                        <option key={m.id} value={m.id}>{m.name}</option>
                      ))}
                    </select>
                    {running && <small className="bot-working">执行中</small>}
                    {reserved && <small className="bot-reserved">协作中</small>}
                    <div className="bot-roster-actions">
                      <button
                        type="button"
                        className="btn-ghost sm"
                        disabled={busy}
                        title="编辑 Bot 名称"
                        onClick={() => setEditingBot({ id: bot.id, name: bot.title })}
                      >
                        编辑
                      </button>
                      <button type="button" className="btn-outline sm" onClick={() => openBot(bot.id)}>打开</button>
                      <button
                        type="button"
                        className="btn-ghost sm danger-text"
                        disabled={busy || locked}
                        title="删除此 Bot"
                      onClick={() => void run(async () => {
                        await deleteBot(bot.id);
                        setHelperIDs((ids) => ids.filter((id) => id !== bot.id));
                        refreshAll();
                      })}
                      >
                        删除
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          </section>

          {lead && (
            <form className="bot-command" onSubmit={command}>
              <div className="project-bots-row">
                <h3>下达指令</h3>
                {bots.length > 1 && (
                  <div className="team-mode-tabs" role="tablist" aria-label="协作模式">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mode === 'pipeline'}
                      className={mode === 'pipeline' ? 'active' : ''}
                      onClick={() => setMode('pipeline')}
                    >
                      工程协作
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mode === 'deliberate'}
                      className={mode === 'deliberate' ? 'active' : ''}
                      onClick={() => setMode('deliberate')}
                    >
                      独立评议
                    </button>
                  </div>
                )}
              </div>
              {busyTeams.length > 0 && (
                <div className="team-busy-note" role="status">
                  <span>
                    已有 {busyTeams.length} 条协作占用部分 Bot；可用其余未占用 Bot 并行发起新协作
                    {mode === 'pipeline' ? '（自动启用独立 Worktree 隔离）' : ''}。
                  </span>
                </div>
              )}

              <label>{mode === 'deliberate' ? '发起 Bot（参与评议）' : '指挥官（下发任务并审查验收）'}
                <select value={lead?.id || ''} onChange={(e) => {
                  setSelectedLead(e.target.value);
                  setHelperIDs((ids) => ids.filter((id) => id !== e.target.value));
                }}>
                  {bots.map((bot) => (
                    <option key={bot.id} value={bot.id} disabled={!canHelp(bot) || isBotReserved(bot.id)}>
                      {bot.title}{!canHelp(bot) ? '（不支持只读）' : isBotReserved(bot.id) ? '（协作中）' : ''}
                    </option>
                  ))}
                </select>
              </label>

              {bots.length > 1 && (
                <fieldset>
                  <legend>{mode === 'deliberate' ? '同时参与独立评议的 Bot（勾选 1–3 个，背靠背并行输出）' : '协作人员（勾选 1–3 个：并行调查 + 开发实现，第一位负责开发）'}</legend>
                  <div className="bot-check-list">
                    {bots.filter((bot) => bot.id !== lead.id).map((bot) => {
                      const reserved = isBotReserved(bot.id);
                      return (
                        <label key={bot.id} className={`bot-check ${helperIDs.includes(bot.id) ? 'checked' : ''} ${!canHelp(bot) || reserved ? 'disabled' : ''}`}>
                          <input
                            type="checkbox" checked={helperIDs.includes(bot.id)}
                            disabled={!canHelp(bot) || reserved || (helpers.length >= 3 && !helperIDs.includes(bot.id))}
                            onChange={(event) => setHelperIDs((ids) => event.target.checked ? [...ids, bot.id] : ids.filter((id) => id !== bot.id))}
                          />
                          <CrewAvatar botId={bot.id} size={18} />
                          <span>{bot.title}{!canHelp(bot) ? '（不支持只读）' : reserved ? '（协作中）' : ''}</span>
                        </label>
                      );
                    })}
                  </div>
                </fieldset>
              )}

              {!!helpers.length && (
                <div className="team-mode-hint">
                  {mode === 'deliberate' ? (
                    <small>
                      {lead.title} 与 {helpers.map((h) => h.title).join('、')} 将在只读模式下并行独立作答，产出在主屏幕并排对比。
                    </small>
                  ) : (
                    <>
                      <small>
                        指挥官 {lead.title} 下发任务 → {helpers.map((h) => h.title).join('、')} 并行调查 → {helpers[0].title} 开发实现 → 指挥官 {lead.title} 审查（
                        {maxRework > 0
                          ? `若指出阻塞问题，自动返工最多 ${maxRework} 轮`
                          : '不自动返工，审查不通过时交你决定'}
                        ）。
                      </small>
                      <label className="bot-rework-limit">
                        <span>自动返工轮次</span>
                        <input
                          type="number"
                          min={0}
                          max={10}
                          step={1}
                          value={maxRework}
                          aria-label="自动返工轮次"
                          onChange={(e) => {
                            const next = Math.floor(Number(e.target.value));
                            setMaxRework(Number.isFinite(next) ? Math.min(10, Math.max(0, next)) : 0);
                          }}
                        />
                        <span>轮（0 表示不自动返工，最多 10 轮）</span>
                      </label>
                      <label className="bot-worktree-toggle">
                        <input
                          type="checkbox"
                          checked={effectiveUseWorktree}
                          disabled={mustIsolate}
                          onChange={(e) => setUseWorktree(e.target.checked)}
                        />
                        <span>
                          {mustIsolate
                            ? '已有工程协作在执行，新协作将自动在独立 Git Worktree 中开发，避免同时改动主目录'
                            : '在独立 Git Worktree 中开发（不改主目录，完成后一键合并；多个协作并行时互不干扰）'}
                        </span>
                      </label>
                      <small>
                        同一项目可同时运行多条协作：每条使用不同的 Bot 与独立 Worktree，完成后在协作记录中分别合并或丢弃。
                      </small>
                    </>
                  )}
                </div>
              )}

              {leadReadOnlyBlocked && (
                <p className="bot-error">
                  {mode === 'deliberate'
                    ? `「${lead.title}」的模型不支持只读模式，不能参与独立评议，请切换支持只读的 Bot。`
                    : `「${lead.title}」的模型不支持只读模式，不能担任指挥官（负责审查），请切换支持只读的 Bot。`}
                </p>
              )}
              {leadReserved && (
                <p className="bot-error">「{lead.title}」正在其他协作中，请切换未占用的 Bot 或先停止对应协作。</p>
              )}
              {helpersReserved && (
                <p className="bot-error">所选协作人员中包含正在协作的 Bot，请取消勾选或等其结束。</p>
              )}

              <label>{mode === 'deliberate' ? '评议议题' : '开发目标'}
                <textarea
                  rows={4}
                  value={goal}
                  maxLength={6000}
                  placeholder={mode === 'deliberate'
                    ? '输入希望多个 Bot 独立分析的架构方案、重构权衡或代码审查问题'
                    : '描述要实现的功能、范围和验收条件'}
                  onChange={(e) => setGoal(e.target.value)}
                />
              </label>

              <div className="project-bots-row bot-command-foot">
                <small className="bot-perm-note">{requireApproval ? '沿用安全审批' : '沿用当前完全访问设置'}</small>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={
                    busy || Boolean(lead.activeTaskId) || leadReserved || helpersReserved || leadReadOnlyBlocked || !goal.trim()
                  }
                >
                  {helpers.length ? (mode === 'deliberate' ? '开始独立评议' : '发令并开始协作') : '发给所选 Bot'}
                </button>
              </div>
            </form>
          )}
          {(error || loadError) && <p className="bot-error" role="alert">{error || loadError}</p>}
          <TeamHistory
            teams={teams}
            models={models}
            busy={busy}
            openBot={openBot}
            stopTeam={(teamId) => {
              void run(async () => { await engineCall('bot.team.cancel', { teamId }); reload(); });
            }}
            pauseTeam={(teamId) => {
              void run(async () => { await engineCall('bot.team.pause', { teamId }); reload(); });
            }}
            resumeTeam={(teamId) => {
              void run(async () => { await engineCall('bot.team.resume', { teamId }); reload(); });
            }}
            noteTeam={(teamId, text) => {
              void run(async () => { await engineCall('bot.team.note', { teamId, text }); reload(); });
            }}
            retryStep={(teamId, stepIndex) => {
              void run(async () => { await engineCall('bot.team.retryStep', { teamId, stepIndex }); reload(); });
            }}
            reworkTeam={(teamId, feedback) => {
              void run(async () => { await engineCall('bot.team.rework', { teamId, feedback }); reload(); });
            }}
            acceptTeam={(teamId) => {
              void run(async () => { await engineCall('bot.team.accept', { teamId }); reload(); });
            }}
            worktreeAction={(teamId, action) => {
              void run(async () => { await engineCall('bot.team.worktree', { teamId, action }); refreshAll(); });
            }}
          />
          <TeamArchiveHistory
            history={history}
            models={models}
            busy={busy}
            worktreeAction={(teamId, action) => {
              void run(async () => { await engineCall('bot.team.worktree', { teamId, action }); refreshAll(); });
            }}
          />
        </div>
      </section>
      {avatarTarget && (
        <CrewAvatarModal
          botId={avatarTarget.id}
          botName={avatarTarget.name}
          onClose={() => setAvatarTarget(null)}
        />
      )}
    </div>
  );
}
