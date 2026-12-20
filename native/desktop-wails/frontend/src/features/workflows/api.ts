/** 工作流 IPC 调用封装：校验、批准、启动任务、读取详情、人工处理与取消。 */

import { engineCall } from '../../bridge';
import type { SessionDetail } from '../bots/types';
import type {
  RespondTaskInput,
  StartTaskInput,
  WorkflowPlanInput,
  WorkflowPlanResult,
  WorkflowRecord,
  WorkflowTaskDetail,
  WorkflowTaskRecord,
  WorkflowValidateResult,
} from './types';

export function validateWorkflow(yaml: string): Promise<WorkflowValidateResult> {
  return engineCall<WorkflowValidateResult>('workflows.validate', { yaml });
}

/** 让模型根据自然语言描述生成工作流 YAML，返回已校验的定义供编辑器确认。 */
export function planWorkflow(input: WorkflowPlanInput): Promise<WorkflowPlanResult> {
  return engineCall<WorkflowPlanResult>('workflows.plan', { ...input });
}

/** 启动工作流任务，支持传入蓝图节点配置与执行设置。 */
export function startWorkflowTaskWithConfig(
  input: StartTaskInput & {
    pinsJson?: string;
    permissionJson?: string;
    worktreeJson?: string;
    maxRounds?: number;
    maxDurationMinutes?: number;
  },
): Promise<WorkflowTaskRecord> {
  return engineCall<WorkflowTaskRecord>('workflows.tasks.start', { ...input });
}

export function approveWorkflow(id: string): Promise<WorkflowRecord> {
  return engineCall<WorkflowRecord>('workflows.approve', { id });
}

export function updateWorkflow(
  id: string,
  patch: { name?: string; yaml?: string; enabled?: boolean },
): Promise<WorkflowRecord> {
  const params: Record<string, unknown> = { id };
  if (patch.name !== undefined) params.name = patch.name;
  if (patch.yaml !== undefined) params.yaml = patch.yaml;
  if (patch.enabled !== undefined) params.enabled = patch.enabled;
  return engineCall<WorkflowRecord>('workflows.update', params);
}

export function startWorkflowTask(input: StartTaskInput): Promise<WorkflowTaskRecord> {
  return engineCall<WorkflowTaskRecord>('workflows.tasks.start', { ...input });
}

export function getWorkflowTask(id: string): Promise<WorkflowTaskDetail> {
  return engineCall<WorkflowTaskDetail>('workflows.tasks.get', { id });
}

export function respondWorkflowTask(input: RespondTaskInput): Promise<WorkflowTaskRecord> {
  return engineCall<WorkflowTaskRecord>('workflows.tasks.respond', { ...input });
}

export function reportWorkflowStep(params: {
  taskId: string;
  roundId: string;
  outcome: string;
  note?: string;
  documentRef?: string;
  deliverables?: string[];
}): Promise<WorkflowTaskRecord> {
  return engineCall<WorkflowTaskRecord>('workflows.tasks.report', { ...params });
}

export function resumeWorkflowTask(
  taskId: string,
  extendRounds = 20,
  extendMinutes = 60,
): Promise<WorkflowTaskRecord> {
  return engineCall<WorkflowTaskRecord>('workflows.tasks.resume', { taskId, extendRounds, extendMinutes });
}

export function cancelWorkflowTask(taskId: string): Promise<WorkflowTaskRecord> {
  return engineCall<WorkflowTaskRecord>('workflows.tasks.cancel', { taskId });
}

export function getSessionThread(sessionId: string): Promise<SessionDetail> {
  return engineCall<SessionDetail>('sessions.get', { id: sessionId });
}
