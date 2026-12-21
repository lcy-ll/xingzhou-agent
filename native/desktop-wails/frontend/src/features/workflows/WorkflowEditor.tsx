/** 工作流编辑器：全屏画布工作台，支持画布/分屏/YAML 三视图、节点即点即改、撤销重做与 AI 微调。 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ModelInfo } from '../../types';
import type { WorkflowRecord } from '../bots/types';
import { approveWorkflow, planWorkflow, updateWorkflow, validateWorkflow } from './api';
import { serializeWorkflowYaml, WORKFLOW_TEMPLATES } from './templates';
import { WorkflowCanvas, type WorkflowCanvasStepInfo } from './WorkflowCanvas';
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

type EditorTab = 'canvas' | 'split' | 'yaml';
type InspectorTab = 'step' | 'flow';

interface HistorySnapshot {
  definition: WorkflowDefinition;
  yaml: string;
}

const EDITOR_TABS: { id: EditorTab; label: string }[] = [
  { id: 'canvas', label: '画布' },
  { id: 'split', label: '分屏' },
  { id: 'yaml', label: 'YAML' },
];

/** 生成唯一的步骤 ID（如 step_3）。 */
function nextStepId(steps: { id: string }[]): string {
  const used = new Set(steps.map((s) => s.id));
  for (let i = steps.length + 1; i < steps.length + 100; i++) {
    const candidate = `step_${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `step_${Date.now()}`;
}

export function WorkflowEditor({ workflow, draft, models = [], onCreate, onSaved, onApproved, onStart, onCancel }: Props) {
  const [name, setName] = useState(workflow?.name || draft?.name || WORKFLOW_TEMPLATES[0].name);
  const [yaml, setYaml] = useState(workflow?.yaml || draft?.yaml || WORKFLOW_TEMPLATES[0].yaml);
  const [definition, setDefinition] = useState<WorkflowDefinition | null>(null);
  const definitionRef = useRef<WorkflowDefinition | null>(null);
  const [tab, setTab] = useState<EditorTab>('canvas');
  const [panelTab, setPanelTab] = useState<InspectorTab>('step');
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [validateError, setValidateError] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState<WorkflowRecord | null>(workflow || null);
  const [dirty, setDirty] = useState(false);
  const [refineText, setRefineText] = useState('');
  const [refining, setRefining] = useState(false);
  const [refineNotice, setRefineNotice] = useState('');

  // 撤销/重做：结构变更立即入栈，连续输入同一字段时 800ms 内合并为一个快照。
  const historyRef = useRef<{ undo: HistorySnapshot[]; redo: HistorySnapshot[] }>({ undo: [], redo: [] });
  const lastCoalesceRef = useRef<{ key: string; at: number } | null>(null);
  const [, forceHistory] = useState(0);

  const validate = useCallback(async (raw: string): Promise<WorkflowDefinition | null> => {
    if (!raw.trim()) {
      definitionRef.current = null;
      setDefinition(null);
      setValidateError('定义为空');
      return null;
    }
    try {
      const res = await validateWorkflow(raw);
      definitionRef.current = res.definition;
      setDefinition(res.definition);
      setValidateError('');
      setSelectedStepId((prev) => {
        if (prev && res.definition.steps.some((s) => s.id === prev)) return prev;
        return res.definition.steps[0]?.id || null;
      });
      return res.definition;
    } catch (err) {
      definitionRef.current = null;
      setDefinition(null);
      setValidateError(err instanceof Error ? err.message : '定义校验失败');
      return null;
    }
  }, []);

  useEffect(() => {
    void validate(yaml);
    // 首次与切换工作流时校验一次；后续在可视化修改或切换视图/失焦时同步。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id]);

  /** 可视化编辑器修改定义后，立即同步到 definition、yaml 字符串与撤销栈。 */
  const applyDefinition = useCallback(
    (updater: (prev: WorkflowDefinition) => WorkflowDefinition, opts?: { coalesce?: string }) => {
      const prev = definitionRef.current;
      if (!prev) return;
      const next = updater(prev);
      if (next === prev) return;
      const now = Date.now();
      const key = opts?.coalesce || '';
      const last = lastCoalesceRef.current;
      const coalesced = Boolean(key && last && last.key === key && now - last.at < 800);
      if (!coalesced) {
        historyRef.current.undo.push({ definition: prev, yaml: serializeWorkflowYaml(prev) });
        if (historyRef.current.undo.length > 60) historyRef.current.undo.shift();
        historyRef.current.redo = [];
      }
      lastCoalesceRef.current = key ? { key, at: now } : null;
      definitionRef.current = next;
      setDefinition(next);
      setYaml(serializeWorkflowYaml(next));
      setDirty(true);
      setValidateError('');
      setMessage('');
      forceHistory((v) => v + 1);
    },
    [],
  );

  const canUndo = historyRef.current.undo.length > 0;
  const canRedo = historyRef.current.redo.length > 0;

  const undo = useCallback(() => {
    const prev = historyRef.current.undo.pop();
    const currentDef = definitionRef.current;
    if (!prev || !currentDef) return;
    historyRef.current.redo.push({ definition: currentDef, yaml: serializeWorkflowYaml(currentDef) });
    lastCoalesceRef.current = null;
    definitionRef.current = prev.definition;
    setDefinition(prev.definition);
    setYaml(prev.yaml);
    setDirty(true);
    setValidateError('');
    setMessage('');
    setSelectedStepId((id) =>
      id && prev.definition.steps.some((s) => s.id === id) ? id : prev.definition.steps[0]?.id || null,
    );
    forceHistory((v) => v + 1);
  }, []);

  const redo = useCallback(() => {
    const next = historyRef.current.redo.pop();
    const currentDef = definitionRef.current;
    if (!next || !currentDef) return;
    historyRef.current.undo.push({ definition: currentDef, yaml: serializeWorkflowYaml(currentDef) });
    lastCoalesceRef.current = null;
    definitionRef.current = next.definition;
    setDefinition(next.definition);
    setYaml(next.yaml);
    setDirty(true);
    setValidateError('');
    setMessage('');
    setSelectedStepId((id) =>
      id && next.definition.steps.some((s) => s.id === id) ? id : next.definition.steps[0]?.id || null,
    );
    forceHistory((v) => v + 1);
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
    if (nextTab !== 'yaml') {
      const def = await validate(yaml);
      if (!def) {
        setTab('yaml');
        return;
      }
    }
    setTab(nextTab);
  };

  const handleSelectStep = useCallback((stepId: string) => {
    setSelectedStepId(stepId);
    setPanelTab('step');
  }, []);

  const handleApplyTemplate = async (templateId: string) => {
    const tpl = WORKFLOW_TEMPLATES.find((t) => t.id === templateId);
    if (!tpl) return;
    setName(tpl.name);
    setYaml(tpl.yaml);
    setDirty(true);
    setMessage('');
    setError('');
    historyRef.current = { undo: [], redo: [] };
    lastCoalesceRef.current = null;
    forceHistory((v) => v + 1);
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
      historyRef.current = { undo: [], redo: [] };
      lastCoalesceRef.current = null;
      forceHistory((v) => v + 1);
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
      setTab('yaml');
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

  /** 在当前选中步骤之后插入新节点，并自动把原出口接到新节点。 */
  const handleAddStep = (mode: 'auto' | 'input' = 'auto') => {
    const prev = definitionRef.current;
    if (!prev) return;
    const newId = nextStepId(prev.steps);
    const insertIndex = selectedStepIndex >= 0 ? selectedStepIndex : prev.steps.length - 1;
    const newStep: WorkflowStep =
      mode === 'input'
        ? {
            id: newId,
            name: `输入 ${prev.steps.length + 1}`,
            mode: 'input',
            handIn: 'note',
            input: { placeholder: '请输入本步骤所需信息…', required: true },
            prompt: '',
            outcomes: [{ name: '已填写', to: ['end'] }],
          }
        : {
            id: newId,
            name: `步骤 ${prev.steps.length + 1}`,
            mode: 'auto',
            handIn: 'note',
            prompt: '请描述本步骤的具体执行要求与交付标准。',
            outcomes: [{ name: '完成', to: ['end'] }],
          };
    applyDefinition((currentDef) => {
      const steps = [...currentDef.steps];
      if (insertIndex >= 0 && steps[insertIndex]) {
        const targets = new Set<string>();
        (steps[insertIndex].outcomes || []).forEach((oc) => (oc.to || []).forEach((t) => targets.add(t)));
        if (targets.size === 0) targets.add('end');
        newStep.outcomes = [{ name: newStep.outcomes[0]?.name || '完成', to: [...targets] }];
        const outgoing = steps[insertIndex].outcomes?.length
          ? steps[insertIndex].outcomes
          : [{ name: '完成', to: ['end'] }];
        steps[insertIndex] = {
          ...steps[insertIndex],
          outcomes: outgoing.map((oc) => ({ ...oc, to: [newId] })),
        };
        steps.splice(insertIndex + 1, 0, newStep);
      } else {
        steps.push(newStep);
      }
      return { ...currentDef, steps };
    });
    setSelectedStepId(newId);
    setPanelTab('step');
  };

  /** 在选中步骤之后加入两个并行分支，共享原出口。 */
  const handleAddParallel = () => {
    const prev = definitionRef.current;
    if (!prev) return;
    const idA = nextStepId(prev.steps);
    const idB = nextStepId([...prev.steps, { id: idA }]);
    const insertIndex = selectedStepIndex >= 0 ? selectedStepIndex : prev.steps.length - 1;
    const seq = prev.steps.length + 1;
    const makeBranch = (id: string, suffix: string): WorkflowStep => ({
      id,
      name: `并行步骤 ${seq}${suffix}`,
      mode: 'auto',
      handIn: 'note',
      prompt: '请描述这条并行分支的执行要求。',
      outcomes: [{ name: '完成', to: ['end'] }],
    });
    const branchA = makeBranch(idA, 'A');
    const branchB = makeBranch(idB, 'B');
    applyDefinition((currentDef) => {
      const steps = [...currentDef.steps];
      if (insertIndex >= 0 && steps[insertIndex]) {
        const targets = new Set<string>();
        (steps[insertIndex].outcomes || []).forEach((oc) => (oc.to || []).forEach((t) => targets.add(t)));
        if (targets.size === 0) targets.add('end');
        branchA.outcomes = [{ name: '完成', to: [...targets] }];
        branchB.outcomes = [{ name: '完成', to: [...targets] }];
        steps[insertIndex] = { ...steps[insertIndex], outcomes: [{ name: '并行', to: [idA, idB] }] };
        steps.splice(insertIndex + 1, 0, branchA, branchB);
      } else {
        steps.push(branchA, branchB);
      }
      return { ...currentDef, steps };
    });
    setSelectedStepId(idA);
    setPanelTab('step');
  };

  const updateSelectedStep = (patch: Partial<WorkflowStep>, coalesce?: string) => {
    if (selectedStepIndex < 0) return;
    const stepId = selectedStepId;
    applyDefinition(
      (prev) => ({ ...prev, steps: prev.steps.map((s, idx) => (idx === selectedStepIndex ? { ...s, ...patch } : s)) }),
      coalesce ? { coalesce: `${coalesce}-${stepId}` } : undefined,
    );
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
      input: selectedStep.input
        ? { ...selectedStep.input, choices: selectedStep.input.choices ? [...selectedStep.input.choices] : undefined }
        : undefined,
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

  const changeStepMode = (mode: WorkflowStepMode) => {
    if (!selectedStep) return;
    const patch: Partial<WorkflowStep> = { mode };
    if (mode === 'input' && !selectedStep.input) {
      patch.input = { placeholder: '请提供本步骤所需信息…', required: true };
    }
    if (mode === 'review' && (selectedStep.outcomes || []).length < 2 && selectedStepIndex > 0) {
      const prevId = definition?.steps[selectedStepIndex - 1].id;
      if (prevId) {
        patch.outcomes = [
          { name: '通过', to: ['end'] },
          { name: '需要修改', to: [prevId] },
        ];
        patch.reviewOf = prevId;
      }
    }
    updateSelectedStep(patch);
  };

  const updateOutcome = (ocIdx: number, patch: Partial<WorkflowOutcome>) => {
    if (!selectedStep) return;
    const nextOutcomes = (selectedStep.outcomes || []).map((oc, i) => (i === ocIdx ? { ...oc, ...patch } : oc));
    updateSelectedStep({ outcomes: nextOutcomes }, `outcome-name-${ocIdx}`);
  };

  const toggleOutcomeTarget = (ocIdx: number, targetId: string) => {
    if (!selectedStep) return;
    const oc = (selectedStep.outcomes || [])[ocIdx];
    if (!oc) return;
    let next: string[];
    if (targetId === 'end') {
      next = ['end'];
    } else {
      const existing = (oc.to || []).filter((t) => t !== 'end');
      next = existing.includes(targetId) ? existing.filter((t) => t !== targetId) : [...existing, targetId];
      if (next.length === 0) next = ['end'];
    }
    const nextOutcomes = (selectedStep.outcomes || []).map((item, i) => (i === ocIdx ? { ...item, to: next } : item));
    updateSelectedStep({ outcomes: nextOutcomes });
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
    opts.push({ id: 'end', label: '✓ 完成流程' });
    return opts;
  }, [definition]);

  // 画布快捷键：Delete/Backspace 删除选中节点，⌘/Ctrl+Z 撤销，⇧⌘/Ctrl+Z 重做。
  // 用 ref 持有最新回调，键盘监听只绑定一次，避免每次输入/切换节点都重复解绑重绑。
  const shortcutsRef = useRef({ tab, selectedStep, undo, redo, deleteSelectedStep });
  shortcutsRef.current = { tab, selectedStep, undo, redo, deleteSelectedStep };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing = Boolean(target?.closest('input, textarea, select, [contenteditable="true"]'));
      if (typing) return;
      const latest = shortcutsRef.current;
      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) latest.redo();
        else latest.undo();
        return;
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && latest.tab === 'canvas' && latest.selectedStep) {
        event.preventDefault();
        latest.deleteSelectedStep();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const orderedModes = (['auto', 'input', 'collab', 'review'] as WorkflowStepMode[]).map(
    (m) => [m, STEP_MODE_LABEL[m]] as [WorkflowStepMode, string],
  );

  const headerBadge = current ? (
    <span className={`wf-badge ${needsApproval ? 'pending' : 'approved'}`}>
      {needsApproval ? (dirty ? '有未保存改动' : '待批准') : '已批准'}
    </span>
  ) : (
    <span className="wf-badge pending">{dirty ? '未保存草稿' : '新建'}</span>
  );

  const statusText = busy ? '保存中…' : dirty ? '未保存' : current ? '已保存' : '草稿';

  const canvasToolbar = (
    <div className="wf-canvas-toolbar" role="toolbar" aria-label="画布操作">
      <button type="button" className="wf-canvas-add-btn" onClick={() => handleAddStep('auto')}>
        ＋ 步骤
      </button>
      <button type="button" className="wf-canvas-add-btn" onClick={() => handleAddStep('input')}>
        ＋ 输入节点
      </button>
      <button type="button" className="wf-canvas-add-btn" onClick={handleAddParallel}>
        ＋ 并行
      </button>
      <span className="wf-canvas-toolbar-sep" aria-hidden="true" />
      <button
        type="button"
        className="wf-canvas-undo-btn"
        title="撤销（⌘Z）"
        aria-label="撤销"
        disabled={!canUndo}
        onClick={undo}
      >
        ↶
      </button>
      <button
        type="button"
        className="wf-canvas-undo-btn"
        title="重做（⇧⌘Z）"
        aria-label="重做"
        disabled={!canRedo}
        onClick={redo}
      >
        ↷
      </button>
    </div>
  );

  const refineBar = (
    <div className="wf-ai-bar">
      <span className="wf-ai-spark" aria-hidden="true">
        ✦
      </span>
      <input
        type="text"
        className="wf-ai-input"
        aria-label="微调流程图"
        value={refineText}
        onChange={(e) => setRefineText(e.target.value)}
        placeholder="用自然语言描述修改意图，AI 原地更新流程图…"
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void handleRefine(false);
          }
        }}
      />
      <button
        type="button"
        className="wf-ai-replan"
        disabled={refining}
        onClick={() => void handleRefine(true)}
        title="按当前名称重新规划整条流程"
      >
        重新规划
      </button>
      <button
        type="button"
        className="wf-ai-apply"
        disabled={refining || !refineText.trim()}
        onClick={() => void handleRefine(false)}
      >
        {refining ? '更新中…' : '改写'}
      </button>
    </div>
  );

  const stepPanel = !selectedStep || !definition ? (
    <div className="wf-insp-empty">
      <strong>选择一个节点开始编辑</strong>
      <p>点击画布上的任意步骤，在这里修改名称、模式、指令与流转分支。画布可拖动平移、滚轮缩放。</p>
    </div>
  ) : (
    <div className="wf-insp-content">
      <div className="wf-insp-head">
        <div className="wf-insp-head-title">
          <span className="wf-insp-step-no">步骤 {String(selectedStepIndex + 1).padStart(2, '0')}</span>
          <strong>{selectedStep.name || selectedStep.id}</strong>
        </div>
        <div className="wf-step-inspector-ops">
          <button
            type="button"
            className="wf-icon-btn"
            title="上移"
            aria-label="上移步骤"
            disabled={selectedStepIndex === 0}
            onClick={() => moveSelectedStep(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            className="wf-icon-btn"
            title="下移"
            aria-label="下移步骤"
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
            title="删除步骤（Delete）"
            disabled={definition.steps.length <= 1}
            onClick={deleteSelectedStep}
          >
            删除
          </button>
        </div>
      </div>

      <section className="wf-insp-card">
        <div className="wf-insp-card-title">基本信息</div>
        <div className="wf-insp-grid-2">
          <div className="wb-field">
            <label htmlFor="wf-step-name">步骤名称</label>
            <input
              id="wf-step-name"
              type="text"
              className="wb-input"
              value={selectedStep.name || ''}
              onChange={(e) => updateSelectedStep({ name: e.target.value }, 'step-name')}
              placeholder="例如：实现改动"
            />
          </div>
          <div className="wb-field">
            <label htmlFor="wf-step-id">步骤标识 ID</label>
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
      </section>

      <section className="wf-insp-card">
        <div className="wf-insp-card-title">节点模式</div>
        <div className="wf-mode-seg" role="group" aria-label="节点模式">
          {orderedModes.map(([m, label]) => (
            <button
              key={m}
              type="button"
              className={(selectedStep.mode || 'auto') === m ? 'active' : ''}
              onClick={() => changeStepMode(m)}
            >
              {label}
            </button>
          ))}
        </div>
        <p className="wf-mode-hint">
          {selectedStep.mode === 'input'
            ? '停下等你输入文本、附件或快捷选项，提交后继续推进。'
            : selectedStep.mode === 'review'
              ? '由审阅人对照审查重点给出通过或打回，打回会回到指定步骤。'
              : selectedStep.mode === 'collab'
                ? '多个智能体协作讨论后产出结论，再流转到下一步。'
                : '智能体自动执行本步骤，完成后按出口流向推进。'}
        </p>

        {selectedStep.mode === 'input' ? (
          <div className="wf-insp-fields">
            <div className="wb-field">
              <label htmlFor="wf-step-placeholder">输入框提示语</label>
              <input
                id="wf-step-placeholder"
                type="text"
                className="wb-input"
                value={selectedStep.input?.placeholder || ''}
                onChange={(e) =>
                  updateSelectedStep(
                    { input: { ...selectedStep.input, placeholder: e.target.value } },
                    'step-placeholder',
                  )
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
                  updateSelectedStep(
                    { input: { ...selectedStep.input, choices: choices.length > 0 ? choices : undefined } },
                    'step-choices',
                  );
                }}
                placeholder="例如：快速版, 完整版"
              />
            </div>
            <label className="wf-switch-row">
              <span>允许上传图片与文件附件</span>
              <input
                type="checkbox"
                className="wf-switch"
                checked={Boolean(selectedStep.input?.allowAttachments)}
                onChange={(e) =>
                  updateSelectedStep({
                    input: { ...selectedStep.input, allowAttachments: e.target.checked },
                  })
                }
              />
            </label>
            <label className="wf-switch-row">
              <span>提交前必须填写内容或选择选项</span>
              <input
                type="checkbox"
                className="wf-switch"
                checked={Boolean(selectedStep.input?.required)}
                onChange={(e) =>
                  updateSelectedStep({
                    input: { ...selectedStep.input, required: e.target.checked },
                  })
                }
              />
            </label>
          </div>
        ) : (
          <div className="wf-insp-fields">
            {selectedStep.mode !== 'review' && (
              <div className="wf-insp-grid-2">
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
                <div className="wb-field">
                  <label htmlFor="wf-step-perm">默认权限</label>
                  <select
                    id="wf-step-perm"
                    className="wb-select"
                    value={selectedStep.permission || ''}
                    onChange={(e) => updateSelectedStep({ permission: e.target.value || undefined })}
                  >
                    <option value="">跟随工作流</option>
                    {Object.entries(PERMISSION_LABEL).map(([k, label]) => (
                      <option key={k} value={k}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {selectedStep.mode === 'review' ? (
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
            ) : (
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
            )}

            <div className="wb-field">
              <label htmlFor="wf-step-prompt">
                {selectedStep.mode === 'review' ? '审查重点说明（可选）' : '步骤指令（Prompt）'}
              </label>
              <textarea
                id="wf-step-prompt"
                className="wb-textarea"
                style={{ minHeight: 132 }}
                value={selectedStep.prompt || ''}
                onChange={(e) => updateSelectedStep({ prompt: e.target.value }, 'step-prompt')}
                placeholder={
                  selectedStep.mode === 'review'
                    ? '提醒审查人重点检查哪些方面…'
                    : '写明这一步智能体要做什么、输出什么、满足什么标准…'
                }
              />
            </div>
            {selectedStep.modelHint && <p className="wf-mode-hint">模型提示：{selectedStep.modelHint}</p>}
          </div>
        )}
      </section>

      <section className="wf-insp-card">
        <div className="wf-insp-card-head">
          <div className="wf-insp-card-title">出口与流向</div>
          <button type="button" className="wf-link-btn" onClick={addOutcome}>
            ＋ 新增分支
          </button>
        </div>
        <div className="wf-outcomes-editor">
          {(selectedStep.outcomes || []).map((oc, ocIdx) => {
            const isParallel = (oc.to || []).length > 1;
            return (
              <div key={ocIdx} className="wf-outcome-row">
                <div className="wf-outcome-row-top">
                  <input
                    type="text"
                    className="wb-input"
                    aria-label={`分支 ${ocIdx + 1} 名称`}
                    value={oc.name}
                    onChange={(e) => updateOutcome(ocIdx, { name: e.target.value })}
                    placeholder="结果名（如：完成 / 打回）"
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
                    下一步{isParallel ? '（已选多个，将并行执行）' : '（可多选实现并行）'}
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
      </section>
    </div>
  );

  const flowPanel = (
    <div className="wf-insp-content">
      <div className="wf-insp-head">
        <div className="wf-insp-head-title">
          <strong>流程设置</strong>
        </div>
      </div>
      <section className="wf-insp-card">
        <div className="wf-insp-card-title">基本信息</div>
        <div className="wf-insp-fields">
          <div className="wb-field">
            <label htmlFor="wf-edit-desc">简短说明</label>
            <input
              id="wf-edit-desc"
              type="text"
              className="wb-input"
              value={definition?.description || ''}
              disabled={!definition}
              onChange={(e) => applyDefinition((prev) => ({ ...prev, description: e.target.value }), { coalesce: 'desc' })}
              placeholder="一句话说明这条工作流适用什么场景"
            />
          </div>
          <div className="wb-field">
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
      </section>
      <section className="wf-insp-card">
        <div className="wf-insp-card-title">全局护栏</div>
        {definition ? (
          <div className="wf-insp-grid-2">
            <div className="wb-field">
              <label htmlFor="wf-limit-sendback">打回上限</label>
              <input
                id="wf-limit-sendback"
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
            </div>
            <div className="wb-field">
              <label htmlFor="wf-limit-rounds">最大轮次</label>
              <input
                id="wf-limit-rounds"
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
            </div>
            <div className="wb-field">
              <label htmlFor="wf-limit-duration">最长时长（分钟）</label>
              <input
                id="wf-limit-duration"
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
            </div>
            <div className="wb-field">
              <label htmlFor="wf-limit-parallel">最大并行数</label>
              <input
                id="wf-limit-parallel"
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
            </div>
          </div>
        ) : (
          <p className="wf-mode-hint">先修正 YAML 错误，再调整全局护栏。</p>
        )}
      </section>
      <section className="wf-insp-card">
        <div className="wf-insp-card-title">使用提示</div>
        <p className="wf-mode-hint">
          选中画布节点后在「步骤属性」编辑；Delete 删除节点，⌘Z 撤销。底部输入框可用自然语言让 AI 直接改写流程图。
        </p>
      </section>
    </div>
  );

  const yamlEditor = (
    <textarea
      id="wf-edit-yaml"
      className="wb-textarea wf-yaml-editor"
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
  );

  return (
    <div className="wf-studio">
      <header className="wf-studio-head">
        <button type="button" className="wf-studio-back" onClick={onCancel} title="返回工作流库" aria-label="返回工作流库">
          ←
        </button>
        <div className="wf-studio-title">
          <input
            id="wf-edit-name"
            className="wf-studio-name"
            type="text"
            aria-label="工作流名称"
            value={name}
            onChange={(e) => {
              const nextName = e.target.value;
              setName(nextName);
              if (definitionRef.current) {
                applyDefinition((prev) => ({ ...prev, name: nextName }), { coalesce: 'wf-name' });
              } else {
                setDirty(true);
              }
            }}
            placeholder="例如：功能开发与代码审查"
          />
          {headerBadge}
        </div>
        <div className="wf-mode-switch" role="tablist" aria-label="编辑模式">
          {EDITOR_TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={tab === item.id ? 'active' : ''}
              onClick={() => void switchTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <span className="wf-studio-save-state" title={dirty ? '有未保存改动' : '当前定义已保存'}>
          {statusText}
        </span>
      </header>

      {tab === 'canvas' ? (
        <div className="wf-studio-body">
          <div className="wf-studio-main">
            {definition ? (
              <>
                <div className="wf-studio-canvas-wrap">
                  <WorkflowCanvas
                    definition={definition}
                    fill
                    fitMode="comfortable"
                    selectedStepId={selectedStepId}
                    onSelectStep={handleSelectStep}
                    stepInfo={stepInfo}
                    toolbarExtra={canvasToolbar}
                  />
                </div>
                {refineNotice && <div className="wf-ai-notice">{refineNotice}</div>}
                {refineBar}
              </>
            ) : (
              <div className="wf-studio-invalid">
                <div className="wb-empty">YAML 存在语法或结构错误，请切换到「YAML」修正后再使用可视化编排。</div>
                <button type="button" className="wb-btn-accent" onClick={() => void switchTab('yaml')}>
                  去修正 YAML
                </button>
              </div>
            )}
          </div>
          <aside className="wf-inspector wf-studio-inspector">
            <div className="wf-insp-tabs" role="tablist" aria-label="属性面板">
              <button
                type="button"
                role="tab"
                aria-selected={panelTab === 'step'}
                className={panelTab === 'step' ? 'active' : ''}
                onClick={() => setPanelTab('step')}
              >
                步骤属性
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={panelTab === 'flow'}
                className={panelTab === 'flow' ? 'active' : ''}
                onClick={() => setPanelTab('flow')}
              >
                流程设置
              </button>
            </div>
            <div className="wf-insp-scroll">{panelTab === 'step' ? stepPanel : flowPanel}</div>
          </aside>
        </div>
      ) : tab === 'split' ? (
        <div className="wf-studio-body">
          <div className="wf-studio-split">
            <div className="wf-studio-pane">
              <div className="wf-studio-pane-head">
                <span>YAML 源码</span>
                <small>失焦后自动校验并刷新右侧画布</small>
              </div>
              {yamlEditor}
            </div>
            <div className="wf-studio-pane">
              <div className="wf-studio-pane-head">
                <span>实时画布</span>
                <small>{definition ? `${definition.steps.length} 步` : '等待校验'}</small>
              </div>
              <div className="wf-studio-preview">
                {definition ? (
                  <WorkflowCanvas
                    definition={definition}
                    fill
                    selectedStepId={selectedStepId}
                    onSelectStep={(id) => setSelectedStepId(id)}
                    stepInfo={stepInfo}
                  />
                ) : (
                  <div className="wb-empty">修正 YAML 校验错误后会在这里实时渲染步骤流程图。</div>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="wf-studio-body">
          <div className="wf-studio-yaml">
            <div className="wf-studio-pane-head">
              <span>定义（YAML · Format 2）</span>
              <small>失焦自动校验；切回画布前也会校验</small>
            </div>
            {yamlEditor}
          </div>
        </div>
      )}

      <footer className="wf-editor-footer wf-studio-footer">
        <div className="wf-editor-footer-status">
          {validateError && <span className="wf-inline-error">{validateError}</span>}
          {!validateError && error && <span className="wf-inline-error">{error}</span>}
          {!validateError && !error && message && <span className="wf-inline-ok">{message}</span>}
          {!validateError && !error && !message && (
            <span className="wf-studio-footer-hint">
              已选 {selectedStep ? `步骤 ${String(selectedStepIndex + 1).padStart(2, '0')} · ${selectedStep.name || selectedStep.id}` : '无'} · Delete 删除 · ⌘Z 撤销
            </span>
          )}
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
      </footer>
    </div>
  );
}
