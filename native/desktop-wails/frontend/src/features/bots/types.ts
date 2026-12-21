/** 第一阶段最终版前端领域类型定义：Bot、BotChat、BotWork、BotMemory、项目元数据、工作流、例行与 SSH 服务器。 */

import type { ModelInfo } from '../../types';

export interface AgentCapabilities {
  persistent: boolean;
  resume: boolean;
  planOnly: boolean;
  approvals: boolean;
  images: boolean;
  toolEvents: boolean;
  usage: boolean;
  steering: boolean;
}

export interface AgentDescriptor {
  id: string;
  kind: string;
  name: string;
  available: boolean;
  models: ModelInfo[];
  capabilities: AgentCapabilities;
}

export type LocalGrantLevel = 'read' | 'write' | 'commands' | 'full';
/** 对话权限：在授权级别之外增加 ask —— 每次写文件/执行命令前都先人工审批。 */
export type BotChatLevel = LocalGrantLevel | 'ask' | 'workspace';

/**
 * Bot 对话权限在界面中只暴露三档：引擎里 write / commands / full 对对话权限没有行为差异
 * （实际操作范围由 Bot 的授权条目决定），真实行为只有只读、逐次审批、按授权自动批准三种。
 */
export type BotChatMode = 'read' | 'workspace' | 'commands' | 'full';

export interface BotChatModeOption {
  id: BotChatMode;
  label: string;
  hint: string;
}

export const BOT_CHAT_MODES: BotChatModeOption[] = [
  { id: 'read', label: '只读', hint: '只读查看与分析，不修改文件也不执行命令' },
  { id: 'workspace', label: '工作区访问', hint: '可读写授权目录里的文件，执行命令与越权操作需你确认' },
  { id: 'commands', label: '自动审查', hint: '安全操作自动放行，危险命令、敏感读取等风险操作升级审批' },
  { id: 'full', label: '完全访问', hint: '授权范围内所有操作直接执行，不再逐项弹出审批' },
];

/** 兼容旧数据：write / ask 归为工作区访问，commands 归为自动审查，full 保留为完全访问。 */
export function normalizeBotChatMode(level?: string | null): BotChatMode {
  const v = String(level || '').trim().toLowerCase();
  if (v === 'read') return 'read';
  if (v === 'workspace' || v === 'write' || v === 'ask') return 'workspace';
  if (v === 'full') return 'full';
  if (v === 'commands') return 'commands';
  return 'read';
}

export function botChatModeOption(level?: string | null): BotChatModeOption {
  const id = normalizeBotChatMode(level);
  return BOT_CHAT_MODES.find((m) => m.id === id) || BOT_CHAT_MODES[0];
}

export function botChatModeLabel(level?: string | null): string {
  return botChatModeOption(level).label;
}
export type SSHGrantLevel = 'read' | 'exec';

export type GrantKind = 'project' | 'folder' | 'computer' | 'ssh' | 'mcp_tool';

export interface BotGrant {
  kind: GrantKind;
  target: string;
  label?: string;
  level: LocalGrantLevel | SSHGrantLevel;
  production?: boolean;
}

export interface BotLimits {
  maxConcurrent: number | null;
  maxDaily: number | null;
  timeLimitMinutes: number | null;
  maxUnattendedRounds: number | null;
}

export interface BotCollab {
  acceptHandoffs: boolean;
  private: boolean;
  exceptions: string[];
}

export interface BotAvatar {
  kind: 'preset' | 'monogram' | 'upload';
  presetId?: string;
  color?: string;
  text?: string;
  dataUrl?: string;
}

export type BotStatus = 'needs_you' | 'running' | 'paused' | 'idle';

export interface BotRecord {
  id: string;
  handle: string;
  name: string;
  description: string;
  avatar: BotAvatar;
  agentId: string;
  model: string;
  effort: string;
  roleMd: string;
  grants: BotGrant[];
  limits: BotLimits;
  chatLevel: BotChatLevel;
  collab: BotCollab;
  paused: boolean;
  mainSessionId: string;
  defaultChatId: string;
  showWorkInProjects: boolean;
  createdAt: string;
  updatedAt: string;
  /** 前端展示态（运行时可由会话状态推导）。 */
  runtimeStatus?: BotStatus;
}

