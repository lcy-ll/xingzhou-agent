/** 项目页：汇总项目对话、工作流任务、工作会话与 Bot 成员，并维护名称、分组、图标、文件夹、脚本、排序、模型覆盖、工作树、置顶与归档。 */

import { useEffect, useState } from 'react';
import type { ChatRecord, ModelInfo, ProjectRecord } from '../../types';
import type { BotRecord, ProjectMeta, ProjectScript, SessionRecord, WorkflowTaskRecord } from './types';
import { WorkflowPlanner } from '../workflows/WorkflowPlanner';
import type { WorkflowPlanResult } from '../workflows/types';
import { BotAvatarBadge } from './BotAvatarBadge';

interface Props {
  project: ProjectRecord;
  meta?: ProjectMeta;
  chats: ChatRecord[];
  tasks: WorkflowTaskRecord[];
  models: ModelInfo[];
  bots?: BotRecord[];
  workSessions?: SessionRecord[];
  onNewChat: (projectId: string) => void;
  onSelectChat: (chatId: string) => void;
  onRenameProject: (projectId: string, name: string) => void;
  onUpsertMeta: (meta: ProjectMeta) => Promise<ProjectMeta>;
  /** 项目内生成的工作流草稿打开到工作流编辑器确认。 */
  onOpenWorkflowDraft?: (draft: { name: string; yaml: string }) => void;
  /** 规划器命中已有工作流时，直接打开对应工作流的执行蓝图而不是另存新草稿。 */
  onOpenWorkflowBlueprint?: (workflowId: string) => void;
  onSelectWorkflowTask?: (taskId: string) => void;
  onOpenBot?: (botId: string) => void;
  onOpenWorkSession?: (session: SessionRecord) => void;
}

/** 将 ISO 时间格式化为本地「YYYY-MM-DD HH:mm」，避免项目页直接暴露原始 UTC 字符串。 */
function formatStamp(value?: string | null): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value.slice(0, 16).replace('T', ' ');
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const EMPTY_META = (project: ProjectRecord): ProjectMeta => ({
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
});

const TASK_STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  done: '已完成',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  needs_you: '等待你',
  pending: '待运行',
};

const SESSION_STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  done: '已完成',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  idle: '空闲',
};

