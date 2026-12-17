/** 指挥台历史记录：展示已删除的 Bot / 会话与因参与 Bot 被删除而归档的协作（只读查看）。 */

import type { ModelInfo } from '../../types';
import { IconChevronRight } from '../../components/Icons';
import { TeamHistory } from './TeamHistory';
import type { TeamHistoryResult } from './useProjectTeams';
import './projectBots.css';

/** 历史记录区块属性。 */
interface Props {
  history: TeamHistoryResult;
  models?: ModelInfo[];
  busy: boolean;
  worktreeAction?: (teamId: string, action: 'merge' | 'discard') => void;
}

/** 将删除时间格式化为本地「月-日 时:分」；旧记录没有时间时返回空串。 */
function formatDeletedAt(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime()) || date.getFullYear() < 2000) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 渲染可折叠的项目历史记录：已删除的 Bot/会话列表 + 归档协作卡片。 */
export function TeamArchiveHistory({ history, models = [], busy, worktreeAction }: Props) {
  const teams = history.teams || [];
  const deletedChats = history.deletedChats || [];
  if (!teams.length && !deletedChats.length) return null;
  const modelName = (id?: string) => (id ? models.find((m) => m.id === id)?.name || id : '');
  const countParts: string[] = [];
  if (deletedChats.length) countParts.push(`已删除 Bot ${deletedChats.length}`);
  if (teams.length) countParts.push(`归档协作 ${teams.length}`);

  return (
    <details className="bot-archive">
      <summary>
        <span className="bot-run-chevron"><IconChevronRight className="ico sm" /></span>
        <strong className="bot-archive-title">历史记录</strong>
        <span className="bot-archive-count">{countParts.join(' · ')}</span>
        <span className="bot-archive-hint">已删除的 Bot 与归档协作，仅在此查看</span>
      </summary>
      <div className="bot-archive-body">
        {deletedChats.length > 0 && (
          <div className="bot-archive-section">
            <h4>已删除的 Bot / 会话</h4>
            <ul className="bot-deleted-list">
              {deletedChats.map((item) => {
                const when = formatDeletedAt(item.deletedAt);
                return (
                  <li key={item.chatId}>
                    <strong title={item.title}>{item.title || '未命名会话'}</strong>
                    {item.modelId ? <small>{modelName(item.modelId)}</small> : <small>普通会话</small>}
                    <small className="bot-deleted-time">{when ? `${when} 删除` : '已删除'}</small>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {teams.length > 0 && (
          <div className="bot-archive-section">
            <TeamHistory
              teams={teams}
              models={models}
              busy={busy}
              title="归档协作"
              readOnly
              worktreeAction={worktreeAction}
            />
          </div>
        )}
      </div>
    </details>
  );
}
