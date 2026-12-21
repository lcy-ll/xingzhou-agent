/** 工作流页面：AI 规划、内置模板快速导入、工作流库（搜索/启停/复制/编排/启动）与带状态筛选的工作流任务面板。 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { engineCall } from '../../bridge';
import type { ModelInfo, ProjectRecord } from '../../types';
import type { WorkflowRecord, WorkflowTaskRecord } from '../bots/types';
import { approveWorkflow, updateWorkflow } from './api';
import { summarizeWorkflowYaml, WORKFLOW_TEMPLATES, type WorkflowTemplate } from './templates';
import { WorkflowBlueprint } from './WorkflowBlueprint';
import { WorkflowEditor } from './WorkflowEditor';
import { WorkflowPlanner } from './WorkflowPlanner';
import { WorkflowTaskView } from './WorkflowTaskView';
import { TASK_STATUS_LABEL, type WorkflowPlanResult } from './types';
import './workflows.css';

interface Props {
  workflows: WorkflowRecord[];
  tasks: WorkflowTaskRecord[];
  onCreate: (name: string, yaml: string) => Promise<WorkflowRecord>;
  onDelete: (id: string) => Promise<void>;
  /** 从对话输入框或项目页带入的规划草稿；非空时直接打开编辑器供用户确认。 */
  incomingDraft?: { name: string; yaml: string; nonce?: number } | null;
  onDraftConsumed?: () => void;
  incomingBlueprintId?: string | null;
  onBlueprintConsumed?: () => void;
  incomingEditId?: string | null;
  onEditConsumed?: () => void;
  incomingTaskId?: string | null;
  onTaskConsumed?: () => void;
  /** 写操作成功后通知父级刷新 Bot/工作流/任务缓存，避免切换视图后状态回退。 */
  models?: ModelInfo[];
  onChanged?: () => void;
}

type Mode = 'library' | 'editor' | 'task' | 'launch';
type TaskFilter = 'all' | 'active' | 'needs_you' | 'done';

function taskStatusClass(status: string): string {
  switch (status) {
    case 'running':
      return 'wf-chip running';
    case 'needs_you':
      return 'wf-chip needs';
    case 'done':
      return 'wf-chip done';
    case 'failed':
    case 'cancelled':
      return 'wf-chip error';
    case 'paused':
      return 'wf-chip accent';
    default:
      return 'wf-chip';
  }
}

