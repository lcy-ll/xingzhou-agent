/** 工作流前端类型：与引擎 internal/workflows 的定义、任务状态快照字段一一对应。 */

import type { WorkflowRecord, WorkflowTaskRecord } from '../bots/types';

export type WorkflowStepMode = 'auto' | 'input' | 'collab' | 'review';
export type WorkflowHandIn = 'note' | 'outcome' | 'document';

export interface WorkflowOutcome {
  name: string;
  to: string[];
  limit?: number;
}

export interface WorkflowStep {
  id: string;
  name?: string;
  mode?: WorkflowStepMode;
  handIn?: WorkflowHandIn;
  prompt?: string;
  role?: string;
  hint?: string;
  reviewOf?: string;
  outcomes: WorkflowOutcome[];
}

export interface WorkflowLimits {
  sendBack: number;
  maxRounds: number;
  maxDurationMinutes: number;
  maxParallel: number;
}

export interface WorkflowDefinition {
  name: string;
  description?: string;
  limits: WorkflowLimits;
  steps: WorkflowStep[];
}

export interface WorkflowRound {
  id: string;
  stepId: string;
  attempt: number;
  status: 'running' | 'needs_you' | 'done' | 'error' | 'cancelled' | string;
  sessionId?: string;
  outcome?: string;
  note?: string;
  documentRef?: string;
  deliverables?: string[];
  comment?: string;
  error?: string;
  startedAt: string;
  endedAt?: string;
}

export interface WorkflowWaitingStep {
  stepId: string;
  fromRoundId: string;
  fromStep: string;
  outcome: string;
  reason?: string;
  arrivedAt: string;
}

export interface WorkflowTaskNote {
  at: string;
  roundId?: string;
  stepId?: string;
  text: string;
}

export interface WorkflowTaskState {
  status: string;
  rounds: WorkflowRound[];
  waiting: WorkflowWaitingStep[];
  arrows: Record<string, number>;
  notes: WorkflowTaskNote[];
  totalRounds: number;
  pauseReason?: string;
  startedAt: string;
  endedAt?: string;
}

export interface WorkflowTaskDetail {
  task: WorkflowTaskRecord;
  definition: WorkflowDefinition;
  state: WorkflowTaskState;
}

export interface WorkflowValidateResult {
  valid: boolean;
  definition: WorkflowDefinition;
}

/** 工作流自动规划输入：描述目标与约束，可选是否允许并行、是否追加自动审查。 */
export interface WorkflowPlanInput {
  description: string;
  modelId?: string;
  allowParallel?: boolean;
  autoReview?: boolean;
}

/** 工作流自动规划结果：YAML 已通过静态校验，可直接交给编辑器确认保存。 */
export interface WorkflowPlanResult {
  name: string;
  yaml: string;
  definition: WorkflowDefinition;
}

export interface StartTaskInput {
  workflowId: string;
  projectPath: string;
  title: string;
  text: string;
}

export interface RespondTaskInput {
  taskId: string;
  roundId: string;
  outcome: string;
  note?: string;
  comment?: string;
}

export type { WorkflowRecord, WorkflowTaskRecord };

/** 任务状态到中文标签与样式类名后缀的映射。 */
export const TASK_STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  needs_you: '等待你处理',
  paused: '已暂停',
  done: '已完成',
  failed: '执行失败',
  cancelled: '已取消',
  pending: '待启动',
};

export const ROUND_STATUS_LABEL: Record<string, string> = {
  running: '执行中',
  needs_you: '等待处理',
  done: '已完成',
  error: '失败',
  cancelled: '已取消',
};

export const STEP_MODE_LABEL: Record<string, string> = {
  auto: '自动执行',
  input: '人工输入',
  collab: '人机协作',
  review: '人工审查',
};

export const HAND_IN_LABEL: Record<string, string> = {
  note: '说明',
  outcome: '结论',
  document: '文档',
};