export function ProjectPage({
  project,
  meta,
  chats,
  tasks,
  models,
  bots = [],
  workSessions = [],
  onNewChat,
  onSelectChat,
  onRenameProject,
  onUpsertMeta,
  onOpenWorkflowDraft,
  onOpenWorkflowBlueprint,
  onSelectWorkflowTask,
  onOpenBot,
  onOpenWorkSession,
}: Props) {
  const [tab, setTab] = useState<'sessions' | 'tasks' | 'work' | 'bots'>('sessions');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notice, setNotice] = useState('');

  const currentMeta: ProjectMeta = meta || EMPTY_META(project);

  const [draftName, setDraftName] = useState(currentMeta.name || project.name);
  const [draftGroup, setDraftGroup] = useState(currentMeta.groupId || '');
  const [draftSort, setDraftSort] = useState<ProjectMeta['sessionSort']>(currentMeta.sessionSort || 'updated_desc');
  const [draftWorktree, setDraftWorktree] = useState(Boolean(currentMeta.worktreeDefault));
  const [draftPinned, setDraftPinned] = useState(Boolean(currentMeta.pinnedAt));
  const [draftArchived, setDraftArchived] = useState(Boolean(currentMeta.archivedAt));
  const [draftModelOverride, setDraftModelOverride] = useState(currentMeta.settings?.modelOverride || '');
  const [draftIcon, setDraftIcon] = useState(currentMeta.icon?.value || '');
  const [draftFolders, setDraftFolders] = useState<string[]>(currentMeta.folders || []);
  const [draftScripts, setDraftScripts] = useState<ProjectScript[]>(currentMeta.scripts || []);
  const [draftMcpNote, setDraftMcpNote] = useState(currentMeta.settings?.mcpNote || '');
  const [folderInput, setFolderInput] = useState('');
  const [scriptName, setScriptName] = useState('');
  const [scriptCmd, setScriptCmd] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');

  // 用当前项目元数据重置项目设置表单草稿（切换项目、异步更新或取消编辑时调用）。
  const resetDraft = (m: ProjectMeta, projectName = project.name) => {
    setDraftName(m.name || projectName);
    setDraftGroup(m.groupId || '');
    setDraftSort(m.sessionSort || 'updated_desc');
    setDraftWorktree(Boolean(m.worktreeDefault));
    setDraftPinned(Boolean(m.pinnedAt));
    setDraftArchived(Boolean(m.archivedAt));
    setDraftModelOverride(m.settings?.modelOverride || '');
    setDraftIcon(m.icon?.value || '');
    setDraftFolders(m.folders || []);
    setDraftScripts(m.scripts || []);
    setDraftMcpNote(m.settings?.mcpNote || '');
  };

  // 切换项目或元数据异步更新时重置表单，避免把上一个项目的配置写入当前项目。
  useEffect(() => {
    const m: ProjectMeta = meta || EMPTY_META(project);
    resetDraft(m);
    setFolderInput('');
    setScriptName('');
    setScriptCmd('');
    setSaveError('');
    setNotice('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, project.name, meta]);

  const sortedChats = [...chats].sort((a, b) => {
    if (draftSort === 'title_asc') return (a.title || '').localeCompare(b.title || '');
    if (draftSort === 'created_desc') return (b.createdAt || '').localeCompare(a.createdAt || '');
    return (b.updatedAt || '').localeCompare(a.updatedAt || '');
  });

  const normProjPath = project.path.replace(/\/+$/, '');
  const projWork = workSessions.filter((s) => (s.projectPath || '').replace(/\/+$/, '') === normProjPath);
  const memberBotIds = new Set<string>();
  for (const c of chats) if (c.botModelId) memberBotIds.add(c.botModelId);
  for (const s of projWork) if (s.botId) memberBotIds.add(s.botId);
  const memberBots = bots.filter((b) => memberBotIds.has(b.id));

  const handleSaveMeta = async () => {
    setSaving(true);
    setSaveError('');
    try {
      const cleanName = draftName.trim() || project.name;
      if (cleanName !== project.name) onRenameProject(project.id, cleanName);
      const folders = draftFolders.map((f) => f.trim()).filter(Boolean);
      await onUpsertMeta({
        ...currentMeta,
        path: project.path,
        name: cleanName,
        icon: { ...currentMeta.icon, kind: draftIcon ? 'emoji' : '', value: draftIcon.trim() },
        folders: folders.length > 0 ? folders : [project.path],
        groupId: draftGroup.trim(),
        sessionSort: draftSort,
        worktreeDefault: draftWorktree,
        pinnedAt: draftPinned ? currentMeta.pinnedAt || new Date().toISOString() : null,
        archivedAt: draftArchived ? currentMeta.archivedAt || new Date().toISOString() : null,
        scripts: draftScripts,
        settings: {
          ...currentMeta.settings,
          modelOverride: draftModelOverride || undefined,
          mcpNote: draftMcpNote.trim() || undefined,
        },
      });
      setSettingsOpen(false);
      setNotice('项目设置已保存。');
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : '保存项目设置失败');
    } finally {
      setSaving(false);
    }
  };

  const addFolder = () => {
    const value = folderInput.trim();
    if (!value) return;
    if (draftFolders.includes(value)) {
      setFolderInput('');
      return;
    }
    setDraftFolders((prev) => [...prev, value]);
    setFolderInput('');
  };

  const addScript = () => {
    const name = scriptName.trim();
    const command = scriptCmd.trim();
    if (!name || !command) return;
    setDraftScripts((prev) => [...prev, { id: `script-${Date.now()}-${prev.length}`, name, command }]);
    setScriptName('');
    setScriptCmd('');
  };

  const iconValue = currentMeta.icon?.value || '';

  return (
    <div className="wb-page">
      <div className="wb-page-inner">
        <header className="wb-page-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            {iconValue && <span className="project-page-icon" aria-hidden="true">{iconValue}</span>}
            <div style={{ minWidth: 0 }}>
              <h1 style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {project.name}
                {currentMeta.pinnedAt && <span className="sb-proj-chip">置顶</span>}
                {currentMeta.archivedAt && <span className="sb-proj-chip">已归档</span>}
                {currentMeta.groupId && <span className="sb-proj-chip">{currentMeta.groupId}</span>}
              </h1>
              <p>{project.path}</p>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="wb-btn-ghost"
              onClick={() => {
                if (!settingsOpen) {
                  resetDraft(currentMeta || EMPTY_META(project));
                  setFolderInput('');
                  setScriptName('');
                  setScriptCmd('');
                  setSaveError('');
                }
                setSettingsOpen((v) => !v);
              }}
            >
              {settingsOpen ? '收起设置' : '项目设置'}
            </button>
            <button type="button" className="wb-btn-ink" onClick={() => onNewChat(project.id)}>
              ＋ 新建会话
            </button>
          </div>
        </header>

        {notice && <div className="project-page-notice" role="status">{notice}</div>}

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
                <label>项目图标（表情符号）</label>
                <input
                  type="text"
                  className="wb-input"
                  placeholder="例如：🚀"
                  maxLength={4}
                  value={draftIcon}
                  onChange={(e) => setDraftIcon(e.target.value)}
                />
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
                <label>MCP / 开发说明</label>
                <input
                  type="text"
                  className="wb-input"
                  placeholder="可选：项目内 MCP 或环境备注"
                  value={draftMcpNote}
                  onChange={(e) => setDraftMcpNote(e.target.value)}
                />
              </div>
            </div>

            <div className="wb-field">
              <label>项目文件夹（{draftFolders.length}）</label>
              <div className="project-page-chips">
                {draftFolders.map((f) => (
                  <span key={f} className="project-page-folder-chip" title={f}>
                    <span>{f}</span>
                    {draftFolders.length > 1 && f !== project.path && (
                      <button
                        type="button"
                        aria-label={`移除文件夹 ${f}`}
                        onClick={() => setDraftFolders((prev) => prev.filter((x) => x !== f))}
                      >
                        ×
                      </button>
                    )}
                  </span>
                ))}
              </div>
              <div className="wb-inline-form">
                <input
                  type="text"
                  className="wb-input"
                  placeholder="添加文件夹绝对路径…"
                  value={folderInput}
                  onChange={(e) => setFolderInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addFolder();
                    }
                  }}
                />
                <button type="button" className="wb-btn-ghost" onClick={addFolder}>
                  添加
                </button>
              </div>
            </div>

            <div className="wb-field">
              <label>项目脚本（{draftScripts.length}）</label>
              {draftScripts.length === 0 ? (
                <small style={{ color: 'var(--dimmer)' }}>还没有项目脚本，可添加常用的启动、测试或构建命令。</small>
              ) : (
                draftScripts.map((s) => (
                  <div key={s.id} className="wb-list-card">
                    <div className="wb-list-card-main">
                      <strong>{s.name}</strong>
                      <small style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>{s.command}</small>
                    </div>
                    <button
                      type="button"
                      className="wb-btn-ghost"
                      onClick={() => setDraftScripts((prev) => prev.filter((x) => x.id !== s.id))}
                    >
                      移除
                    </button>
                  </div>
                ))
              )}
              <div className="wb-inline-form">
                <input
                  type="text"
                  className="wb-input"
                  placeholder="名称，如 dev"
                  value={scriptName}
                  onChange={(e) => setScriptName(e.target.value)}
                />
                <input
                  type="text"
                  className="wb-input"
                  placeholder="命令，如 npm run dev"
                  value={scriptCmd}
                  onChange={(e) => setScriptCmd(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addScript();
                    }
                  }}
                />
                <button type="button" className="wb-btn-ghost" onClick={addScript}>
                  添加脚本
                </button>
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
            {saveError && <p className="wb-error">{saveError}</p>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="wb-btn-ghost"
                onClick={() => {
                  resetDraft(currentMeta || EMPTY_META(project));
                  setFolderInput('');
                  setScriptName('');
                  setScriptCmd('');
                  setSaveError('');
                  setSettingsOpen(false);
                }}
              >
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
          <button
            type="button"
            className={tab === 'work' ? 'active' : ''}
            onClick={() => setTab('work')}
          >
            工作会话（{projWork.length}）
          </button>
          <button
            type="button"
            className={tab === 'bots' ? 'active' : ''}
            onClick={() => setTab('bots')}
          >
            Bot 成员（{memberBots.length}）
          </button>
        </div>

        {tab === 'sessions' && (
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
                    <small>{formatStamp(c.updatedAt)}</small>
                  </div>
                </div>
              ))}
            </div>
          )
        )}

        {tab === 'tasks' && (
          <>
            {onOpenWorkflowDraft && (
              <WorkflowPlanner
                compact
                defaultModelId={currentMeta.settings?.modelOverride || models[0]?.id}
                onGenerated={(result: WorkflowPlanResult) => {
                  if (result.decision === 'reuse' && result.matchedWorkflowId && onOpenWorkflowBlueprint) {
                    onOpenWorkflowBlueprint(result.matchedWorkflowId);
                    return;
                  }
                  onOpenWorkflowDraft?.({ name: result.name, yaml: result.yaml });
                }}
              />
            )}
            {tasks.length === 0 ? (
              <div className="wb-empty">暂无工作流任务。先在上方描述流程生成一条工作流，再启动任务。</div>
            ) : (
              <div className="wb-grant-list">
                {tasks.map((t) => (
                  <div
                    key={t.id}
                    className="wb-list-card"
                    style={{ cursor: onSelectWorkflowTask ? 'pointer' : undefined }}
                    onClick={() => onSelectWorkflowTask?.(t.id)}
                  >
                    <div className="wb-list-card-main">
                      <strong>{t.title}</strong>
                      <small>
                        {TASK_STATUS_LABEL[t.status] || t.status || '未知状态'}
                        {t.updatedAt ? ` · ${formatStamp(t.updatedAt)}` : ''}
                      </small>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {tab === 'work' && (
          projWork.length === 0 ? (
            <div className="wb-empty">该项目还没有由 Bot 发起的工作会话。</div>
          ) : (
            <div className="wb-grant-list">
              {projWork.map((s) => (
                <div
                  key={s.id}
                  className="wb-list-card"
                  style={{ cursor: onOpenWorkSession ? 'pointer' : undefined }}
                  onClick={() => onOpenWorkSession?.(s)}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                    {s.botName && <BotAvatarBadge avatar={s.botAvatar} name={s.botName} size={24} />}
                    <div className="wb-list-card-main">
                      <strong>{s.title || '工作会话'}</strong>
                      <small>
                        {s.botName ? `由 ${s.botName} 发起 · ` : ''}
                        {SESSION_STATUS_LABEL[s.workStatus || s.status || ''] || s.workStatus || s.status || '未知状态'}
                      </small>
                      {s.workSummary && <small>{s.workSummary}</small>}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )
        )}

        {tab === 'bots' && (
          memberBots.length === 0 ? (
            <div className="wb-empty">还没有 Bot 在这个项目里工作。在项目会话中 @ 一个 Bot 或让 Bot 启动工作会话后会出现在这里。</div>
          ) : (
            <div className="wb-grant-list">
              {memberBots.map((b) => {
                const st = b.paused ? 'paused' : b.runtimeStatus || 'idle';
                return (
                  <div
                    key={b.id}
                    className="wb-list-card"
                    style={{ cursor: onOpenBot ? 'pointer' : undefined }}
                    onClick={() => onOpenBot?.(b.id)}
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
          )
        )}
      </div>
    </div>
  );
}
