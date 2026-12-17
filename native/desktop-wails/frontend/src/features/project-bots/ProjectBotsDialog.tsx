import { useEffect, useRef, useState, type FormEvent } from 'react';
import { engineCall } from '../../bridge';
import type { ChatRecord, ModelInfo, ProjectRecord } from '../../types';
import { BotModelFields } from './BotModelFields';
import { TeamHistory } from './TeamHistory';
import { isActiveTeam, type TeamRun } from './useProjectTeams';
import './projectBots.css';

interface Props {
  project: ProjectRecord;
  bots: ChatRecord[];
  models: ModelInfo[];
  teams: TeamRun[];
  loadError?: string;
  requireApproval: boolean;
  createBot: (input: { projectId: string; modelId: string; name: string }) => Promise<ChatRecord>;
  sendBotCommand: (chatId: string, goal: string) => Promise<boolean>;
  openBot: (chatId: string) => void;
  openSettings: () => void;
  reload: () => void;
  close: () => void;
}

export function ProjectBotsDialog({
  project, bots, models, teams, loadError, requireApproval, createBot, sendBotCommand, openBot, openSettings, reload, close,
}: Props) {
  const [creating, setCreating] = useState(bots.length === 0);
  const [name, setName] = useState('');
  const [selectedModel, setSelectedModel] = useState('');
  const [selectedLead, setSelectedLead] = useState('');
  const [helperIDs, setHelperIDs] = useState<string[]>([]);
  const [goal, setGoal] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lastRequest = useRef<{ payload: string; id: string }>(null);
  const lead = bots.find((bot) => bot.id === selectedLead) || bots[0];
  const modelId = selectedModel;
  const canHelp = (bot: ChatRecord) => {
    const model = models.find((item) => item.id === bot.botModelId);
    return !bot.botModelId?.startsWith('cli:') || Boolean(model?.cliCanReview);
  };
  const helpers = bots.filter((bot) => bot.id !== lead?.id && helperIDs.includes(bot.id) && canHelp(bot));
  const activeTeams = teams.filter(isActiveTeam);
  const leadReserved = activeTeams.some((team) => team.steps.some((step) => step.chatId === lead?.id));
  const modelName = (id: string) => models.find((model) => model.id === id)?.name || id;

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) close();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [busy, close]);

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

  function addBot(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      const bot = await createBot({ projectId: project.id, name: name.trim(), modelId });
      setSelectedLead(bot.id);
      setHelperIDs((ids) => ids.filter((id) => id !== bot.id));
      setName('');
      setCreating(false);
    });
  }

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
      const params = {
        projectId: project.id, leadId: lead.id, helperIds: helpers.map((bot) => bot.id), goal: text, requireApproval,
      };
      const payload = JSON.stringify(params);
      if (lastRequest.current?.payload !== payload) lastRequest.current = { payload, id: crypto.randomUUID() };
      await engineCall('bot.team.start', { ...params, requestId: lastRequest.current.id });
      lastRequest.current = null;
      setGoal('');
      reload();
    });
  }

  return (
    <div className="modal-backdrop" onMouseDown={() => { if (!busy) close(); }}>
      <section className="project-bots" role="dialog" aria-modal="true" aria-label="Bot 指挥台" onMouseDown={(e) => e.stopPropagation()}>
        <header>
          <div><h2>Bot 指挥台</h2><small title={project.path}>{project.name}</small></div>
          <button className="btn-ghost sm" disabled={busy} onClick={close}>关闭</button>
        </header>
        <div className="project-bots-body">
          <div className="project-bots-row">
            <h3>项目 Bot</h3>
            <button type="button" className="btn-outline sm" onClick={() => setCreating((value) => !value)}>新建 Bot</button>
          </div>
          {creating && (
            <form className="bot-new" onSubmit={addBot}>
              <label>名称<input autoFocus value={name} maxLength={80} placeholder="例如 代码审查" onChange={(e) => setName(e.target.value)} /></label>
              <BotModelFields projectId={project.id} models={models} modelId={modelId} selectModel={setSelectedModel} openSettings={openSettings} />
              <div className="project-bots-row">
                <button type="submit" className="btn-primary sm" disabled={busy || !name.trim() || !modelId}>创建</button>
              </div>
            </form>
          )}
          {bots.length > 0 && (
            <ul className="bot-roster">
              {bots.map((bot) => (
                <li key={bot.id}>
                  <span title={bot.title}>{bot.title}</span>
                  <small title={bot.botModelId}>{modelName(bot.botModelId || '')}</small>
                  {bot.activeTaskId && <small className="bot-working">执行中</small>}
                  <button type="button" className="btn-ghost sm" onClick={() => openBot(bot.id)}>打开</button>
                </li>
              ))}
            </ul>
          )}

          {lead && (
            <form className="bot-command" onSubmit={command}>
              <h3>下达指令</h3>
              <label>主 Bot
                <select value={lead.id} onChange={(e) => {
                  setSelectedLead(e.target.value);
                  setHelperIDs((ids) => ids.filter((id) => id !== e.target.value));
                }}>
                  {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.title}</option>)}
                </select>
              </label>
              {bots.length > 1 && (
                <fieldset>
                  <legend>协作助手</legend>
                  {bots.filter((bot) => bot.id !== lead.id).map((bot) => (
                    <label key={bot.id} className="bot-check">
                      <input
                        type="checkbox" checked={helperIDs.includes(bot.id)}
                        disabled={!canHelp(bot) || (helpers.length >= 3 && !helperIDs.includes(bot.id))}
                        onChange={(event) => setHelperIDs((ids) => event.target.checked ? [...ids, bot.id] : ids.filter((id) => id !== bot.id))}
                      />
                      {bot.title}{!canHelp(bot) && '（仅主 Bot）'}
                    </label>
                  ))}
                </fieldset>
              )}
              {!!helpers.length && <small>助手并行调查，主 Bot 开发，由 {helpers[0].title} 独立复核。</small>}
              <label>开发目标
                <textarea rows={4} value={goal} maxLength={6000} placeholder="描述要实现的功能、范围和验收条件" onChange={(e) => setGoal(e.target.value)} />
              </label>
              <div className="project-bots-row">
                <small>{requireApproval ? '沿用安全审批' : '沿用当前完全访问设置'}</small>
                <button type="submit" className="btn-primary sm" disabled={busy || Boolean(lead.activeTaskId) || leadReserved || (helpers.length > 0 && activeTeams.length > 0) || !goal.trim()}>
                  {helpers.length ? '发令并开始协作' : '发给主 Bot'}
                </button>
              </div>
            </form>
          )}
          {(error || loadError) && <p className="bot-error" role="alert">{error || loadError}</p>}
          <TeamHistory teams={teams} busy={busy} openBot={openBot} stopTeam={(teamId) => {
            void run(async () => { await engineCall('bot.team.cancel', { teamId }); reload(); });
          }} />
        </div>
      </section>
    </div>
  );
}
