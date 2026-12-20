/** 工作流步骤流程图（画布）：把任务状态映射到画布节点，点击节点查看对应轮次。 */

import { useMemo } from 'react';
import { WorkflowCanvas, type WorkflowCanvasStepInfo } from './WorkflowCanvas';
import type { WorkflowDefinition, WorkflowRound, WorkflowTaskState } from './types';
import { ROUND_STATUS_LABEL } from './types';

interface Props {
  definition: WorkflowDefinition;
  state?: WorkflowTaskState;
  selectedRoundId?: string;
  onSelectRound?: (round: WorkflowRound | null) => void;
  onSelectStep?: (stepId: string) => void;
}

/** 找出某步骤当前进行中的轮次（执行中或等待处理）。 */
function activeRoundFor(state: WorkflowTaskState | undefined, stepId: string): WorkflowRound | null {
  if (!state) return null;
  for (let i = state.rounds.length - 1; i >= 0; i--) {
    const round = state.rounds[i];
    if (round.stepId === stepId && (round.status === 'running' || round.status === 'needs_you')) return round;
  }
  return null;
}

export function WorkflowDiagram({ definition, state, selectedRoundId, onSelectRound, onSelectStep }: Props) {
  const selectedStepId = useMemo(() => {
    if (!state || !selectedRoundId) return null;
    return state.rounds.find((round) => round.id === selectedRoundId)?.stepId || null;
  }, [state, selectedRoundId]);

  const stepInfo = (step: { id: string }): WorkflowCanvasStepInfo => {
    if (!state) return {};
    const rounds = state.rounds.filter((round) => round.stepId === step.id);
    const active = activeRoundFor(state, step.id);
    const latest = active || (rounds.length > 0 ? rounds[rounds.length - 1] : null);
    const waiting = (state.waiting || []).some((item) => item.stepId === step.id);
    const status = latest?.status || (waiting ? 'waiting' : 'pending');
    const statusLabel = latest
      ? ROUND_STATUS_LABEL[latest.status] || latest.status
      : waiting
        ? '等待启动'
        : '待执行';
    return {
      status,
      statusLabel,
      badge: rounds.length > 0 ? `${rounds.length} 次` : undefined,
    };
  };

  const handleSelect = (stepId: string) => {
    if (state && onSelectRound) {
      const rounds = state.rounds.filter((round) => round.stepId === stepId);
      if (rounds.length > 0) {
        const active = activeRoundFor(state, stepId);
        onSelectRound(active || rounds[rounds.length - 1]);
        return;
      }
    }
    onSelectStep?.(stepId);
  };

  return (
    <WorkflowCanvas
      definition={definition}
      selectedStepId={selectedStepId}
      onSelectStep={handleSelect}
      stepInfo={stepInfo}
      height={state ? 480 : 360}
    />
  );
}
