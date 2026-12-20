/** 工作流执行蓝图：展示步骤、并行与人工确认，支持节点级模型/权限配置、执行设置并直接开始执行。 */

import { useEffect, useMemo, useState } from 'react';
import type { ModelInfo, ProjectRecord } from '../../types';
import type { WorkflowRecord, WorkflowTaskRecord } from '../bots/types';
import { approveWorkflow, startWorkflowTaskWithConfig, validateWorkflow } from './api';
import {
  KETTU_MODE_LABEL,
  PERMISSION_HINT,
  PERMISSION_LABEL,
  type WorkflowDefinition,
  type WorkflowStep,
  type WorkflowStepPin,
} from './types';

interface Props {
  workflow: WorkflowRecord;
  projects: ProjectRecord[];
  models: ModelInfo[];
  onBack: () => void;
  onEdit?: () => void;
  onApproved: (wf: WorkflowRecord) => void;
  onStarted: (task: WorkflowTaskRecord) => void;
}

function modelLabel(models: ModelInfo[], id?: string): string {
  if (!id) return '';
  const found = models.find((m) => m.id === id);
  return found?.name || id;
}

export function WorkflowBlueprint({ workflow, projects, models, onBack, onEdit, onApproved, onStarted }: Props) {
  const [definition, setDefinition] = useState<WorkflowDefinition | null>(null);
  const [loadError, setLoadError] = useState('');
  const [selectedStep, setSelectedStep] = useState<string>('');
  const [pins, setPins] = useState<Record<string, WorkflowStepPin>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [accessMode, setAccessMode] = useState('auto_review');
  const [autoModel, setAutoModel] = useState(false);
  const [sessionModel, setSessionModel] = useState('');
  const [maxRounds, setMaxRounds] = useState('');
  const [maxDuration, setMaxDuration] = useState('');
  const [projectPath, setProjectPath] = useState(projects[0]?.path || '');
  const [title, setTitle] = useState(workflow.name);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [approving, setApproving] = useState(false);
  const [error, setError] = useState('');

  const needsApproval = !workflow.approvedHash || workflow.approvedHash !== workflow.hash;

  useEffect(() => {
    let alive = true;
    setDefinition(null);
    setLoadError('');
    void validateWorkflow(workflow.yaml)
      .then((res) => {
        if (!alive) return;
        setDefinition(res.definition);
        setSelectedStep(res.definition.steps[0]?.id || '');
      })
      .catch((err) => {
        if (alive) setLoadError(err instanceof Error ? err.message : '工作流定义无法解析');
      });
    return () => {
      alive = false;
    };
  }, [workflow.id, workflow.yaml]);

  useEffect(() => {
    if (!sessionModel && models.length > 0) setSessionModel(models[0].id);
  }, [models, sessionModel]);

  const steps = definition?.steps || [];
  const agentCount = useMemo(
    () => steps.filter((st) => st.mode !== 'input' && st.mode !== 'review').length,
    [steps],
  );
  const gateCount = useMemo(
    () => steps.filter((st) => st.mode === 'input' || st.mode === 'review').length,
    [steps],
  );
  const current = steps.find((st) => st.id === selectedStep) || steps[0] || null;

  const stepIndex = (id: string) => steps.findIndex((s) => s.id === id) + 1;
  const stepName = (id: string) => (id === 'end' ? '结束' : steps.find((s) => s.id === id)?.name || id);

  const updatePin = (stepId: string, patch: Partial<WorkflowStepPin>) => {
    setPins((prev) => {
      const next = { ...prev, [stepId]: { ...(prev[stepId] || {}), ...patch } };
      const clean: WorkflowStepPin = {};
      if (next[stepId].modelId) clean.modelId = next[stepId].modelId;
      if (next[stepId].agentId) clean.agentId = next[stepId].agentId;
      if (next[stepId].effort) clean.effort = next[stepId].effort;
      if (next[stepId].permission) clean.permission = next[stepId].permission;
      if (Object.keys(clean).length === 0) delete next[stepId];
      else next[stepId] = clean;
      return next;
    });
  };

  const clearPin = (stepId: string) => {
    setPins((prev) => {
      const next = { ...prev };
      delete next[stepId];
      return next;
    });
  };

  // 节点级模型选择器展示该节点当前固定模型；进入「单独指定」时默认选中跟随的模型。
  const pinOf = (stepId: string): WorkflowStepPin => pins[stepId] || {};
  const setStepMode = (step: WorkflowStep, mode: 'follow' | 'pinned') => {
    if (mode === 'follow') {
      updatePin(step.id, { modelId: undefined, agentId: undefined, effort: undefined });
      const next = { ...pins };
      if (next[step.id]) {
        delete next[step.id].modelId;
        delete next[step.id].agentId;
        delete next[step.id].effort;
        if (Object.keys(next[step.id]).length === 0) delete next[step.id];
        setPins(next);
      }
      return;
    }
    updatePin(step.id, { modelId: pins[step.id]?.modelId || sessionModel || models[0]?.id || '' });
  };

  const handleApprove = async () => {
    setApproving(true);
    setError('');
    try {
      const updated = await approveWorkflow(workflow.id);
      onApproved(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : '批准失败');
    } finally {
      setApproving(false);
    }
  };

  const handleStart = async () => {
    if (!definition) return;
    if (!text.trim()) {
      setError('请描述本次需求或任务说明');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const permissionJson = JSON.stringify({
        mode: accessMode || undefined,
        auto: autoModel,
        sessionModel: sessionModel || undefined,
      });
      const pinsJson = Object.keys(pins).length > 0 ? JSON.stringify(pins) : '[]';
      const task = await startWorkflowTaskWithConfig({
        workflowId: workflow.id,
        projectPath: projectPath.trim(),
        title: title.trim() || workflow.name,
        text: text.trim(),
        pinsJson,
        permissionJson,
        maxRounds: Number(maxRounds) > 0 ? Number(maxRounds) : undefined,
        maxDurationMinutes: Number(maxDuration) > 0 ? Number(maxDuration) : undefined,
      });
      onStarted(task);
    } catch (err) {
      setError(err instanceof Error ? err.message : '启动失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="wb-page">
      <div className="wb-page-inner">
        <div className="wf-blueprint-head">
          <button type="button" className="wb-btn-ghost" onClick={onBack}>
            ← 返回工作流库
          </button>
          <div className="wf-blueprint-title">
            <h1>{definition?.name || workflow.name}</h1>
            <p>
              {definition?.description || '执行蓝图'} · {steps.length} 步 · {agentCount} 个智能体 · {gateCount} 处人工确认
            </p>
          </div>
          {onEdit && (
            <button type="button" className="wb-btn-ghost" onClick={onEdit}>
              编排
            </button>
          )}
          <button
            type="button"
            className={`wb-btn-ghost ${settingsOpen ? 'active' : ''}`}
            onClick={() => setSettingsOpen((v) => !v)}
          >
            执行设置
          </button>
        </div>

        {needsApproval && (
          <div className="wf-warn wf-approve-bar">
            <span>该工作流尚未批准或已改动，批准后即可直接启动。</span>
            <button
              type="button"
              className="wb-btn-accent"
              disabled={approving}
              onClick={() => void handleApprove()}
            >
              {approving ? '批准中…' : '批准并启用'}
            </button>
          </div>
        )}

        {settingsOpen && (
          <section className="wb-section wf-exec-settings">
            <div className="wf-blueprint-section-head">
              <h2 className="wb-section-title">执行设置</h2>
              <span className="wb-section-sub">本次运行的可选高级设置，默认配置即可直接执行</span>
            </div>
            <div className="wf-row-2">
              <div className="wb-field">
                <label htmlFor="wf-bp-model-policy">模型调度策略</label>
                <select
                  id="wf-bp-model-policy"
                  className="wb-select"
                  value={autoModel ? 'auto' : 'default'}
                  onChange={(e) => setAutoModel(e.target.value === 'auto')}
                >
                  <option value="default">沿用默认策略（跟随发起会话 / 节点固定）</option>
                  <option value="auto">本次启用 Auto（由 Agent 按提示自动选模型）</option>
                </select>
              </div>
              <div className="wb-field">
                <label htmlFor="wf-bp-session-model">发起会话模型</label>
                <select
                  id="wf-bp-session-model"
                  className="wb-select"
                  value={sessionModel}
                  onChange={(e) => setSessionModel(e.target.value)}
                  disabled={models.length === 0}
                >
                  {models.length === 0 ? (
                    <option value="">暂无可用模型</option>
                  ) : (
                    models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name || m.id}
                      </option>
                    ))
                  )}
                </select>
              </div>
              <div className="wb-field">
                <label htmlFor="wf-bp-access">访问权限</label>
                <select
                  id="wf-bp-access"
                  className="wb-select"
                  value={accessMode}
                  onChange={(e) => setAccessMode(e.target.value)}
                >
                  <option value="read">只读</option>
                  <option value="workspace">工作区访问</option>
                  <option value="auto_review">自动审查</option>
                  <option value="full">完全访问</option>
                </select>
                <small className="wf-hint-text">{PERMISSION_HINT[accessMode] || ''}</small>
              </div>
              <div className="wb-field">
                <label htmlFor="wf-bp-max-rounds">全局防死循环熔断</label>
                <div className="wf-inline-inputs">
                  <input
                    id="wf-bp-max-rounds"
                    type="number"
                    min={1}
                    className="wb-input"
                    placeholder="最大总轮数（可选）"
                    value={maxRounds}
                    onChange={(e) => setMaxRounds(e.target.value)}
                  />
                  <input
                    id="wf-bp-max-duration"
                    type="number"
                    min={1}
                    className="wb-input"
                    placeholder="最大总时长/分钟（可选）"
                    value={maxDuration}
                    onChange={(e) => setMaxDuration(e.target.value)}
                  />
                </div>
              </div>
            </div>
          </section>
        )}

        {loadError && <div className="wb-error">{loadError}</div>}

        <div className="wf-blueprint-grid">
          <section className="wb-section wf-blueprint-canvas">
            <div className="wf-blueprint-section-head">
              <h2 className="wb-section-title">流程图</h2>
              <span className="wb-section-sub">点击任意节点可单独指定该步模型或权限模式</span>
            </div>
            {steps.length === 0 ? (
              <div className="wb-empty">正在读取工作流定义…</div>
            ) : (
              <div className="wf-bp-steps">
                {steps.map((step, idx) => {
                  const pin = pinOf(step.id);
                  const pinModel = pin.modelId || step.model || '';
                  const effectivePerm = pin.permission || step.permission || '';
                  return (
                    <button
                      key={step.id}
                      type="button"
                      className={`wf-bp-node ${selectedStep === step.id ? 'selected' : ''}`}
                      onClick={() => setSelectedStep(step.id)}
                    >
                      <div className="wf-bp-node-head">
                        <span className="wf-bp-node-index">{String(idx + 1).padStart(2, '0')}</span>
                        <strong>{step.name || step.id}</strong>
                        <span className={`wf-chip ${step.mode === 'input' || step.mode === 'review' ? 'needs' : 'accent'}`}>
                          {KETTU_MODE_LABEL[step.mode || 'auto'] || step.mode}
                        </span>
                        {step.outcomes?.some((oc) => oc.to.length > 1) && <span className="wf-chip">并行</span>}
                      </div>
                      {step.prompt && <p className="wf-bp-prompt">{step.prompt}</p>}
                      <div className="wf-bp-node-meta">
                        <span>
                          {pinModel
                            ? `模型：${modelLabel(models, pinModel)}${pin.effort || step.effort ? ` · ${pin.effort || step.effort}` : ''}`
                            : autoModel
                              ? '模型：Auto · Agent 选模型'
                              : '模型：跟随任务'}
                        </span>
                        {effectivePerm && <span>权限：{PERMISSION_LABEL[effectivePerm] || effectivePerm}</span>}
                      </div>
                      <div className="wf-bp-outcomes">
                        {(step.outcomes || []).map((oc) => (
                          <span key={oc.name} className="wf-bp-outcome">
                            {oc.name} → {oc.to.map((to) => `${stepIndex(to) ? String(stepIndex(to)).padStart(2, '0') : ''} ${stepName(to)}`.trim()).join(' / ')}
                          </span>
                        ))}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          <aside className="wb-section wf-bp-inspector">
            {current ? (
              <>
                <div className="wf-blueprint-section-head">
                  <h2 className="wb-section-title">
                    {`第 ${stepIndex(current.id)} 步 · ${current.name || current.id}`}
                  </h2>
                </div>
                <div className="wb-field">
                  <label>模型策略</label>
                  <div className="wf-seg-sm" role="group" aria-label="模型策略">
                    <button
                      type="button"
                      className={!pinOf(current.id).modelId ? 'active' : ''}
                      onClick={() => setStepMode(current, 'follow')}
                    >
                      跟随任务
                    </button>
                    <button
                      type="button"
                      className={pinOf(current.id).modelId ? 'active' : ''}
                      onClick={() => setStepMode(current, 'pinned')}
                    >
                      单独指定
                    </button>
                  </div>
                  {pinOf(current.id).modelId ? (
                    <>
                      <select
                        className="wb-select"
                        aria-label="固定模型"
                        value={pinOf(current.id).modelId}
                        onChange={(e) => updatePin(current.id, { modelId: e.target.value })}
                      >
                        <option value="">选择模型</option>
                        {models.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name || m.id}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        className="wb-input"
                        placeholder="推理档位（可选，如 high）"
                        value={pinOf(current.id).effort || ''}
                        onChange={(e) => updatePin(current.id, { effort: e.target.value })}
                      />
                    </>
                  ) : (
                    <small>
                      {autoModel
                        ? `Auto 将结合步骤提示${current.modelHint ? `（${current.modelHint}）` : ''}自动选模型`
                        : `当前跟随任务所选模型：${modelLabel(models, sessionModel) || '未配置'}`}
                    </small>
                  )}
                </div>
                <div className="wb-field">
                  <label htmlFor="wf-bp-step-permission">权限模式</label>
                  <select
                    id="wf-bp-step-permission"
                    className="wb-select"
                    value={pinOf(current.id).permission || ''}
                    onChange={(e) => {
                      const value = e.target.value;
                      setPins((prev) => {
                        const next = { ...prev, [current.id]: { ...(prev[current.id] || {}), permission: value } };
                        if (!value) delete next[current.id].permission;
                        if (Object.keys(next[current.id]).length === 0) delete next[current.id];
                        return next;
                      });
                    }}
                  >
                    <option value="">跟随工作流（{PERMISSION_LABEL[accessMode] || accessMode}）</option>
                    <option value="read">只读</option>
                    <option value="workspace">工作区访问</option>
                    <option value="auto_review">自动审查</option>
                    <option value="full">完全访问</option>
                  </select>
                </div>
                {current.modelHint && (
                  <div className="wb-field">
                    <label>模型提示（hint）</label>
                    <small>{current.modelHint}</small>
                  </div>
                )}
                {current.input && (
                  <div className="wb-field">
                    <label>输入配置</label>
                    <small>
                      占位：{current.input.placeholder || '—'}
                      {current.input.required ? ' · 必填' : ''}
                      {current.input.allowAttachments ? ' · 允许附件' : ''}
                      {current.input.choices?.length ? ` · 选项：${current.input.choices.join(' / ')}` : ''}
                    </small>
                  </div>
                )}
                {current.prompt && (
                  <div className="wb-field">
                    <label>步骤说明</label>
                    <p className="wf-bp-prompt full">{current.prompt}</p>
                  </div>
                )}
                {Object.keys(pinOf(current.id)).length > 0 && (
                  <button type="button" className="wb-btn-ghost" onClick={() => clearPin(current.id)}>
                    清除该节点单独配置
                  </button>
                )}
              </>
            ) : (
              <div className="wb-empty">选择一个步骤查看配置。</div>
            )}
          </aside>
        </div>

        <section className="wb-section wf-run-panel">
          <div className="wb-blueprint-section-head">
            <h2 className="wb-section-title">开始执行</h2>
            <span className="wb-section-sub">
              {needsApproval ? '先批准工作流再启动' : '输入具体需求，将按上方执行蓝图的步骤推进'}
            </span>
          </div>
          <div className="wf-row-2">
            <div className="wb-field">
              <label htmlFor="wf-bp-project">目标项目</label>
              <select
                id="wf-bp-project"
                className="wb-select"
                value={projectPath}
                onChange={(e) => setProjectPath(e.target.value)}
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
              <label htmlFor="wf-bp-title">任务标题</label>
              <input
                id="wf-bp-title"
                type="text"
                className="wb-input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
          </div>
          <div className="wb-field">
            <label htmlFor="wf-bp-text">需求说明</label>
            <textarea
              id="wf-bp-text"
              className="wb-textarea"
              style={{ minHeight: 86 }}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={`描述你的需求，将按上方「${definition?.name || workflow.name}」执行蓝图分步推进…`}
            />
          </div>
          {error && (
            <div className="wb-error" role="alert">
              {error}
            </div>
          )}
          <div className="wf-toolbar" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="wb-btn-ghost" onClick={onBack}>
              返回
            </button>
            <button
              type="button"
              className="wb-btn-accent"
              disabled={busy || needsApproval || !definition}
              onClick={() => void handleStart()}
            >
              {busy ? '正在启动…' : '开始执行'}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
