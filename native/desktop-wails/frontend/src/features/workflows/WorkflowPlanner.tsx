/** 工作流自动规划卡片：用自然语言描述目标与约束，生成经过校验的流程图草稿供用户确认。 */

import { useEffect, useState } from 'react';
import { engineCall } from '../../bridge';
import type { ModelInfo } from '../../types';
import { planWorkflow } from './api';
import type { WorkflowPlanResult } from './types';

interface Props {
  onGenerated: (result: WorkflowPlanResult) => void;
  initialDescription?: string;
  compact?: boolean;
  defaultModelId?: string | null;
}

export function WorkflowPlanner({ onGenerated, initialDescription = '', compact = false, defaultModelId }: Props) {
  const [description, setDescription] = useState(initialDescription);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelId, setModelId] = useState(defaultModelId || '');
  const [allowParallel, setAllowParallel] = useState(false);
  const [humanDecision, setHumanDecision] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setDescription(initialDescription);
  }, [initialDescription]);

  // 规划只走行舟内置模型循环，过滤掉本地 CLI 与 Gemini.app 子模型。
  useEffect(() => {
    let alive = true;
    void engineCall<ModelInfo[]>('model.list')
      .then((list) => {
        if (!alive || !Array.isArray(list)) return;
        const native = list.filter((m) => !m.cliEngineId && !m.geminiDock);
        setModels(native);
        setModelId((cur) => {
          if (cur && native.some((m) => m.id === cur)) return cur;
          if (defaultModelId && native.some((m) => m.id === defaultModelId)) return defaultModelId;
          return native[0]?.id || '';
        });
      })
      .catch(() => {
        if (alive) setModels([]);
      });
    return () => {
      alive = false;
    };
  }, [defaultModelId]);

  const handleGenerate = async () => {
    const text = description.trim();
    if (!text) {
      setError('请先描述你想要的工作流目标或步骤');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await planWorkflow({
        description: text,
        modelId: modelId || undefined,
        allowParallel,
        humanDecision,
      });
      onGenerated(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成流程图失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={`wb-section wf-planner ${compact ? 'compact' : ''}`}>
      <div className="wf-planner-head">
        <div className="wf-planner-title">
          <h2 className="wb-section-title">原地规划你的工作流</h2>
          <span className="wb-section-sub">优先匹配已有工作流；没有匹配模板时再由 AI 画出流程图</span>
        </div>
        <div className="wf-planner-chips">
          <button
            type="button"
            className={`wf-opt-chip ${allowParallel ? 'active' : ''}`}
            aria-pressed={allowParallel}
            onClick={() => setAllowParallel((v) => !v)}
            title="允许把步骤拆成并行分支（maxParallel 可大于 1）"
          >
            允许并行
          </button>
          <button
            type="button"
            className={`wf-opt-chip ${humanDecision ? 'active' : ''}`}
            aria-pressed={humanDecision}
            onClick={() => setHumanDecision((v) => !v)}
            title="关键方案处插入由你拍板的人工确认节点，不通过可打回"
          >
            关键方案由你拍板
          </button>
        </div>
      </div>
      <textarea
        className="wb-textarea wf-planner-input"
        rows={compact ? 2 : 3}
        value={description}
        onChange={(e) => {
          setDescription(e.target.value);
          if (error) setError('');
        }}
        placeholder="描述你想要的流程步骤（如：先收集需求输入、再协作设计、前后端并行开发、最后人工审阅）…"
      />
      <div className="wf-planner-foot">
        <div className="wf-planner-model">
          <select
            className="wb-select"
            aria-label="规划模型"
            value={modelId}
            onChange={(e) => setModelId(e.target.value)}
            disabled={models.length === 0}
          >
            {models.length === 0 ? (
              <option value="">暂无可用内置模型（请先在设置中配置提供商）</option>
            ) : (
              models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name || m.id}
                </option>
              ))
            )}
          </select>
        </div>
        <button
          type="button"
          className="wb-btn-accent"
          disabled={busy || !description.trim() || models.length === 0}
          onClick={() => void handleGenerate()}
        >
          {busy ? '正在生成…' : '生成流程图'}
        </button>
      </div>
      {error && (
        <div className="wb-error" role="alert">
          {error}
        </div>
      )}
    </section>
  );
}
