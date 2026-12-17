/** 上下文洞察面板使用的汇总统计与文件/命令/工具活动数据类型定义。 */

import type { ContextStep } from '../../types';

/** 会话维度的上下文轮次、token 用量、事件次数与阶段耗时汇总。 */
export interface InsightTotals {
  tasks: number;
  requests: number;
  steps?: number;
  skillLoads?: number;
  modelReplies?: number;
  injections?: number;
  compactions?: number;
  prunes?: number;
  userMessages?: number;
  fileReads?: number;
  fileWrites?: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  peakContextTokens: number;
  latestContextTokens: number;
  contextWindow?: number;
  toolCalls: number;
  failedToolCalls: number;
  commands: number;
  failedCommands: number;
  changedFiles: number;
  requestMs?: number;
  waitMs?: number;
  thinkMs?: number;
  replyMs?: number;
  toolMs?: number;
  otherMs?: number;
}

/** 单类工具在当前会话中的调用次数与失败/耗时统计。 */
export interface InsightTool {
  name: string;
  count: number;
  failed: number;
  durationMs?: number;
}

/** 单个文件在当前会话中的累计改动统计。 */
export interface InsightFile {
  path: string;
  change: string;
  added: number;
  removed: number;
  operations: number;
  lastTaskId?: string;
}

/** 单条本地命令执行的摘要记录。 */
export interface InsightCommand {
  taskId: string;
  command: string;
  program: string;
  exitCode: number;
  durationMs?: number;
  timedOut?: boolean;
  cancelled?: boolean;
}

/** context.insights 接口返回的完整上下文洞察快照。 */
export interface ContextInsightsData {
  chatId: string;
  title: string;
  generatedAt: string;
  steps: ContextStep[];
  totals: InsightTotals;
  tools: InsightTool[];
  files: InsightFile[];
  commands: InsightCommand[];
}
