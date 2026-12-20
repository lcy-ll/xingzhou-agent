/** 项目页与项目设置弹窗：展示「会话 / 工作流任务」并维护名称、分组、置顶、归档、脚本、默认工作树与排序。 */

import { useEffect, useState } from 'react';
import type { ChatRecord, ModelInfo, ProjectRecord } from '../../types';
import type { ProjectMeta, WorkflowTaskRecord } from './types';
import { WorkflowPlanner } from '../workflows/WorkflowPlanner';
import type { WorkflowPlanResult } from '../workflows/types';

interface Props {
  project: ProjectRecord;
  meta?: ProjectMeta;
  chats: ChatRecord[];
  tasks: WorkflowTaskRecord[];
  models: ModelInfo[];
  onNewChat: (projectId: string) => void;
  onSelectChat: (chatId: string) => void;
  onRenameProject: (projectId: string, name: string) => void;
  onUpsertMeta: (meta: ProjectMeta) => Promise<ProjectMeta>;
  /** 项目内生成的工作流草稿打开到工作流编辑器确认。 */
  onOpenWorkflowDraft?: (draft: { name: string; yaml: string }) => void;
}

export function ProjectPage({
  project,
  meta,
  chats,
  tasks,
  models,
  onNewChat,
  onSelectChat,
  onRenameProject,
  onUpsertMeta,
  onOpenWorkflowDraft,
}: Props) {
  const [tab, setTab] = useState<'sessions' | 'tasks'>('sessions');
  const [settingsOpen, setSettingsOpen] = useState(false);

  const currentMeta: ProjectMeta = meta || {
    path: project.path,
    name: project.name,
    icon: {},
    folders: [project.path],
    groupId: '',
    pinnedAt: null,
    archivedAt: null,
    scripts: [],
    worktreeDefault: false,
    sessionSort: 'updated_desc',
    settings: {},
  };

  const [draftName, setDraftName] = useState(currentMeta.name || project.name);
  const [draftGroup, setDraftGroup] = useState(currentMeta.groupId || '');
  const [draftSort, setDraftSort] = useState<ProjectMeta['sessionSort']>(currentMeta.sessionSort || 'updated_desc');
  const [draftWorktree, setDraftWorktree] = useState(Boolean(currentMeta.worktreeDefault));
  const [draftPinned, setDraftPinned] = useState(Boolean(currentMeta.pinnedAt));
  const [draftArchived, setDraftArchived] = useState(Boolean(currentMeta.archivedAt));
  const [draftModelOverride, setDraftModelOverride] = useState(currentMeta.settings?.modelOverride || '');
  const [saving, setSaving] = useState(false);

  // 切换项目或元数据异步更新时重置表单，避免把上一个项目的配置写入当前项目。
  useEffect(() => {
    const m: ProjectMeta = meta || {
      path: project.path,
      name: project.name,
      icon: {},
      folders: [project.path],
      groupId: '',
      pinnedAt: null,
      archivedAt: null,
      scripts: [],
      worktreeDefault: false,
      sessionSort: 'updated_desc',
      settings: {},
    };
    setDraftName(m.name || project.name);
    setDraftGroup(m.groupId || '');
    setDraftSort(m.sessionSort || 'updated_desc');
    setDraftWorktree(Boolean(m.worktreeDefault));
    setDraftPinned(Boolean(m.pinnedAt));
    setDraftArchived(Boolean(m.archivedAt));
    setDraftModelOverride(m.settings?.modelOverride || '');
  }, [project.id, project.name, meta]);

  const sortedChats = [...chats].sort((a, b) => {
    if (draftSort === 'title_asc') return (a.title || '').localeCompare(b.title || '');
    if (draftSort === 'created_desc') return (b.createdAt || '').localeCompare(a.createdAt || '');
    return (b.updatedAt || '').localeCompare(a.updatedAt || '');
  });

  const handleSaveMeta = async () => {
    setSaving(true);
    try {
      const cleanName = draftName.trim() || project.name;
      if (cleanName !== project.name) onRenameProject(project.id, cleanName);
      await onUpsertMeta({
        ...currentMeta,
        path: project.path,
        name: cleanName,
        groupId: draftGroup.trim(),
        sessionSort: draftSort,
        worktreeDefault: draftWorktree,
        pinnedAt: draftPinned ? currentMeta.pinnedAt || new Date().toISOString() : null,
        archivedAt: draftArchived ? currentMeta.archivedAt || new Date().toISOString() : null,
        settings: {
          ...currentMeta.settings,
          modelOverride: draftModelOverride || undefined,
        },
      });
      setSettingsOpen(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="wb-page">
      <div className="wb-page-inner">
        <header className="wb-page-head">
          <div>
            <h1>{project.name}</h1>
            <p>{project.path}</p>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="wb-btn-ghost" onClick={() => setSettingsOpen((v) => !v)}>
              {settingsOpen ? '收起设置' : '项目设置'}
            </button>
            <button type="button" className="wb-btn-ink" onClick={() => onNewChat(project.id)}>
              ＋ 新建会话
            </button>
          </div>
        </header>

        {settingsOpen && (
          <section className="wb-section">
            <h2 className="wb-section-title">项目设置</h2>
            <div className="wb-row-2">
              <div className="wb-field">
                <label>项目名称</label>
                <input
                  type="text"
                  className="wb-input"
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                />
              </div>
              <div className="wb-field">
                <label>项目分组</label>
                <input
                  type="text"
                  className="wb-input"
                  placeholder="可选，例如：核心产品"
                  value={draftGroup}
                  onChange={(e) => setDraftGroup(e.target.value)}
                />
              </div>
            </div>
            <div className="wb-row-2">
              <div className="wb-field">
                <label>会话排序</label>
                <select
                  className="wb-select"
                  value={draftSort}
                  onChange={(e) => setDraftSort(e.target.value as ProjectMeta['sessionSort'])}
                >
                  <option value="updated_desc">最近活跃优先</option>
                  <option value="created_desc">创建时间倒序</option>
                  <option value="title_asc">标题字母序</option>
                </select>
              </div>
              <div className="wb-field">
                <label>项目级模型覆盖</label>
                <select
                  className="wb-select"
                  value={draftModelOverride}
                  onChange={(e) => setDraftModelOverride(e.target.value)}
                >
                  <option value="">跟随全局默认</option>
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name || m.id}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12.5, color: 'var(--dim)' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={draftWorktree}
                  onChange={(e) => setDraftWorktree(e.target.checked)}
                />
                默认使用 Worktree 隔离
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={draftPinned}
                  onChange={(e) => setDraftPinned(e.target.checked)}
                />
                置顶项目
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={draftArchived}
                  onChange={(e) => setDraftArchived(e.target.checked)}
                />
                归档项目
              </label>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="wb-btn-ghost" onClick={() => setSettingsOpen(false)}>
                取消
              </button>
              <button type="button" className="wb-btn-ink" disabled={saving} onClick={() => void handleSaveMeta()}>
                {saving ? '保存中…' : '保存项目设置'}
              </button>
            </div>
          </section>
        )}

        <div className="wb-seg" role="tablist" aria-label="项目内容">
          <button
            type="button"
            className={tab === 'sessions' ? 'active' : ''}
            onClick={() => setTab('sessions')}
          >
            对话（{sortedChats.length}）
          </button>
          <button
            type="button"
            className={tab === 'tasks' ? 'active' : ''}
            onClick={() => setTab('tasks')}
          >
            工作流（{tasks.length}）
          </button>
        </div>

        {tab === 'sessions' ? (
          sortedChats.length === 0 ? (
            <div className="wb-empty">该项目还没有会话，点击右上角「新建会话」开始。</div>
          ) : (
            <div className="wb-grant-list">
              {sortedChats.map((c) => (
                <div
                  key={c.id}
                  className="wb-list-card"
                  style={{ cursor: 'pointer' }}
                  onClick={() => onSelectChat(c.id)}
                >
                  <div className="wb-list-card-main">
                    <strong style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      {c.title || '新聊天'}
                      {c.botModelId && <span className="sb-bot-tag">Bot</span>}
                    </strong>
                    <small>{c.updatedAt}</small>
                  </div>
                </div>
              ))}
            </div>
          )
        ) : (
          <>
            {onOpenWorkflowDraft && (
              <WorkflowPlanner
                compact
                defaultModelId={currentMeta.settings?.modelOverride || models[0]?.id}
                onGenerated={(result: WorkflowPlanResult) =>
                  onOpenWorkflowDraft({ name: result.name, yaml: result.yaml })
                }
              />
            )}
            {tasks.length === 0 ? (
              <div className="wb-empty">暂无工作流任务。先在上方描述流程生成一条工作流，再启动任务。</div>
            ) : (
              <div className="wb-grant-list">
                {tasks.map((t) => (
                  <div key={t.id} className="wb-list-card">
                    <div className="wb-list-card-main">
                      <strong>{t.title}</strong>
                      <small>{t.status}</small>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