export interface BotChatRecord {
  id: string;
  botId: string;
  kind: 'main' | 'user' | 'channel';
  sessionId: string;
  title: string;
  archived: boolean;
  level: BotChatLevel;
  /** 单个对话单独指定的模型；为空表示跟随 Bot 默认模型。 */
  model?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BotWorkRecord {
  id: string;
  botId: string;
  chatId: string;
  title: string;
  prompt: string;
  projectPath?: string;
  sessionId: string;
  visibility: 'project' | 'private';
  level: LocalGrantLevel;
  worktree: boolean;
  status: string;
  parentWorkId?: string;
  summary: string;
  createdAt: string;
  updatedAt: string;
}

export interface BotMemoryRecord {
  id: string;
  botId: string;
  scope: 'global' | 'project';
  projectPath?: string;
  kind: 'preference' | 'correction' | 'fact';
  text: string;
  source: string;
  createdAt: string;
}

export interface BotCreateInput {
  handle: string;
  name: string;
  avatar: BotAvatar;
  agentId: string;
  model: string;
  effort: string;
  roleMd: string;
  grants: BotGrant[];
  chatLevel: BotChatLevel;
  showWorkInProjects?: boolean;
}

export interface BotUpdateInput {
  id: string;
  handle?: string;
  name?: string;
  description?: string;
  avatar?: BotAvatar;
  agentId?: string;
  model?: string;
  effort?: string;
  roleMd?: string;
  grants?: BotGrant[];
  limits?: BotLimits;
  chatLevel?: BotChatLevel;
  collab?: BotCollab;
  paused?: boolean;
  showWorkInProjects?: boolean;
}

export interface ProjectScript {
  id: string;
  name: string;
  command: string;
}

export interface ProjectMeta {
  path: string;
  name: string;
  icon: { kind?: string; value?: string; color?: string };
  folders: string[];
  groupId: string;
  pinnedAt?: string | null;
  archivedAt?: string | null;
  scripts: ProjectScript[];
  worktreeDefault: boolean;
  sessionSort: 'updated_desc' | 'created_desc' | 'title_asc';
  settings: {
    modelOverride?: string;
    mcpNote?: string;
  };
}

export interface WorkflowRecord {
  id: string;
  name: string;
  yaml: string;
  hash: string;
  approvedHash: string;
  enabled: boolean;
  source: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowTaskRecord {
  id: string;
  workflowId: string;
  workflowHash: string;
  projectPath?: string;
  title: string;
  text: string;
  status: string;
  workflowSnapshotJson?: string;
  stateJson?: string;
  pinsJson?: string;
  permissionJson?: string;
  worktreeJson?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RoutineRunRecord {
  id: string;
  trigger: 'schedule' | 'manual' | string;
  status: 'triggered' | 'failed' | string;
  startedAt: string;
  endedAt?: string;
  summary?: string;
  error?: string;
}

export interface RoutineRecord {
  id: string;
  name: string;
  schedule: string;
  target: {
    kind?: string;
    id?: string;
    botId?: string;
    projectPath?: string;
    projectNone?: boolean;
    agentId?: string;
    modelId?: string;
    effort?: string;
    permission?: 'read' | 'workspace' | 'commands' | string;
    network?: boolean;
    unattendedBrowser?: boolean;
    extraReadDirs?: string[];
    sessionMode?: string;
    allowSubSessions?: boolean;
    timeLimitMinutes?: number;
    keepRuns?: number;
    lastTriggeredAt?: string;
    lastStatus?: string;
    lastError?: string;
    runs?: RoutineRunRecord[];
  };
  prompt: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Bot 私有工作区内的文件或子目录条目（由 bots.files.list 返回）。 */
export interface BotFileEntry {
  name: string;
  kind: 'file' | 'directory' | string;
}

/** Bot 对话用户消息附带的图片元数据（图片正文按需通过 bot.chat.image 读取）。 */
export interface BotChatImageMeta {
  id: string;
  mediaType: string;
  sizeBytes: number;
}

export interface ThreadEntry {
  sessionId: string;
  seq: number;
  kind: 'user' | 'assistant' | 'tool' | 'work_result' | 'system' | string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface SessionRecord {
  id: string;
  kind: string;
  origin: string;
  projectPath?: string;
  agentId: string;
  model: string;
  effort: string;
  mode: string;
  title: string;
  status: string;
  botId?: string;
  botChatId?: string;
  botName?: string;
  botAvatar?: BotAvatar;
  workId?: string;
  workStatus?: string;
  workSummary?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionDetail {
  session: SessionRecord;
  entries: ThreadEntry[];
  work?: BotWorkRecord;
}

export interface ChatHistoryResult {
  botId: string;
  chatId: string;
  sessionId: string;
  running: boolean;
  entries: ThreadEntry[];
}

export interface ChatSendResult {
  botId: string;
  chatId: string;
  sessionId: string;
  userEntry: ThreadEntry;
  status: string;
}

export interface ChatCancelResult {
  botId: string;
  chatId: string;
  cancelled: boolean;
}

export interface BotStreamEvent {
  type: string;
  data?: Record<string, unknown>;
}

export interface SSHServerRecord {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  production: boolean;
  credentialId: string;
  notes: string;
  createdAt: string;
  updatedAt: string;
}

/** 顶层主视图切换类型。 */
export type ActiveView =
  | { kind: 'chat' }
  | { kind: 'group' }
  | { kind: 'overview' }
  | { kind: 'workflows' }
  | { kind: 'routines' }
  | { kind: 'new_bot' }
  | { kind: 'edit_bot'; botId: string }
  | { kind: 'bot'; botId: string; tab?: BotRightTab; chatId?: string }
  | { kind: 'project'; projectId: string; tab?: 'sessions' | 'tasks' };

export type BotRightTab = 'work' | 'memory' | 'files' | 'routines' | 'channels' | 'settings';

export const BOT_HANDLE_REGEX = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const MAX_BOT_NAME_LEN = 60;
export const MAX_ROLE_MD_LEN = 20000;

export const GRANT_LEVEL_LABELS: Record<LocalGrantLevel | SSHGrantLevel | BotChatLevel, string> = {
  read: '只读',
  write: '读写文件',
  commands: '读写 + 命令',
  workspace: '工作区访问',
  full: '完全访问',
  exec: '可执行',
  ask: '逐次审批',
};
