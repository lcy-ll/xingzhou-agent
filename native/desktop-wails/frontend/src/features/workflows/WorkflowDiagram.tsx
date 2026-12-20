/** 工作流步骤流程图：按定义列出步骤卡片与 outcome 去向，可按任务状态显示每步当前状态。 */

import type { WorkflowDefinition, WorkflowRound, WorkflowTaskState } from './types';
import { ROUND_STATUS_LABEL, STEP_MODE_LABEL, HAND_IN_LABEL } from './types';

interface Props {
  definition: WorkflowDefinition;
  state?: WorkflowTaskState;
  selectedRoundId?: string;
  onSelectRound?: (round: WorkflowRound | null) => void;
  onSelectStep?: (stepId: string) => void;
}

function statusChipClass(status: string): string {
  switch (status) {
    case 'done':
      return 'wf-chip done';
    case 'running':
      return 'wf-chip running';
    case 'needs_you':
      return 'wf-chip needs';
    case 'error':
      return 'wf-chip error';
    case 'cancelled':
      return 'wf-chip';
    default:
      return 'wf-chip';
  }
}

function latestRoundFor(state: WorkflowTaskState | undefined, stepId: string): WorkflowRound | null {
  if (!state) return null;
  for (let i = state.rounds.length - 1; i >= 0; i--) {
    if (state.rounds[i].stepId === stepId) return state.rounds[i];
  }
  return null;
}

function activeRoundFor(state: WorkflowTaskState | undefined, stepId: string): WorkflowRound | null {
  if (!state) return null;
  for (let i = state.rounds.length - 1; i >= 0; i--) {
    const r = state.rounds[i];
    if (r.stepId === stepId && (r.status === 'running' || r.status === 'needs_you')) return r;
  }
  return null;
}

export function WorkflowDiagram({ definition, state, selectedRoundId, onSelectRound, onSelectStep }: Props) {
  const stepIndex = new Map(definition.steps.map((s, i) => [s.id, i]));

  return (
    <div className="wf-steps">
      {definition.steps.map((step, index) => {
        const active = activeRoundFor(state, step.id);
        const latest = active || latestRoundFor(state, step.id);
        const isWaiting = (state?.waiting || []).some((w) => w.stepId === step.id);
        const rounds = state ? state.rounds.filter((r) => r.stepId === step.id) : [];
        const selected = !!selectedRoundId && rounds.some((r) => r.id === selectedRoundId);
        const clickable = !!state && rounds.length > 0 && !!onSelectRound;
        const clickTarget = active || latest;
        return (
          <div
            key={step.id}
            className={`wf-step${selected ? ' selected' : ''}${clickable ? ' clickable' : ''}`}
            onClick={clickable ? () => onSelectRound?.(clickTarget) : onSelectStep ? () => onSelectStep(step.id) : undefined}
            role={clickable ? 'button' : undefined}
            tabIndex={clickable ? 0 : undefined}
            onKeyDown={clickable ? (e) => { if (e.key === 'Enter' || e.key === ' ') onSelectRound?.(clickTarget); } : undefined}
          >
            <div className="wf-step-head">
              <span className="wf-step-index">{index + 1}</span>
              <span className="wf-step-name">
                {step.name || step.id} <span className="wf-step-id">· {step.id}</span>
              </span>
              <span className="wf-chip">{STEP_MODE_LABEL[step.mode || 'auto'] || step.mode}</span>
              {step.handIn && step.handIn !== 'note' && (
                <span className="wf-chip">{HAND_IN_LABEL[step.handIn] || step.handIn}</span>
              )}
              {latest && state && (
                <span className={statusChipClass(latest.status)}>
                  {ROUND_STATUS_LABEL[latest.status] || latest.status}
                </span>
              )}
              {!latest && isWaiting && <span className="wf-chip">等待启动</span>}
              {!latest && !isWaiting && state && <span className="wf-chip">待执行</span>}
              {rounds.length > 0 && <span className="wf-badge">{rounds.length} 次</span>}
            </div>
            {step.reviewOf && (
              <div className="wf-outcome" style={{ marginTop: 6 }}>
                <span className="wf-arrow">审查对象</span>
                <span className="wf-outcome-name">{step.reviewOf}</span>
              </div>
            )}
            <div className="wf-outcomes">
              {(step.outcomes || []).map((oc) => (
                <div key={oc.name} className="wf-outcome">
                  <span className="wf-outcome-name">{oc.name}</span>
                  {oc.to.map((to) => {
                    const toIdx = to === 'end' ? Number.POSITIVE_INFINITY : (stepIndex.get(to) ?? -1);
                    const isBack = to !== 'end' && toIdx <= index;
                    const key = `${step.id}|${oc.name}|${to}`;
                    const used = state?.arrows?.[key] || 0;
                    const targetStep = to === 'end' ? null : definition.steps.find((s) => s.id === to);
                    return (
                      <span key={to} className="wf-outcome">
                        <span className="wf-arrow">→</span>
                        {to === 'end' ? '结束' : `${targetStep?.name || to}（${to}）`}
                        {isBack && (
                          <span className="wf-badge pending">
                            打回 {used}/{oc.limit ?? definition.limits.sendBack}
                          </span>
                        )}
                      </span>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
