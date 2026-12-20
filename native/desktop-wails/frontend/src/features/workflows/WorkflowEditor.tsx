/** 工作流编辑器：编辑 YAML、实时校验、预览步骤流程图，并支持保存与批准当前定义。 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { WorkflowRecord } from '../bots/types';
import { approveWorkflow, planWorkflow, updateWorkflow, validateWorkflow } from './api';
import { WorkflowDiagram } from './WorkflowDiagram';
import type { WorkflowDefinition } from './types';

export const SAMPLE_WORKFLOW_YAML = `name: 实现与审查
description: 先实现改动，再由你审查，可打回返工
limits:
  sendBack: 2
  maxRounds: 30
  maxDurationMinutes: 240
  maxParallel: 2
steps:
  - id: implement
    name: 实现改动
    mode: auto
    handIn: note
    prompt: |
      根据任务说明完成实现，改动尽量小而完整。
      完成后说明改了哪些文件、如何验证。
    outcomes:
      - name: 完成
        to: review
  - id: review
    name: 审查确认
    mode: review
    outcomes:
      - name: 通过
        to: end
      - name: 打回
        to: implement
`;

interface Props {
  workflow?: WorkflowRecord | null;
  /** 自动规划生成的未保存草稿：名称与 YAML 预填到编辑器，保存后仍走新建流程。 */
  draft?: { name: string; yaml: string };
  onCreate: (name: string, yaml: string) => Promise<WorkflowRecord>;
  onSaved: (workflow: WorkflowRecord, isNew: boolean) => void;
  onApproved: (workflow: WorkflowRecord) => void;
  onCancel: () => void;
}