export function WorkflowsPage({
  workflows,
  tasks,
  onCreate,
  onDelete,
  incomingDraft,
  onDraftConsumed,
  incomingBlueprintId,
  onBlueprintConsumed,
  incomingEditId,
  onEditConsumed,
  incomingTaskId,
  onTaskConsumed,
  models = [],
  onChanged,
}: Props) {
  const [localWorkflows, setLocalWorkflows] = useState<WorkflowRecord[]>(workflows);
  const [localTasks, setLocalTasks] = useState<WorkflowTaskRecord[]>(tasks);
  const [mode, setMode] = useState<Mode>('library');
  const [editing, setEditing] = useState<WorkflowRecord | null>(null);
  const [launchWorkflow, setLaunchWorkflow] = useState<WorkflowRecord | null>(null);
  const [editorDraft, setEditorDraft] = useState<{ name: string; yaml: string } | null>(null);
  const [draftNonce, setDraftNonce] = useState(0);
  const [taskId, setTaskId] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [pageError, setPageError] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [taskFilter, setTaskFilter] = useState<TaskFilter>('all');
  const [installingTplId, setInstallingTplId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [showTemplates, setShowTemplates] = useState(workflows.length === 0);

  useEffect(() => {
    setLocalWorkflows(workflows);
  }, [workflows]);
  useEffect(() => {
    setLocalTasks(tasks);
  }, [tasks]);

  useEffect(() => {
    if (!incomingBlueprintId) return;
    const found = localWorkflows.find((w) => w.id === incomingBlueprintId);
    onBlueprintConsumed?.();
    if (!found) return;
    setLaunchWorkflow(found);
    setMode('launch');
  }, [incomingBlueprintId, localWorkflows, onBlueprintConsumed]);

  useEffect(() => {
    if (!incomingEditId) return;
    const found = localWorkflows.find((w) => w.id === incomingEditId);
    onEditConsumed?.();
    if (!found) return;
    setEditing(found);
    setEditorDraft(null);
    setMode('editor');
  }, [incomingEditId, localWorkflows, onEditConsumed]);

  useEffect(() => {
    if (!incomingTaskId) return;
    setTaskId(incomingTaskId);
    setMode('task');
    onTaskConsumed?.();
  }, [incomingTaskId, onTaskConsumed]);

  // 外部带入的规划草稿直接进入编辑器；消费后通知父级清空，避免再次切回时重复打开。
  useEffect(() => {
    if (!incomingDraft) return;
    setEditorDraft({ name: incomingDraft.name, yaml: incomingDraft.yaml });
    setDraftNonce((n) => n + 1);
    setEditing(null);
    setMode('editor');
    onDraftConsumed?.();
  }, [incomingDraft, onDraftConsumed]);

  useEffect(() => {
    let alive = true;
    void engineCall<ProjectRecord[]>('project.list')
      .then((list) => {
        if (alive && Array.isArray(list)) setProjects(list);
      })
      .catch(() => {
        // 项目列表读取失败不阻塞工作流库浏览；启动任务时仍可手动填写路径。
      });
    return () => {
      alive = false;
    };
  }, []);

  const refreshTasks = useCallback(async () => {
    try {
      const list = await engineCall<WorkflowTaskRecord[]>('workflows.tasks.list', { projectPath: '' });
      if (Array.isArray(list)) setLocalTasks(list);
    } catch {
      // 刷新失败时保留现有列表，由用户手动刷新页面恢复。
    }
  }, []);

  useEffect(() => {
    void refreshTasks();
  }, [refreshTasks]);

  const upsertWorkflow = useCallback((wf: WorkflowRecord) => {
    setLocalWorkflows((prev) => {
      const idx = prev.findIndex((w) => w.id === wf.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = wf;
        return next;
      }
      return [wf, ...prev];
    });
  }, []);

  const handleInstallTemplate = async (tpl: WorkflowTemplate) => {
    setInstallingTplId(tpl.id);
    setPageError('');
    try {
      const created = await onCreate(tpl.name, tpl.yaml);
      const approved = await approveWorkflow(created.id);
      upsertWorkflow(approved);
      onChanged?.();
      setLaunchWorkflow(approved);
      setMode('launch');
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '导入模板失败');
    } finally {
      setInstallingTplId(null);
    }
  };

  const handleToggleEnabled = async (wf: WorkflowRecord) => {
    setTogglingId(wf.id);
    setPageError('');
    try {
      const updated = await updateWorkflow(wf.id, { enabled: !wf.enabled });
      upsertWorkflow(updated);
      onChanged?.();
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '更新状态失败');
    } finally {
      setTogglingId(null);
    }
  };

  const handleDuplicate = (wf: WorkflowRecord) => {
    setEditorDraft({
      name: `${wf.name}（副本）`,
      yaml: wf.yaml,
    });
    setDraftNonce((n) => n + 1);
    setEditing(null);
    setMode('editor');
  };

  const handleDelete = async (id: string) => {
    if (deleteConfirmId !== id) {
      setDeleteConfirmId(id);
      return;
    }
    setPageError('');
    try {
      await onDelete(id);
      setLocalWorkflows((prev) => prev.filter((w) => w.id !== id));
      setDeleteConfirmId(null);
      onChanged?.();
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '删除失败');
    }
  };

  const filteredWorkflows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return localWorkflows;
    return localWorkflows.filter(
      (w) => w.name.toLowerCase().includes(q) || (w.yaml || '').toLowerCase().includes(q),
    );
  }, [localWorkflows, searchQuery]);

  const taskCounts = useMemo(() => {
    let active = 0;
    let needsYou = 0;
    let done = 0;
    for (const t of localTasks) {
      if (t.status === 'running' || t.status === 'paused' || t.status === 'pending') active++;
      else if (t.status === 'needs_you') needsYou++;
      else if (t.status === 'done' || t.status === 'failed' || t.status === 'cancelled') done++;
    }
    return { all: localTasks.length, active, needsYou, done };
  }, [localTasks]);

  const filteredTasks = useMemo(() => {
    if (taskFilter === 'all') return localTasks;
    if (taskFilter === 'active') {
      return localTasks.filter((t) => t.status === 'running' || t.status === 'paused' || t.status === 'pending');
    }
    if (taskFilter === 'needs_you') {
      return localTasks.filter((t) => t.status === 'needs_you');
    }
    return localTasks.filter((t) => t.status === 'done' || t.status === 'failed' || t.status === 'cancelled');
  }, [localTasks, taskFilter]);

  if (mode === 'task' && taskId) {
    return (
      <WorkflowTaskView
        taskId={taskId}
        onBack={() => {
          setTaskId(null);
          setMode('library');
          void refreshTasks();
        }}
        onTaskUpdated={(t) => {
          setLocalTasks((prev) => {
            const idx = prev.findIndex((x) => x.id === t.id);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = t;
              return next;
            }
            return [t, ...prev];
          });
          onChanged?.();
        }}
        onRerun={(workflowId) => {
          const found = localWorkflows.find((w) => w.id === workflowId);
          if (found) {
            setTaskId(null);
            setLaunchWorkflow(found);
            setMode('launch');
          }
        }}
      />
    );
  }

  if (mode === 'launch' && launchWorkflow) {
    return (
      <WorkflowBlueprint
        key={launchWorkflow.id + launchWorkflow.hash}
        workflow={launchWorkflow}
        projects={projects}
        models={models}
        onBack={() => {
          setLaunchWorkflow(null);
          setMode('library');
          void refreshTasks();
        }}
        onEdit={() => {
          setEditing(launchWorkflow);
          setMode('editor');
        }}
        onApproved={(wf) => {
          upsertWorkflow(wf);
          setLaunchWorkflow(wf);
          onChanged?.();
        }}
        onStarted={(task) => {
          void refreshTasks();
          onChanged?.();
          setTaskId(task.id);
          setLaunchWorkflow(null);
          setMode('task');
        }}
      />
    );
  }

  if (mode === 'editor') {
    return (
      <div className="wb-page wf-page-wide">
        <div className="wb-page-inner wf-page-wide-inner">
          <WorkflowEditor
            key={editing?.id || `draft-${draftNonce}`}
            workflow={editing}
            draft={editorDraft || undefined}
            models={models}
            onCreate={onCreate}
            onSaved={(wf) => {
              upsertWorkflow(wf);
              setEditing(wf);
              setEditorDraft(null);
              onChanged?.();
            }}
            onApproved={(wf) => {
              upsertWorkflow(wf);
              setEditing(wf);
              onChanged?.();
            }}
            onStart={(wf) => {
              setEditing(null);
              setEditorDraft(null);
              setLaunchWorkflow(wf);
              setMode('launch');
            }}
            onCancel={() => {
              setEditing(null);
              setEditorDraft(null);
              setMode('library');
            }}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="wb-page">
      <div className="wb-page-inner">
        <header className="wb-page-head">
          <div>
            <h1>工作流</h1>
            <p>用一句话生成多步骤编排，或通过可视化画布精细配置节点、人工审阅与并行分支，一步步透明交付。</p>
          </div>
          <div className="wf-toolbar">
            <button
              type="button"
              className="wb-btn-ghost"
              onClick={() => setShowTemplates((v) => !v)}
            >
              {showTemplates ? '收起模板库' : '内置模板库'}
            </button>
            <button
              type="button"
              className="wb-btn-ink"
              onClick={() => {
                setEditing(null);
                setEditorDraft(null);
                setMode('editor');
              }}
            >
              ＋ 新建工作流
            </button>
          </div>
        </header>

        {pageError && <div className="wb-error">{pageError}</div>}

        <WorkflowPlanner
          onGenerated={(result: WorkflowPlanResult) => {
            if (result.decision === 'reuse' && result.matchedWorkflowId) {
              const matched = localWorkflows.find((w) => w.id === result.matchedWorkflowId);
              if (matched) {
                setLaunchWorkflow(matched);
                setMode('launch');
                return;
              }
            }
            setEditorDraft({ name: result.name, yaml: result.yaml });
            setDraftNonce((n) => n + 1);
            setEditing(null);
            setMode('editor');
          }}
        />

        {/* 内置模板快速导入区 */}
        {showTemplates && (
          <section className="wb-section">
            <div className="wb-section-head">
              <h2 className="wb-section-title">内置精选模板（{WORKFLOW_TEMPLATES.length}）</h2>
              <span className="wb-section-sub">一键导入并批准，或进入画布自定义修改</span>
            </div>
            <div className="wf-tpl-grid">
              {WORKFLOW_TEMPLATES.map((tpl) => (
                <div key={tpl.id} className="wf-tpl-card">
                  <div className="wf-tpl-card-head">
                    <strong>{tpl.name}</strong>
                    <span className="wf-badge">{tpl.tag}</span>
                  </div>
                  <p className="wf-tpl-card-desc">{tpl.description}</p>
                  <div className="wf-tpl-card-foot">
                    <span className="wf-tpl-meta">
                      {tpl.stepsCount} 步 · {tpl.gateCount} 处人工确认
                    </span>
                    <div className="wf-toolbar">
                      <button
                        type="button"
                        className="wb-btn-ghost"
                        onClick={() => {
                          setEditorDraft({ name: tpl.name, yaml: tpl.yaml });
                          setDraftNonce((n) => n + 1);
                          setEditing(null);
                          setMode('editor');
                        }}
                      >
                        编排
                      </button>
                      <button
                        type="button"
                        className="wb-btn-accent"
                        disabled={installingTplId === tpl.id}
                        onClick={() => void handleInstallTemplate(tpl)}
                      >
                        {installingTplId === tpl.id ? '导入中…' : '一键使用'}
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* 工作流库 */}
        <section className="wb-section">
          <div className="wb-section-head">
            <h2 className="wb-section-title">我的工作流（{localWorkflows.length}）</h2>
            {localWorkflows.length > 0 && (
              <input
                type="search"
                className="wb-input wf-search-input"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索工作流名称或步骤…"
                aria-label="搜索工作流"
              />
            )}
          </div>
          {localWorkflows.length === 0 ? (
            <div className="wb-empty">
              <strong>还没有保存的工作流</strong>
              可以直接从上方「内置精选模板」一键导入，或点击右上角「新建工作流」开始编排。
            </div>
          ) : filteredWorkflows.length === 0 ? (
            <div className="wb-empty">没有匹配「{searchQuery}」的工作流。</div>
          ) : (
            <div className="wb-grant-list">
              {filteredWorkflows.map((wf) => {
                const needsApproval = !wf.approvedHash || wf.approvedHash !== wf.hash;
                const canStart = !needsApproval && wf.enabled;
                const summary = summarizeWorkflowYaml(wf.yaml);
                return (
                  <div key={wf.id} className={`wb-list-card${wf.enabled ? '' : ' is-disabled'}`}>
                    <div className="wb-list-card-main">
                      <div className="wf-card-title-row">
                        <strong>{wf.name}</strong>
                        <span className={`wf-badge ${needsApproval ? 'pending' : 'approved'}`}>
                          {needsApproval ? '待批准' : '已批准'}
                        </span>
                        {!wf.enabled && <span className="wf-badge">已停用</span>}
                        {summary.stepCount > 0 && <span className="wf-badge">{summary.stepCount} 步</span>}
                        {summary.gateCount > 0 && <span className="wf-badge">{summary.gateCount} 处人工确认</span>}
                        {summary.hasParallel && <span className="wf-badge">含并行</span>}
                      </div>
                      <small>{summary.description || `定义校验码 ${wf.hash.slice(0, 8) || '—'}`}</small>
                    </div>
                    <div className="wf-card-actions">
                      <button
                        type="button"
                        className="wb-btn-accent"
                        disabled={!canStart}
                        title={needsApproval ? '需先批准当前定义' : !wf.enabled ? '工作流已停用' : undefined}
                        onClick={() => {
                          setLaunchWorkflow(wf);
                          setMode('launch');
                        }}
                      >
                        启动
                      </button>
                      <button
                        type="button"
                        className="wb-btn-ghost"
                        onClick={() => {
                          setEditing(wf);
                          setMode('editor');
                        }}
                      >
                        编排
                      </button>
                      <button
                        type="button"
                        className="wb-btn-ghost"
                        onClick={() => handleDuplicate(wf)}
                      >
                        复制
                      </button>
                      <button
                        type="button"
                        className="wb-btn-ghost"
                        disabled={togglingId === wf.id}
                        onClick={() => void handleToggleEnabled(wf)}
                      >
                        {wf.enabled ? '停用' : '启用'}
                      </button>
                      <button
                        type="button"
                        className={deleteConfirmId === wf.id ? 'wb-btn-accent' : 'wb-btn-ghost'}
                        onClick={() => void handleDelete(wf.id)}
                        onBlur={() => setDeleteConfirmId((cur) => (cur === wf.id ? null : cur))}
                      >
                        {deleteConfirmId === wf.id ? '确认删除' : '删除'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* 工作流任务 */}
        <section className="wb-section">
          <div className="wb-section-head">
            <h2 className="wb-section-title">运行记录（{localTasks.length}）</h2>
            <div className="wf-toolbar">
              <div className="wf-filter-pills" role="tablist" aria-label="按状态筛选任务">
                <button
                  type="button"
                  role="tab"
                  aria-selected={taskFilter === 'all'}
                  className={taskFilter === 'all' ? 'active' : ''}
                  onClick={() => setTaskFilter('all')}
                >
                  全部 {taskCounts.all}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={taskFilter === 'needs_you'}
                  className={`${taskFilter === 'needs_you' ? 'active' : ''}${taskCounts.needsYou > 0 ? ' has-alert' : ''}`}
                  onClick={() => setTaskFilter('needs_you')}
                >
                  待我处理 {taskCounts.needsYou}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={taskFilter === 'active'}
                  className={taskFilter === 'active' ? 'active' : ''}
                  onClick={() => setTaskFilter('active')}
                >
                  进行中 {taskCounts.active}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={taskFilter === 'done'}
                  className={taskFilter === 'done' ? 'active' : ''}
                  onClick={() => setTaskFilter('done')}
                >
                  已结束 {taskCounts.done}
                </button>
              </div>
              <button type="button" className="wb-btn-ghost" onClick={() => void refreshTasks()}>
                刷新
              </button>
            </div>
          </div>
          {localTasks.length === 0 ? (
            <div className="wb-empty">暂无运行记录。批准一条工作流后点击「启动」即可开始执行。</div>
          ) : filteredTasks.length === 0 ? (
            <div className="wb-empty">当前筛选条件下暂无任务。</div>
          ) : (
            <div className="wb-grant-list">
              {filteredTasks.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className="wb-list-card"
                  style={{ cursor: 'pointer', textAlign: 'left', font: 'inherit', color: 'inherit' }}
                  onClick={() => {
                    setTaskId(t.id);
                    setMode('task');
                  }}
                >
                  <div className="wb-list-card-main">
                    <strong>{t.title || '未命名任务'}</strong>
                    <small>
                      {t.projectPath || '未绑定项目'} · {t.updatedAt ? t.updatedAt.slice(0, 16).replace('T', ' ') : ''}
                    </small>
                  </div>
                  <span className={taskStatusClass(t.status)}>{TASK_STATUS_LABEL[t.status] || t.status}</span>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
