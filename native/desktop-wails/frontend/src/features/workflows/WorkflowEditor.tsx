/** 工作流编辑器：支持可视化节点编排与 YAML 源码双模式切换、模板套用、AI 微调、实时校验及一键保存并批准。 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ModelInfo } from '../../types';
import type { WorkflowRecord } from '../bots/types';
import { approveWorkflow, planWorkflow, updateWorkflow, validateWorkflow } from './api';
import { serializeWorkflowYaml, WORKFLOW_TEMPLATES } from './templates';
import { WorkflowCanvas, useWorkflowCanvasHeight, type WorkflowCanvasStepInfo } from './WorkflowCanvas';
import type { WorkflowDefinition, WorkflowHandIn, WorkflowOutcome, WorkflowStep, WorkflowStepMode } from './types';
import { HAND_IN_LABEL, PERMISSION_LABEL, STEP_MODE_LABEL } from './types';

export const SAMPLE_WORKFLOW_YAML = WORKFLOW_TEMPLATES[0].yaml;

interface Props {
  workflow?: WorkflowRecord | null;
  /** 自动规划生成的未保存草稿：名称与 YAML 预填到编辑器，保存后仍走新建流程。 */
  draft?: { name: string; yaml: string };
  models?: ModelInfo[];
  onCreate: (name: string, yaml: string) => Promise<WorkflowRecord>;
  onSaved: (workflow: WorkflowRecord, isNew: boolean) => void;
  onApproved: (workflow: WorkflowRecord) => void;
  onStart?: (workflow: WorkflowRecord) => void;
  onCancel: () => void;
}

type EditorTab = 'visual' | 'yaml';

