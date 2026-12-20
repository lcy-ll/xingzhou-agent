/** 工作流前端类型：与引擎 internal/workflows 的定义、任务状态快照字段一一对应。 */

import type { WorkflowRecord, WorkflowTaskRecord } from '../bots/types';

export type WorkflowStepMode = 'auto' | 'input' | 'collab' | 'review';
export type WorkflowHandIn = 'note' | 'outcome' | 'document';

export interface WorkflowOutcome {
  name: string;
  to: string[];
  limit?: number;
}

export interface WorkflowStepInput {
  placeholder?: string;
  allowAttachments?: boolean;
  required?: boolean;
  choices?: string[];
}

export interface WorkflowStepOptions {
  reviewOf?: string;
  tools?: string[];
  host?: string;
  project?: string;
  role?: string;
  modelHint?: string;
  permission?: string;
  agent?: string;
  model?: string;
  effort?: string;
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
  input?: WorkflowStepInput;
  output?: string;
  next?: string[];
  branches?: { label: string; to?: string; end?: string; limit?: number }[];
  options?: WorkflowStepOptions;
  tools?: string[];
  modelHint?: string;
  host?: string;
  project?: string;
  permission?: string;
  agent?: string;
  model?: string;
  effort?: string;
}

export interface WorkflowLimits {
  sendBack: number;
  maxRounds: number;
  maxDurationMinutes: number;
  maxParallel: number;
}

export interface WorkflowDefinition {
  format?: number;
  name: string;
  shortName?: string;
  description?: string;
  when?: string;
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
  humanDecision?: boolean;
  baseYaml?: string;
  refineInstruction?: string;
}

/** 工作流自动规划结果：可能匹配已有工作流（reuse），或返回已校验的新定义供确认保存。 */
export interface WorkflowPlanResult {
  name: string;
  shortName?: string;
  summary?: string;
  decision?: string;
  matchedWorkflowId?: string;
  yaml: string;
  definition: WorkflowDefinition;
}

/** 蓝图节点单独指定配置（与后端 pins_json 字段一致）。 */
export interface WorkflowStepPin {
  agentId?: string;
  modelId?: string;
  effort?: string;
  permission?: string;
}

/** 工作流任务执行设置（写入 permissionJson 与 pinsJson）。 */
export interface WorkflowLaunchConfig {
  mode: string;
  auto: boolean;
  sessionModel?: string;
  maxRounds?: number;
  maxDurationMinutes?: number;
  pins: Record<string, WorkflowStepPin>;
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

export const KETTU_MODE_LABEL: Record<string, string> = {
  auto: '自动',
  input: '输入',
  collab: '协作',
  review: '审阅',
};

export const PERMISSION_LABEL: Record<string, string> = {
  '': '跟随工作流',
  read: '只读',
  workspace: '工作区访问',
  auto_review: '自动审查',
  full: '完全访问',
};

export const PERMISSION_HINT: Record<string, string> = {
  read: '只读分析，不修改文件也不执行命令',
  workspace: '允许读写项目内文件，命令与项目外操作需人工确认',
  auto_review: '安全操作自动放行，风险操作再升级人工确认',
  full: '不弹审批，所有操作直接执行',
};

export const HAND_IN_LABEL: Record<string, string> = {
  note: '说明',
  outcome: '结论',
  document: '文档',
};
