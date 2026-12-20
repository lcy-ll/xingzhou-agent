/** 工作流页面：工作流库（新建/编辑/校验/批准/启动）、工作流任务列表与任务详情页入口。 */

import { useCallback, useEffect, useState } from 'react';
import { engineCall } from '../../bridge';
import type { ModelInfo, ProjectRecord } from '../../types';
import type { WorkflowRecord, WorkflowTaskRecord } from '../bots/types';
import { startWorkflowTask } from './api';
import { WorkflowEditor } from './WorkflowEditor';
import { WorkflowPlanner } from './WorkflowPlanner';
import { WorkflowBlueprint } from './WorkflowBlueprint';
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
  incomingTaskId?: string | null;
  onTaskConsumed?: () => void;
  /** 写操作成功后通知父级刷新 Bot/工作流/任务缓存，避免切换视图后状态回退。 */
  models?: ModelInfo[];
  onChanged?: () => void;
}

type Mode = 'library' | 'editor' | 'task' | 'launch';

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

export function WorkflowsPage({ workflows, tasks, onCreate, onDelete, incomingDraft, onDraftConsumed, incomingBlueprintId, onBlueprintConsumed, incomingTaskId, onTaskConsumed, models = [], onChanged }: Props) {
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
  const [startFor, setStartFor] = useState<WorkflowRecord | null>(null);
  const [startProject, setStartProject] = useState('');
  const [startTitle, setStartTitle] = useState('');
  const [startText, setStartText] = useState('');
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState('');
  const [pageError, setPageError] = useState('');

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

  const openStart = (wf: WorkflowRecord) => {
    setStartFor(wf);
    setStartTitle(wf.name);
    setStartText('');
    setStartError('');
    setStartProject((prev) => prev || projects[0]?.path || '');
  };

  const submitStart = async () => {
    if (!startFor) return;
    if (!startTitle.trim()) {
      setStartError('请填写任务标题');
      return;
    }
    setStarting(true);
    setStartError('');
    try {
      const created = await startWorkflowTask({
        workflowId: startFor.id,
        projectPath: startProject.trim(),
        title: startTitle.trim(),
        text: startText.trim(),
      });
      setStartFor(null);
      await refreshTasks();
      onChanged?.();
      setTaskId(created.id);
      setMode('task');
    } catch (err) {
      setStartError(err instanceof Error ? err.message : '启动任务失败');
    } finally {
      setStarting(false);
    }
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
      <div className="wb-page">
        <div className="wb-page-inner">
          <WorkflowEditor
            key={editing?.id || `draft-${draftNonce}`}
            workflow={editing}
            draft={editorDraft || undefined}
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
            <p>描述目标即可自动规划流程图，也可以直接写 YAML：每一步是独立会话，完成后通过 report_step 回报并根据 outcome 推进、打回或等待你处理。</p>
          </div>
          <button
            type="button"
            className="wb-btn-ink"
            onClick={() => {
              setEditing(null);
              setMode('editor');
            }}
          >
            ＋ 新建工作流
          </button>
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

        {startFor && (
          <section className="wb-section">
            <div className="wf-toolbar" style={{ marginBottom: 10 }}>
              <strong style={{ flex: 1 }}>启动任务 · {startFor.name}</strong>
              <button type="button" className="wb-btn-ghost" onClick={() => setStartFor(null)}>
                取消
              </button>
            </div>
            <div className="wb-row-2">
              <div className="wb-field">
                <label htmlFor="wf-start-project">目标项目</label>
                <select
                  id="wf-start-project"
                  className="wb-select"
                  value={startProject}
                  onChange={(e) => setStartProject(e.target.value)}
                >
                  <option value="">不绑定项目（仅按流程说明执行）</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.path}>
                      {p.name} · {p.path}
                    </option>
                  ))}
                </select>
              </div>
              <div className="wb-field">
                <label htmlFor="wf-start-title">任务标题</label>
                <input
                  id="wf-start-title"
                  type="text"
                  className="wb-input"
                  value={startTitle}
                  onChange={(e) => setStartTitle(e.target.value)}
                />
              </div>
            </div>
            <div className="wb-field">
              <label htmlFor="wf-start-text">任务说明</label>
              <textarea
                id="wf-start-text"
                className="wb-textarea"
                style={{ minHeight: 96 }}
                value={startText}
                onChange={(e) => setStartText(e.target.value)}
                placeholder="描述本次要让这条工作流完成什么，例如：修复登录页在空密码时崩溃的问题，并补齐测试。"
              />
            </div>
            {startError && <div className="wb-error">{startError}</div>}
            <div className="wf-toolbar" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="wb-btn-ghost" onClick={() => setStartFor(null)}>
                返回
              </button>
              <button type="button" className="wb-btn-accent" disabled={starting} onClick={() => void submitStart()}>
                {starting ? '正在启动…' : '开始执行'}
              </button>
            </div>
          </section>
        )}

        <section className="wb-section">
          <div className="wb-section-head">
            <h2 className="wb-section-title">工作流库（{localWorkflows.length}）</h2>
            <span className="wb-section-sub">修改 YAML 后需重新批准才能启动</span>
          </div>
          {localWorkflows.length === 0 ? (
            <div className="wb-empty">
              <strong>还没有保存的工作流</strong>
              点击右上角「新建工作流」，从示例开始定义你的第一条多步骤流程。
            </div>
          ) : (
            <div className="wb-grant-list">
              {localWorkflows.map((wf) => {
                const needsApproval = !wf.approvedHash || wf.approvedHash !== wf.hash;
                const canStart = !needsApproval && wf.enabled;
                return (
                  <div key={wf.id} className="wb-list-card">
                    <div className="wb-list-card-main">
                      <strong>{wf.name}</strong>
                      <small>
                        hash {wf.hash.slice(0, 8) || '—'} · {wf.enabled ? '已启用' : '已停用'}
                        {needsApproval ? ' · 当前定义待批准' : ' · 当前定义已批准'}
                      </small>
                    </div>
                    <div className="wf-card-actions">
                      <span className={`wf-badge ${needsApproval ? 'pending' : 'approved'}`}>
                        {needsApproval ? '待批准' : '已批准'}
                      </span>
                      <button
                        type="button"
                        className="wb-btn-accent"
                        disabled={!canStart}
                        title={needsApproval ? '需先批准当前定义' : undefined}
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
                        编辑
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

        <section className="wb-section">
          <div className="wb-section-head">
            <h2 className="wb-section-title">工作流任务（{localTasks.length}）</h2>
            <button type="button" className="wb-btn-ghost" onClick={() => void refreshTasks()}>
              刷新
            </button>
          </div>
          {localTasks.length === 0 ? (
            <div className="wb-empty">暂无工作流任务。批准一条工作流后点击「启动」创建任务。</div>
          ) : (
            <div className="wb-grant-list">
              {localTasks.map((t) => (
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
                      {t.projectPath || '无项目'} · {t.updatedAt ? t.updatedAt.slice(0, 16).replace('T', ' ') : ''}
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
