import { isActiveTeam, type TeamRun } from './useProjectTeams';

const teamStatus: Record<string, string> = {
  investigating: '并行调查',
  implementing: '正在开发',
  reviewing: '独立复核',
  completed: '协作结束',
  failed: '执行有中断',
  cancelled: '已停止',
  interrupted: '引擎已中断',
};

const role: Record<string, string> = {
  investigator: '调查',
  implementer: '实现',
  reviewer: '复核',
};

const stepStatus: Record<string, string> = {
  queued: '等待',
  running: '执行中',
  waiting: '等待确认',
  completed: '已交付',
  failed: '失败',
  cancelled: '已停止',
  interrupted: '已中断',
  skipped: '未开始',
  unavailable: '会话已移除',
};

interface Props {
  teams: TeamRun[];
  busy: boolean;
  openBot: (chatId: string) => void;
  stopTeam: (teamId: string) => void;
}

export function TeamHistory({ teams, busy, openBot, stopTeam }: Props) {
  if (!teams.length) return null;
  return (
    <section className="bot-run-list" aria-label="协作记录">
      <h3>协作记录</h3>
      {teams.map((team) => (
        <details className="bot-run" key={team.id} open={isActiveTeam(team) || undefined}>
          <summary>
            <span>{team.goal}</span>
            <small>{teamStatus[team.status] || team.status}</small>
          </summary>
          {team.error && <p className="bot-error">{team.error}</p>}
          <ul>
            {team.steps.map((step) => (
              <li key={step.chatId + step.role}>
                <span>{role[step.role]} · {step.name}</span>
                <small>{stepStatus[step.status] || step.status}</small>
                {step.taskId && step.status !== 'unavailable' && (
                  <button type="button" className="btn-ghost sm" onClick={() => openBot(step.chatId)}>查看会话</button>
                )}
              </li>
            ))}
          </ul>
          {isActiveTeam(team) && (
            <button type="button" className="btn-outline sm" disabled={busy} onClick={() => stopTeam(team.id)}>停止协作</button>
          )}
        </details>
      ))}
    </section>
  );
}
