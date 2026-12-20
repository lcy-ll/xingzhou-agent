/** 概览页：汇总 Bot、项目、群聊、工作流与例行任务状态并提供快捷入口。 */

import type { ProjectRecord } from '../../types';
import type { GroupInfo } from '../group-chat/types';
import { BotAvatarBadge } from './BotAvatarBadge';
import type { BotRecord, RoutineRecord, WorkflowRecord } from './types';

interface Props {
  bots: BotRecord[];
  projects: ProjectRecord[];
  groups: GroupInfo[];
  workflows: WorkflowRecord[];
  routines: RoutineRecord[];
  onNewBot: () => void;
  onNewGroup?: () => void;
  onOpenBot: (botId: string) => void;
  onOpenProject: (projectId: string) => void;
  onOpenWorkflows: () => void;
}

export function OverviewPage({
  bots,
  projects,
  groups,
  workflows,
  routines,
  onNewBot,
  onNewGroup,
  onOpenBot,
  onOpenProject,
  onOpenWorkflows,
}: Props) {
  return (
    <div className="wb-page">
      <div className="wb-page-inner">
        <header className="wb-page-head">
          <div>
            <h1>概览</h1>
            <p>统一管理项目、Bot、群聊、工作流与例行任务。</p>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            {onNewGroup && (
              <button type="button" className="wb-btn-ghost" onClick={onNewGroup}>
                新建群聊
              </button>
            )}
            <button type="button" className="wb-btn-ink" onClick={onNewBot}>
              ＋ 新建 Bot
            </button>
          </div>
        </header>

        <div className="wb-stat-grid">
          <div className="wb-stat-card">
            <span>Bots</span>
            <strong>{bots.length}</strong>
          </div>
          <div className="wb-stat-card">
            <span>项目</span>
            <strong>{projects.length}</strong>
          </div>
          <div className="wb-stat-card">
            <span>群聊</span>
            <strong>{groups.length}</strong>
          </div>
          <div className="wb-stat-card">
            <span>工作流 / 例行</span>
            <strong>
              {workflows.length} / {routines.length}
            </strong>
          </div>
        </div>

        <section className="wb-section">
          <div className="wb-section-head">
            <h2 className="wb-section-title">Bots</h2>
            <button type="button" className="wb-btn-ghost" onClick={onNewBot}>
              新建
            </button>
          </div>
          {bots.length === 0 ? (
            <div className="wb-empty">
              <strong>还没有 Bot</strong>
              点击右上角「新建 Bot」，配置身份、ROLE.md 与可访问资源。
            </div>
          ) : (
            <div className="wb-grant-list">
              {bots.map((b) => {
                const st = b.paused ? 'paused' : b.runtimeStatus || 'idle';
                return (
                  <div
                    key={b.id}
                    className="wb-list-card"
                    style={{ cursor: 'pointer' }}
                    onClick={() => onOpenBot(b.id)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                      <BotAvatarBadge avatar={b.avatar} name={b.name} size={28} />
                      <div className="wb-list-card-main">
                        <strong>
                          {b.name} <small style={{ fontWeight: 400 }}>@{b.handle}</small>
                        </strong>
                        <small>{b.description || '未填写简介'}</small>
                      </div>
                    </div>
                    <span className={`status-dot ${st}`} title={st} />
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="wb-section">
          <div className="wb-section-head">
            <h2 className="wb-section-title">项目</h2>
            <button type="button" className="wb-btn-ghost" onClick={onOpenWorkflows}>
              查看工作流
            </button>
          </div>
          {projects.length === 0 ? (
            <div className="wb-empty">暂无已绑定项目，可从左侧「项目」区添加本地文件夹。</div>
          ) : (
            <div className="wb-grant-list">
              {projects.map((p) => (
                <div
                  key={p.id}
                  className="wb-list-card"
                  style={{ cursor: 'pointer' }}
                  onClick={() => onOpenProject(p.id)}
                >
                  <div className="wb-list-card-main">
                    <strong>{p.name}</strong>
                    <small>{p.path}</small>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