export function WorkflowEditor({ workflow, draft, onCreate, onSaved, onApproved, onCancel }: Props) {
  const isNew = !workflow;
  const [name, setName] = useState(workflow?.name || draft?.name || '实现与审查');
  const [yaml, setYaml] = useState(workflow?.yaml || draft?.yaml || SAMPLE_WORKFLOW_YAML);
  const [definition, setDefinition] = useState<WorkflowDefinition | null>(null);
  const [validateError, setValidateError] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState<WorkflowRecord | null>(workflow || null);
  const [refineText, setRefineText] = useState('');
  const [refining, setRefining] = useState(false);
  const [refineNotice, setRefineNotice] = useState('');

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
      return res.definition;
    } catch (err) {
      setDefinition(null);
      setValidateError(err instanceof Error ? err.message : '定义校验失败');
      return null;
    }
  }, []);

  useEffect(() => {
    void validate(yaml);
    // 首次与切换工作流时校验一次；后续由按钮或失焦触发，避免每次输入都请求引擎。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id]);

  const needsApproval = useMemo(() => {
    if (!current) return false;
    return !current.approvedHash || current.approvedHash !== current.hash;
  }, [current]);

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
      await validate(result.yaml);
      setRefineNotice(result.summary || (regenerate ? '已重新规划流程图' : '已按意见微调流程图'));
      if (!regenerate) setRefineText('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '规划失败');
    } finally {
      setRefining(false);
    }
  };

  const handleSave = async () => {
    setMessage('');
    setError('');
    const def = await validate(yaml);
    if (!def) return;
    const finalName = name.trim() || def.name;
    if (!finalName) {
      setError('请填写工作流名称');
      return;
    }
    setBusy(true);
    try {
      let saved: WorkflowRecord;
      if (current) {
        saved = await updateWorkflow(current.id, { name: finalName, yaml });
      } else {
        saved = await onCreate(finalName, yaml);
      }
      setCurrent(saved);
      setMessage('已保存。当前定义尚未批准，批准后才能启动任务。');
      onSaved(saved, isNew);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const handleApprove = async () => {
    if (!current) return;
    setMessage('');
    setError('');
    setBusy(true);
    try {
      const approved = await approveWorkflow(current.id);
      setCurrent(approved);
      setMessage('已批准当前定义，可以启动任务。');
      onApproved(approved);
    } catch (err) {
      setError(err instanceof Error ? err.message : '批准失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="wf-stack">
      <section className="wb-section" style={{ margin: 0 }}>
        <div className="wf-toolbar" style={{ marginBottom: 10 }}>
          <strong style={{ flex: 1 }}>
            {isNew ? (draft ? '确认工作流草稿（保存后进入工作流库）' : '新建工作流') : `编辑工作流 · ${current?.name || ''}`}
          </strong>
          {current && (
            <span className={`wf-badge ${needsApproval ? 'pending' : 'approved'}`}>
              {needsApproval ? '待批准' : '已批准'}
            </span>
          )}
          <button type="button" className="wb-btn-ghost" onClick={onCancel}>
            返回
          </button>
        </div>

        <div className="wb-row-2">
          <div className="wb-field">
            <label htmlFor="wf-edit-name">工作流名称</label>
            <input
              id="wf-edit-name"
              type="text"
              className="wb-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：实现与审查"
            />
          </div>
          <div className="wb-field">
            <label>模板</label>
            <div className="wf-toolbar">
              <button type="button" className="wb-btn-ghost" onClick={() => setYaml(SAMPLE_WORKFLOW_YAML)}>
                实现与审查示例
              </button>
              <button
                type="button"
                className="wb-btn-ghost"
                onClick={() =>
                  setYaml(`name: 单步任务
steps:
  - id: work
    name: 执行
    prompt: 按任务说明完成工作。
    outcomes:
      - name: 完成
        to: end
`)
                }
              >
                单步示例
              </button>
            </div>
          </div>
        </div>

        <div className="wf-refine-bar">
          <input
            type="text"
            className="wb-input"
            aria-label="微调流程图"
            value={refineText}
            onChange={(e) => setRefineText(e.target.value)}
            placeholder="继续让 AI 微调流程图（如：在第 2 步前加人工确认、把测试拆成并行）…"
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
            {refining ? '规划中…' : '微调'}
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
        {refineNotice && <div className="wf-note">{refineNotice}</div>}

        <div className="wf-layout" style={{ marginTop: 10 }}>
          <div className="wf-stack">
            <div className="wb-field">
              <label htmlFor="wf-edit-yaml">定义（YAML）</label>
              <textarea
                id="wf-edit-yaml"
                className="wb-textarea"
                style={{ minHeight: 280, fontFamily: 'var(--mono, ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace)' }}
                value={yaml}
                onChange={(e) => {
                  setYaml(e.target.value);
                  setValidateError('');
                  setMessage('');
                }}
                onBlur={() => void validate(yaml)}
                spellCheck={false}
              />
            </div>
            <div className="wf-toolbar">
              <button type="button" className="wb-btn-ghost" onClick={() => void validate(yaml)}>
                校验定义
              </button>
              <button type="button" className="wb-btn-ink" disabled={busy} onClick={() => void handleSave()}>
                {busy ? '处理中…' : current ? '保存修改' : '保存到工作流库'}
              </button>
              {current && needsApproval && (
                <button type="button" className="wb-btn-accent" disabled={busy} onClick={() => void handleApprove()}>
                  批准当前定义
                </button>
              )}
            </div>
            {validateError && <div className="wb-error">{validateError}</div>}
            {error && <div className="wb-error">{error}</div>}
            {message && <div className="wf-note">{message}</div>}
          </div>

          <aside className="wf-inspector">
            {definition ? (
              <section className="wb-section" style={{ margin: 0 }}>
                <div className="wb-section-head">
                  <h2 className="wb-section-title">步骤预览</h2>
                  <span className="wb-section-sub">{definition.steps.length} 步</span>
                </div>
                <WorkflowDiagram definition={definition} />
                <p className="wb-footnote" style={{ marginTop: 8 }}>
                  打回上限 {definition.limits.sendBack} 次 · 最多 {definition.limits.maxRounds} 轮 · 最长{' '}
                  {definition.limits.maxDurationMinutes} 分钟 · 并行 {definition.limits.maxParallel}
                </p>
              </section>
            ) : (
              <div className="wb-empty">修正 YAML 校验错误后会在这里显示步骤流程图。</div>
            )}
          </aside>
        </div>
      </section>
    </div>
  );
}
