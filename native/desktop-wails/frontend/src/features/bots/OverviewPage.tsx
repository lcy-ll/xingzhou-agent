/** 概览页：汇总 Bot、项目、群聊、工作流与定时任务状态并提供快捷入口。 */

import type { ProjectRecord } from '../../types';
import type { GroupInfo } from '../group-chat/types';
import { BotAvatarBadge } from './BotAvatarBadge';
import type { BotChatRecord, BotRecord, RoutineRecord, WorkflowRecord } from './types';

interface Props {
  bots: BotRecord[];
  projects: ProjectRecord[];
  groups: GroupInfo[];
  workflows: WorkflowRecord[];
  routines: RoutineRecord[];
  botConversations?: Record<string, BotChatRecord[]>;
  onNewBot: () => void;
  onNewGroup?: () => void;
  onOpenBot: (botId: string) => void;
  onOpenProject: (projectId: string) => void;
  onOpenWorkflows: () => void;
  onOpenRoutines?: () => void;
  onOpenGroup?: (groupId: string) => void;
}

const STATUS_TEXT: Record<string, string> = {
  idle: '空闲',
  running: '运行中',
  needs_you: '等待你',
  paused: '已暂停',
};

export function OverviewPage({
  bots,
  projects,
  groups,
  workflows,
  routines,
  botConversations = {},
  onNewBot,
  onNewGroup,
  onOpenBot,
  onOpenProject,
  onOpenWorkflows,
  onOpenRoutines,
  onOpenGroup,
}: Props) {
  const runningBots = bots.filter((b) => !b.paused && b.runtimeStatus === 'running').length;
  const pausedBots = bots.filter((b) => b.paused).length;
  const enabledRoutines = routines.filter((r) => r.enabled).length;
  const sortedBots = [...bots].sort((a, b) => {
    const rank = (x: BotRecord) => (x.paused ? 3 : x.runtimeStatus === 'running' ? 0 : x.runtimeStatus === 'needs_you' ? 1 : 2);
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return (b.updatedAt || '').localeCompare(a.updatedAt || '');
  });

  return (
    <div className="wb-page">
      <div className="wb-page-inner">
        <header className="wb-page-head">
          <div>
            <h1>概览</h1>
            <p>统一管理项目、Bot、群聊、工作流与定时任务。</p>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {onNewGroup && (
              <button type="button" className="wb-btn-ghost" onClick={onNewGroup}>
                新建群聊
              </button>
            )}
            <button type="button" className="wb-btn-ghost" onClick={onOpenWorkflows}>
              工作流
            </button>
            {onOpenRoutines && (
              <button type="button" className="wb-btn-ghost" onClick={onOpenRoutines}>
                定时任务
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
            <small>
              运行中 {runningBots}
              {pausedBots > 0 ? ` · 已暂停 ${pausedBots}` : ''}
            </small>
          </div>
          <div className="wb-stat-card">
            <span>项目</span>
            <strong>{projects.length}</strong>
            <small>{groups.length} 个群聊</small>
          </div>
          <div className="wb-stat-card">
            <span>工作流</span>
            <strong>{workflows.length}</strong>
            <small>已启用 {workflows.filter((w) => w.enabled).length}</small>
          </div>
          <div className="wb-stat-card">
            <span>定时任务</span>
            <strong>{routines.length}</strong>
            <small>已启用 {enabledRoutines}</small>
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
              {sortedBots.map((b) => {
                const st = b.paused ? 'paused' : b.runtimeStatus || 'idle';
                const chats = (botConversations[b.id] || []).filter((c) => !c.archived);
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
                        <small>
                          {chats.length} 个对话 · {b.model || '默认模型'} · {b.grants?.length ?? 0} 项授权
                        </small>
                      </div>
                    </div>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flex: '0 0 auto' }}>
                      <small style={{ color: 'var(--dimmer)', fontSize: 11.5 }}>{STATUS_TEXT[st] || st}</small>
                      <span className={`status-dot ${st}`} title={STATUS_TEXT[st] || st} />
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {(groups.length > 0) && (
          <section className="wb-section">
            <div className="wb-section-head">
              <h2 className="wb-section-title">群聊（{groups.length}）</h2>
              {onNewGroup && (
                <button type="button" className="wb-btn-ghost" onClick={onNewGroup}>
                  新建群聊
                </button>
              )}
            </div>
            <div className="wb-grant-list">
              {groups.map((g) => (
                <div
                  key={g.id}
                  className="wb-list-card"
                  style={{ cursor: onOpenGroup ? 'pointer' : undefined }}
                  onClick={() => onOpenGroup?.(g.id)}
                >
                  <div className="wb-list-card-main">
                    <strong>{g.name}</strong>
                    <small>
                      {g.members?.length ?? 0} 位成员{g.latestPreview ? ` · ${g.latestPreview}` : ''}
                    </small>
                  </div>
                  {g.running && <span className="status-dot running" title="运行中" />}
                </div>
              ))}
            </div>
          </section>
        )}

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

        {routines.length > 0 && (
          <section className="wb-section">
            <div className="wb-section-head">
              <h2 className="wb-section-title">定时任务（{routines.length}）</h2>
              {onOpenRoutines && (
                <button type="button" className="wb-btn-ghost" onClick={onOpenRoutines}>
                  管理全部
                </button>
              )}
            </div>
            <div className="wb-grant-list">
              {routines.slice(0, 6).map((r) => (
                <div key={r.id} className="wb-list-card" onClick={() => onOpenRoutines?.()} style={{ cursor: onOpenRoutines ? 'pointer' : undefined }}>
                  <div className="wb-list-card-main">
                    <strong>{r.name || '未命名任务'}</strong>
                    <small>
                      {r.schedule || '按计划运行'} · {r.enabled ? '已启用' : '已停用'}
                      {r.target?.botId ? ` · Bot ${bots.find((b) => b.id === r.target.botId)?.name || r.target.botId}` : ''}
                      {r.target?.projectNone ? ' · 无项目' : ''}
                    </small>
                  </div>
                  <span className={`status-dot ${r.enabled ? 'idle' : 'paused'}`} />
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