/** 生成唯一的步骤 ID（如 step_3）。 */
function nextStepId(steps: WorkflowStep[]): string {
  const used = new Set(steps.map((s) => s.id));
  for (let i = steps.length + 1; i < steps.length + 100; i++) {
    const candidate = `step_${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `step_${Date.now()}`;
}

export function WorkflowEditor({ workflow, draft, models = [], onCreate, onSaved, onApproved, onStart, onCancel }: Props) {
  const isNew = !workflow;
  const [name, setName] = useState(workflow?.name || draft?.name || WORKFLOW_TEMPLATES[0].name);
  const [yaml, setYaml] = useState(workflow?.yaml || draft?.yaml || WORKFLOW_TEMPLATES[0].yaml);
  const [definition, setDefinition] = useState<WorkflowDefinition | null>(null);
  const [tab, setTab] = useState<EditorTab>('visual');
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [showLimits, setShowLimits] = useState(false);
  const [validateError, setValidateError] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState<WorkflowRecord | null>(workflow || null);
  const [dirty, setDirty] = useState(false);
  const [refineText, setRefineText] = useState('');
  const [refining, setRefining] = useState(false);
  const [refineNotice, setRefineNotice] = useState('');
  const canvasHeight = useWorkflowCanvasHeight(560, 760, 0.68);

  const validate = useCallback(async (raw: string): Promise<WorkflowDefinition | null> => {
    if (!raw.trim()) {
      setDefinition(null);
      setValidateError('定义为空');
      return null;
    }
    try {
      const res = await validateWorkflow(raw);
      setDefinition(res.definition);
      setValidateError('');
      setSelectedStepId((prev) => {
        if (prev && res.definition.steps.some((s) => s.id === prev)) return prev;
        return res.definition.steps[0]?.id || null;
      });
      return res.definition;
    } catch (err) {
      setDefinition(null);
      setValidateError(err instanceof Error ? err.message : '定义校验失败');
      return null;
    }
  }, []);

  useEffect(() => {
    void validate(yaml);
    // 首次与切换工作流时校验一次；后续在可视化修改或失焦/切 Tab 时同步。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id]);

  /** 可视化编辑器修改定义后，立即同步到 definition 与 yaml 字符串。 */
  const applyDefinition = useCallback((updater: (prev: WorkflowDefinition) => WorkflowDefinition) => {
    setDefinition((prev) => {
      if (!prev) return prev;
      const next = updater(prev);
      setYaml(serializeWorkflowYaml(next));
      setDirty(true);
      setValidateError('');
      setMessage('');
      return next;
    });
  }, []);

  const needsApproval = useMemo(() => {
    if (!current) return true;
    if (dirty) return true;
    return !current.approvedHash || current.approvedHash !== current.hash;
  }, [current, dirty]);

  const selectedStepIndex = useMemo(() => {
    if (!definition || !selectedStepId) return -1;
    return definition.steps.findIndex((s) => s.id === selectedStepId);
  }, [definition, selectedStepId]);

  const selectedStep = selectedStepIndex >= 0 && definition ? definition.steps[selectedStepIndex] : null;

  const switchTab = async (nextTab: EditorTab) => {
    if (nextTab === tab) return;
    if (nextTab === 'visual') {
      const def = await validate(yaml);
      if (!def) return;
    }
    setTab(nextTab);
  };

  const handleApplyTemplate = async (templateId: string) => {
    const tpl = WORKFLOW_TEMPLATES.find((t) => t.id === templateId);
    if (!tpl) return;
    setName(tpl.name);
    setYaml(tpl.yaml);
    setDirty(true);
    setMessage('');
    setError('');
    await validate(tpl.yaml);
  };

  const handleRefine = async (regenerate = false) => {
    if (!regenerate && !refineText.trim()) return;
    setRefining(true);
    setRefineNotice('');
    setError('');
    try {
      const result = await planWorkflow(
        regenerate
          ? { description: name || '根据当前定义重新规划', humanDecision: true, allowParallel: false }
          : { description: '', baseYaml: yaml, refineInstruction: refineText.trim() },
      );
      setName(result.name || name);
      setYaml(result.yaml);
      setDirty(true);
      await validate(result.yaml);
      setRefineNotice(result.summary || (regenerate ? '已重新规划流程图' : '已按意见微调流程图'));
      if (!regenerate) setRefineText('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '规划失败');
    } finally {
      setRefining(false);
    }
  };

  const handleSave = async (alsoApprove: boolean) => {
    setMessage('');
    setError('');
    const def = await validate(yaml);
    if (!def) {
      if (tab === 'visual') setTab('yaml');
      return;
    }
    const finalName = name.trim() || def.name;
    if (!finalName) {
      setError('请填写工作流名称');
      return;
    }
    // 确保顶层 name 字段与输入框一致
    const syncedYaml = def.name !== finalName ? serializeWorkflowYaml({ ...def, name: finalName }) : yaml;
    setBusy(true);
    try {
      let saved: WorkflowRecord;
      if (current) {
        saved = await updateWorkflow(current.id, { name: finalName, yaml: syncedYaml });
      } else {
        saved = await onCreate(finalName, syncedYaml);
      }
      setYaml(syncedYaml);
      setCurrent(saved);
      setDirty(false);
      onSaved(saved, !current);

      if (alsoApprove) {
        const approved = await approveWorkflow(saved.id);
        setCurrent(approved);
        setMessage('已保存并批准，现在可以直接启动任务。');
        onApproved(approved);
      } else {
        setMessage('已保存草稿。批准后即可启动任务。');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  /** 添加新步骤，并默认把上一步指向 end 的连线接到新步骤，新步骤指向 end。 */
  const handleAddStep = () => {
    if (!definition) return;
    const newId = nextStepId(definition.steps);
    const newStep: WorkflowStep = {
      id: newId,
      name: `步骤 ${definition.steps.length + 1}`,
      mode: 'auto',
      handIn: 'note',
      prompt: '请描述本步骤的具体执行要求与交付标准。',
      outcomes: [{ name: '完成', to: ['end'] }],
    };
    applyDefinition((prev) => {
      const steps = prev.steps.map((s, idx) => {
        if (idx !== prev.steps.length - 1) return s;
        // 如果最后一步有指向 end 的默认出边，自动衔接到新步骤，减少手动连线成本
        const outcomes = (s.outcomes || []).map((oc) =>
          oc.to.length === 1 && oc.to[0] === 'end' ? { ...oc, to: [newId] } : oc,
        );
        return { ...s, outcomes };
      });
      return { ...prev, steps: [...steps, newStep] };
    });
    setSelectedStepId(newId);
  };

  const updateSelectedStep = (patch: Partial<WorkflowStep>) => {
    if (selectedStepIndex < 0) return;
    applyDefinition((prev) => {
      const steps = prev.steps.map((s, idx) => (idx === selectedStepIndex ? { ...s, ...patch } : s));
      return { ...prev, steps };
    });
  };

  const renameSelectedStepId = (rawNextId: string) => {
    if (!selectedStep || selectedStepIndex < 0) return;
    const nextId = rawNextId.trim().replace(/\s+/g, '_');
    if (!nextId || nextId === selectedStep.id) return;
    if (definition?.steps.some((s, idx) => idx !== selectedStepIndex && s.id === nextId)) {
      setError(`步骤 ID「${nextId}」已存在`);
      return;
    }
    setError('');
    const oldId = selectedStep.id;
    applyDefinition((prev) => ({
      ...prev,
      steps: prev.steps.map((s, idx) => ({
        ...s,
        id: idx === selectedStepIndex ? nextId : s.id,
        reviewOf: s.reviewOf === oldId ? nextId : s.reviewOf,
        outcomes: (s.outcomes || []).map((oc) => ({
          ...oc,
          to: (oc.to || []).map((target) => (target === oldId ? nextId : target)),
        })),
      })),
    }));
    setSelectedStepId(nextId);
  };

  const moveSelectedStep = (delta: -1 | 1) => {
    if (!definition || selectedStepIndex < 0) return;
    const targetIdx = selectedStepIndex + delta;
    if (targetIdx < 0 || targetIdx >= definition.steps.length) return;
    applyDefinition((prev) => {
      const steps = [...prev.steps];
      const [moved] = steps.splice(selectedStepIndex, 1);
      steps.splice(targetIdx, 0, moved);
      return { ...prev, steps };
    });
  };

  const duplicateSelectedStep = () => {
    if (!definition || !selectedStep || selectedStepIndex < 0) return;
    const newId = nextStepId(definition.steps);
    const copy: WorkflowStep = {
      ...selectedStep,
      id: newId,
      name: `${selectedStep.name || selectedStep.id} 副本`,
      outcomes: (selectedStep.outcomes || []).map((o) => ({ ...o, to: [...o.to] })),
      input: selectedStep.input ? { ...selectedStep.input, choices: selectedStep.input.choices ? [...selectedStep.input.choices] : undefined } : undefined,
    };
    applyDefinition((prev) => {
      const steps = [...prev.steps];
      steps.splice(selectedStepIndex + 1, 0, copy);
      return { ...prev, steps };
    });
    setSelectedStepId(newId);
  };

  const deleteSelectedStep = () => {
    if (!definition || !selectedStep || definition.steps.length <= 1) return;
    const removedId = selectedStep.id;
    const nextSelected = definition.steps[selectedStepIndex + 1]?.id || definition.steps[selectedStepIndex - 1]?.id || null;
    applyDefinition((prev) => ({
      ...prev,
      steps: prev.steps
        .filter((s) => s.id !== removedId)
        .map((s) => ({
          ...s,
          reviewOf: s.reviewOf === removedId ? undefined : s.reviewOf,
          outcomes: (s.outcomes || []).map((oc) => ({
            ...oc,
            to: (oc.to || []).map((t) => (t === removedId ? 'end' : t)),
          })),
        })),
    }));
    setSelectedStepId(nextSelected);
  };

  const updateOutcome = (ocIdx: number, patch: Partial<WorkflowOutcome>) => {
    if (!selectedStep) return;
    const nextOutcomes = (selectedStep.outcomes || []).map((oc, i) => (i === ocIdx ? { ...oc, ...patch } : oc));
    updateSelectedStep({ outcomes: nextOutcomes });
  };

  const toggleOutcomeTarget = (ocIdx: number, targetId: string) => {
    if (!selectedStep) return;
    const oc = (selectedStep.outcomes || [])[ocIdx];
    if (!oc) return;
    if (targetId === 'end') {
      updateOutcome(ocIdx, { to: ['end'] });
      return;
    }
    const existing = (oc.to || []).filter((t) => t !== 'end');
    const next = existing.includes(targetId)
      ? existing.filter((t) => t !== targetId)
      : [...existing, targetId];
    updateOutcome(ocIdx, { to: next.length > 0 ? next : ['end'] });
  };

  const addOutcome = () => {
    if (!selectedStep) return;
    const nextOutcomes: WorkflowOutcome[] = [
      ...(selectedStep.outcomes || []),
      { name: selectedStep.mode === 'review' ? '需要修改' : '其他分支', to: [definition?.steps[0]?.id || 'end'] },
    ];
    updateSelectedStep({ outcomes: nextOutcomes });
  };

  const removeOutcome = (ocIdx: number) => {
    if (!selectedStep || (selectedStep.outcomes || []).length <= 1) return;
    updateSelectedStep({ outcomes: (selectedStep.outcomes || []).filter((_, i) => i !== ocIdx) });
  };

  const stepInfo = useCallback((step: WorkflowStep): WorkflowCanvasStepInfo => {
    const lines: string[] = [];
    if (step.mode === 'input') {
      if (step.input?.placeholder) lines.push(step.input.placeholder);
    } else if (step.prompt) {
      lines.push(step.prompt.replace(/\s+/g, ' ').trim());
    }
    const meta: string[] = [];
    if (step.permission) meta.push(PERMISSION_LABEL[step.permission] || step.permission);
    if (step.model) meta.push(step.model);
    else if (step.modelHint) meta.push(step.modelHint);
    if (meta.length > 0) lines.push(meta.join(' · '));
    return {
      lines: lines.length > 0 ? lines : undefined,
      badge: step.outcomes?.length ? `${step.outcomes.length} 分支` : undefined,
    };
  }, []);

  const targetOptions = useMemo(() => {
    const opts = (definition?.steps || []).map((s, idx) => ({
      id: s.id,
      label: `${String(idx + 1).padStart(2, '0')} ${s.name || s.id}`,
    }));
    opts.push({ id: 'end', label: '✓ 结束流程 (end)' });
    return opts;
  }, [definition]);

  return (
    <div className="wf-stack">
      <section className="wb-section" style={{ margin: 0 }}>
        {/* 顶部工具栏 */}
        <div className="wf-toolbar" style={{ marginBottom: 12 }}>
          <strong style={{ flex: 1, fontSize: 15 }}>
            {isNew ? (draft ? '确认工作流草稿' : '新建工作流') : `编排工作流 · ${current?.name || ''}`}
          </strong>
          {current && (
            <span className={`wf-badge ${needsApproval ? 'pending' : 'approved'}`}>
              {needsApproval ? (dirty ? '有未保存改动' : '待批准') : '已批准'}
            </span>
          )}
          <div className="wf-mode-switch" role="tablist" aria-label="编辑模式">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'visual'}
              className={tab === 'visual' ? 'active' : ''}
              onClick={() => void switchTab('visual')}
            >
              可视化编排
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'yaml'}
              className={tab === 'yaml' ? 'active' : ''}
              onClick={() => void switchTab('yaml')}
            >
              YAML 源码
            </button>
          </div>
          <button type="button" className="wb-btn-ghost" onClick={onCancel}>
            返回
          </button>
        </div>

        {/* 基本信息 + 模板套用 */}
        <div className="wf-editor-meta-row">
          <div className="wb-field" style={{ flex: '1 1 200px' }}>
            <label htmlFor="wf-edit-name">工作流名称</label>
            <input
              id="wf-edit-name"
              type="text"
              className="wb-input"
              value={name}
              onChange={(e) => {
                const nextName = e.target.value;
                setName(nextName);
                if (definition) {
                  applyDefinition((prev) => ({ ...prev, name: nextName }));
                } else {
                  setDirty(true);
                }
              }}
              placeholder="例如：功能开发与代码审查"
            />
          </div>
          <div className="wb-field" style={{ flex: '1.5 1 260px' }}>
            <label htmlFor="wf-edit-desc">简短说明</label>
            <input
              id="wf-edit-desc"
              type="text"
              className="wb-input"
              value={definition?.description || ''}
              disabled={!definition}
              onChange={(e) => applyDefinition((prev) => ({ ...prev, description: e.target.value }))}
              placeholder="一句话说明这条工作流适用什么场景"
            />
          </div>
          <div className="wb-field" style={{ flex: '0 1 200px' }}>
            <label htmlFor="wf-edit-tpl">套用内置模板</label>
            <select
              id="wf-edit-tpl"
              className="wb-select"
              value=""
              onChange={(e) => {
                if (e.target.value) void handleApplyTemplate(e.target.value);
              }}
            >
              <option value="">选择模板替换当前定义…</option>
              {WORKFLOW_TEMPLATES.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  {tpl.name}（{tpl.stepsCount} 步）
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* AI 微调栏 */}
        <div className="wf-refine-bar">
          <input
            type="text"
            className="wb-input"
            aria-label="微调流程图"
            value={refineText}
            onChange={(e) => setRefineText(e.target.value)}
            placeholder="让 AI 帮你微调流程图（如：在编码后加一步安全审计、把调研拆成两个并行步骤）…"
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleRefine(false);
              }
            }}
          />
          <button
            type="button"
            className="wb-btn-accent"
            disabled={refining || !refineText.trim()}
            onClick={() => void handleRefine(false)}
          >
            {refining ? '规划中…' : 'AI 微调'}
          </button>
          <button
            type="button"
            className="wb-btn-ghost"
            disabled={refining}
            onClick={() => void handleRefine(true)}
          >
            重新规划
          </button>
        </div>
        {refineNotice && <div className="wf-note" style={{ marginTop: 8 }}>{refineNotice}</div>}

        {/* 主体区域：可视化模式 vs YAML 模式 */}
        {tab === 'visual' ? (
          <div className="wf-editor-split" style={{ marginTop: 12 }}>
            <div className="wf-stack">
              {definition ? (
                <>
                  <WorkflowCanvas
                    definition={definition}
                    selectedStepId={selectedStepId}
                    onSelectStep={setSelectedStepId}
                    stepInfo={stepInfo}
                    height={canvasHeight}
                    toolbarExtra={
                      <button type="button" className="wf-canvas-add-btn" onClick={handleAddStep}>
                        ＋ 添加步骤
                      </button>
                    }
                  />

                  {/* 全局运行限制折叠条 */}
                  <div className="wf-limits-bar">
                    <button
                      type="button"
                      className="wf-limits-toggle"
                      onClick={() => setShowLimits((v) => !v)}
                    >
                      <span>
                        全局护栏：打回上限 {definition.limits.sendBack} 次 · 最多 {definition.limits.maxRounds} 轮 · 最长{' '}
                        {definition.limits.maxDurationMinutes} 分钟 · 并行 {definition.limits.maxParallel}
                      </span>
                      <span>{showLimits ? '收起 ▴' : '调整 ▾'}</span>
                    </button>
                    {showLimits && (
                      <div className="wf-limits-grid">
                        <label>
                          <span>打回上限</span>
                          <input
                            type="number"
                            min={1}
                            max={20}
                            className="wb-input"
                            value={definition.limits.sendBack}
                            onChange={(e) =>
                              applyDefinition((prev) => ({
                                ...prev,
                                limits: { ...prev.limits, sendBack: Math.max(1, Math.min(20, Number(e.target.value) || 1)) },
                              }))
                            }
                          />
                        </label>
                        <label>
                          <span>最大轮次</span>
                          <input
                            type="number"
                            min={1}
                            max={5000}
                            className="wb-input"
                            value={definition.limits.maxRounds}
                            onChange={(e) =>
                              applyDefinition((prev) => ({
                                ...prev,
                                limits: { ...prev.limits, maxRounds: Math.max(1, Math.min(5000, Number(e.target.value) || 30)) },
                              }))
                            }
                          />
                        </label>
                        <label>
                          <span>最长时长（分）</span>
                          <input
                            type="number"
                            min={5}
                            max={43200}
                            className="wb-input"
                            value={definition.limits.maxDurationMinutes}
                            onChange={(e) =>
                              applyDefinition((prev) => ({
                                ...prev,
                                limits: {
                                  ...prev.limits,
                                  maxDurationMinutes: Math.max(5, Math.min(43200, Number(e.target.value) || 240)),
                                },
                              }))
                            }
                          />
                        </label>
                        <label>
                          <span>最大并行数</span>
                          <input
                            type="number"
                            min={1}
                            max={9}
                            className="wb-input"
                            value={definition.limits.maxParallel}
                            onChange={(e) =>
                              applyDefinition((prev) => ({
                                ...prev,
                                limits: { ...prev.limits, maxParallel: Math.max(1, Math.min(9, Number(e.target.value) || 2)) },
                              }))
                            }
                          />
                        </label>
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <div className="wb-empty">
                  YAML 存在语法或结构错误，请切换到「YAML 源码」修正后再使用可视化编排。
                </div>
              )}
            </div>

            {/* 右侧步骤属性检查器 */}
            <aside className="wf-inspector">
              <section className="wb-section" style={{ margin: 0 }}>
                {!selectedStep || !definition ? (
                  <div className="wb-empty">点击左侧画布上的任意步骤节点，在这里编辑名称、指令与流转分支。</div>
                ) : (
                  <div className="wf-stack" style={{ gap: 10 }}>
                    <div className="wf-step-inspector-head">
                      <strong>
                        步骤 {String(selectedStepIndex + 1).padStart(2, '0')} · {selectedStep.name || selectedStep.id}
                      </strong>
                      <div className="wf-step-inspector-ops">
                        <button
                          type="button"
                          className="wf-icon-btn"
                          title="上移"
                          disabled={selectedStepIndex === 0}
                          onClick={() => moveSelectedStep(-1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="wf-icon-btn"
                          title="下移"
                          disabled={selectedStepIndex === definition.steps.length - 1}
                          onClick={() => moveSelectedStep(1)}
                        >
                          ↓
                        </button>
                        <button type="button" className="wf-icon-btn" title="复制步骤" onClick={duplicateSelectedStep}>
                          复制
                        </button>
                        <button
                          type="button"
                          className="wf-icon-btn danger"
                          title="删除步骤"
                          disabled={definition.steps.length <= 1}
                          onClick={deleteSelectedStep}
                        >
                          删除
                        </button>
                      </div>
                    </div>

                    <div className="wb-row-2">
                      <div className="wb-field">
                        <label htmlFor="wf-step-name">步骤名称</label>
                        <input
                          id="wf-step-name"
                          type="text"
                          className="wb-input"
                          value={selectedStep.name || ''}
                          onChange={(e) => updateSelectedStep({ name: e.target.value })}
                          placeholder="步骤显示名称"
                        />
                      </div>
                      <div className="wb-field">
                        <label htmlFor="wf-step-id">步骤 ID</label>
                        <input
                          id="wf-step-id"
                          type="text"
                          className="wb-input wf-mono"
                          defaultValue={selectedStep.id}
                          key={`step-id-${selectedStep.id}`}
                          onBlur={(e) => renameSelectedStepId(e.target.value)}
                        />
                      </div>
                    </div>

                    <div className="wb-row-2">
                      <div className="wb-field">
                        <label htmlFor="wf-step-mode">执行模式</label>
                        <select
                          id="wf-step-mode"
                          className="wb-select"
                          value={selectedStep.mode || 'auto'}
                          onChange={(e) => {
                            const nextMode = e.target.value as WorkflowStepMode;
                            const patch: Partial<WorkflowStep> = { mode: nextMode };
                            if (nextMode === 'input' && !selectedStep.input) {
                              patch.input = { placeholder: '请提供本步骤所需信息…', required: true };
                            }
                            if (nextMode === 'review' && (selectedStep.outcomes || []).length < 2 && selectedStepIndex > 0) {
                              const prevId = definition.steps[selectedStepIndex - 1].id;
                              patch.outcomes = [
                                { name: '通过', to: ['end'] },
                                { name: '需要修改', to: [prevId] },
                              ];
                              patch.reviewOf = prevId;
                            }
                            updateSelectedStep(patch);
                          }}
                        >
                          {(['auto', 'input', 'review', 'collab'] as WorkflowStepMode[]).map((m) => (
                            <option key={m} value={m}>
                              {STEP_MODE_LABEL[m]}
                            </option>
                          ))}
                        </select>
                      </div>

                      {(selectedStep.mode === 'auto' || selectedStep.mode === 'collab' || !selectedStep.mode) && (
                        <div className="wb-field">
                          <label htmlFor="wf-step-handin">交付形式</label>
                          <select
                            id="wf-step-handin"
                            className="wb-select"
                            value={selectedStep.handIn || 'note'}
                            onChange={(e) => updateSelectedStep({ handIn: e.target.value as WorkflowHandIn })}
                          >
                            {(['note', 'document', 'outcome'] as WorkflowHandIn[]).map((h) => (
                              <option key={h} value={h}>
                                {HAND_IN_LABEL[h]}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}

                      {selectedStep.mode === 'review' && (
                        <div className="wb-field">
                          <label htmlFor="wf-step-reviewof">审阅对象</label>
                          <select
                            id="wf-step-reviewof"
                            className="wb-select"
                            value={selectedStep.reviewOf || ''}
                            onChange={(e) => updateSelectedStep({ reviewOf: e.target.value || undefined })}
                          >
                            <option value="">不限定</option>
                            {definition.steps
                              .filter((s) => s.id !== selectedStep.id)
                              .map((s) => (
                                <option key={s.id} value={s.id}>
                                  {s.name || s.id}
                                </option>
                              ))}
                          </select>
                        </div>
                      )}
                    </div>

                    {selectedStep.mode === 'input' ? (
                      <>
                        <div className="wb-field">
                          <label htmlFor="wf-step-placeholder">输入提示语</label>
                          <input
                            id="wf-step-placeholder"
                            type="text"
                            className="wb-input"
                            value={selectedStep.input?.placeholder || ''}
                            onChange={(e) =>
                              updateSelectedStep({
                                input: { ...selectedStep.input, placeholder: e.target.value },
                              })
                            }
                            placeholder="提示用户需要输入什么"
                          />
                        </div>
                        <div className="wb-field">
                          <label htmlFor="wf-step-choices">快捷选项（逗号分隔，可选）</label>
                          <input
                            id="wf-step-choices"
                            type="text"
                            className="wb-input"
                            value={(selectedStep.input?.choices || []).join(', ')}
                            onChange={(e) => {
                              const choices = e.target.value
                                .split(/[,，]/)
                                .map((s) => s.trim())
                                .filter(Boolean);
                              updateSelectedStep({
                                input: { ...selectedStep.input, choices: choices.length > 0 ? choices : undefined },
                              });
                            }}
                            placeholder="例如：快速版, 完整版"
                          />
                        </div>
                        <label className="wf-check-inline">
                          <input
                            type="checkbox"
                            checked={Boolean(selectedStep.input?.required)}
                            onChange={(e) =>
                              updateSelectedStep({
                                input: { ...selectedStep.input, required: e.target.checked },
                              })
                            }
                          />
                          <span>要求必须填写输入内容后才能继续</span>
                        </label>
                      </>
                    ) : (
                      <>
                        {selectedStep.mode !== 'review' && (
                          <div className="wb-row-2">
                            <div className="wb-field">
                              <label htmlFor="wf-step-perm">默认权限</label>
                              <select
                                id="wf-step-perm"
                                className="wb-select"
                                value={selectedStep.permission || ''}
                                onChange={(e) => updateSelectedStep({ permission: e.target.value || undefined })}
                              >
                                {Object.entries(PERMISSION_LABEL).map(([k, label]) => (
                                  <option key={k} value={k}>
                                    {label}
                                  </option>
                                ))}
                              </select>
                            </div>
                            <div className="wb-field">
                              <label htmlFor="wf-step-model">指定模型</label>
                              <select
                                id="wf-step-model"
                                className="wb-select"
                                value={selectedStep.model || ''}
                                onChange={(e) => updateSelectedStep({ model: e.target.value || undefined })}
                              >
                                <option value="">跟随工作流默认</option>
                                {models.map((m) => (
                                  <option key={m.id} value={m.id}>
                                    {m.name || m.id}
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>
                        )}
                        <div className="wb-field">
                          <label htmlFor="wf-step-prompt">
                            {selectedStep.mode === 'review' ? '审查重点说明（可选）' : '步骤指令（Prompt）'}
                          </label>
                          <textarea
                            id="wf-step-prompt"
                            className="wb-textarea"
                            style={{ minHeight: 96 }}
                            value={selectedStep.prompt || ''}
                            onChange={(e) => updateSelectedStep({ prompt: e.target.value })}
                            placeholder={
                              selectedStep.mode === 'review'
                                ? '提醒审查人重点检查哪些方面…'
                                : '写明这一步智能体要做什么、输出什么、满足什么标准…'
                            }
                          />
                        </div>
                      </>
                    )}

                    {/* 流转分支编辑器 */}
                    <div className="wf-outcomes-editor">
                      <div className="wf-outcomes-editor-head">
                        <label>流转分支（Outcomes）</label>
                        <button type="button" className="wf-link-btn" onClick={addOutcome}>
                          ＋ 添加分支
                        </button>
                      </div>
                      {(selectedStep.outcomes || []).map((oc, ocIdx) => {
                        const isParallel = (oc.to || []).length > 1;
                        return (
                          <div key={ocIdx} className="wf-outcome-row">
                            <div className="wf-outcome-row-top">
                              <input
                                type="text"
                                className="wb-input"
                                value={oc.name}
                                onChange={(e) => updateOutcome(ocIdx, { name: e.target.value })}
                                placeholder="结果名（如：通过 / 打回）"
                              />
                              <button
                                type="button"
                                className="wf-icon-btn danger"
                                title="删除分支"
                                disabled={(selectedStep.outcomes || []).length <= 1}
                                onClick={() => removeOutcome(ocIdx)}
                              >
                                ×
                              </button>
                            </div>
                            <div className="wf-outcome-targets">
                              <span className="wf-outcome-targets-label">
                                流向{isParallel ? '（并行多目标）' : ''}：
                              </span>
                              <div className="wf-target-chips">
                                {targetOptions.map((opt) => {
                                  const active = (oc.to || []).includes(opt.id);
                                  return (
                                    <button
                                      key={opt.id}
                                      type="button"
                                      className={`wf-target-chip${active ? ' active' : ''}`}
                                      onClick={() => toggleOutcomeTarget(ocIdx, opt.id)}
                                      title="点击切换目标；选择多个步骤可触发并行分支"
                                    >
                                      {opt.label}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </section>
            </aside>
          </div>
        ) : (
          /* YAML 源码模式 */
          <div className="wf-layout" style={{ marginTop: 12 }}>
            <div className="wf-stack">
              <div className="wb-field">
                <label htmlFor="wf-edit-yaml">定义（YAML · Format 2）</label>
                <textarea
                  id="wf-edit-yaml"
                  className="wb-textarea"
                  style={{ minHeight: 420, fontFamily: 'var(--mono, ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace)' }}
                  value={yaml}
                  onChange={(e) => {
                    setYaml(e.target.value);
                    setDirty(true);
                    setValidateError('');
                    setMessage('');
                  }}
                  onBlur={() => void validate(yaml)}
                  spellCheck={false}
                />
              </div>
            </div>

            <aside className="wf-inspector">
              {definition ? (
                <section className="wb-section" style={{ margin: 0 }}>
                  <div className="wb-section-head">
                    <h2 className="wb-section-title">实时画布预览</h2>
                    <span className="wb-section-sub">{definition.steps.length} 步</span>
                  </div>
                  <WorkflowCanvas definition={definition} stepInfo={stepInfo} height={480} />
                </section>
              ) : (
                <div className="wb-empty">修正 YAML 校验错误后会在这里实时渲染步骤流程图。</div>
              )}
            </aside>
          </div>
        )}

        {/* 底部保存与批准栏 */}
        <div className="wf-editor-footer">
          <div className="wf-editor-footer-status">
            {validateError && <span className="wf-inline-error">{validateError}</span>}
            {!validateError && error && <span className="wf-inline-error">{error}</span>}
            {!validateError && !error && message && <span className="wf-inline-ok">{message}</span>}
          </div>
          <div className="wf-toolbar">
            <button type="button" className="wb-btn-ghost" onClick={() => void validate(yaml)}>
              校验定义
            </button>
            <button type="button" className="wb-btn-ghost" disabled={busy} onClick={() => void handleSave(false)}>
              {busy ? '处理中…' : current ? '仅保存草稿' : '保存草稿'}
            </button>
            <button type="button" className="wb-btn-accent" disabled={busy} onClick={() => void handleSave(true)}>
              {busy ? '处理中…' : '保存并批准'}
            </button>
            {current && !needsApproval && onStart && (
              <button type="button" className="wb-btn-ink" onClick={() => onStart(current)}>
                立即启动 →
              </button>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
