import type { ContextStep } from '../../types';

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

export interface InsightTool {
  name: string;
  count: number;
  failed: number;
  durationMs?: number;
}

export interface InsightFile {
  path: string;
  change: string;
  added: number;
  removed: number;
  operations: number;
  lastTaskId?: string;
}

export interface InsightCommand {
  taskId: string;
  command: string;
  program: string;
  exitCode: number;
  durationMs?: number;
  timedOut?: boolean;
  cancelled?: boolean;
}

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
