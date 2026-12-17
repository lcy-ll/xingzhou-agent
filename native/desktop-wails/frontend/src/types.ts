/** 行舟本机协议 v1 数据类型定义（与 native/contracts/README.md 对齐）。 */

export interface EngineCapabilities {
  projects: boolean;
  chats: boolean;
  taskEvents: boolean;
  chatSend: boolean;
  images: boolean;
  modelSettings: boolean;
  search: boolean;
  fileResults: boolean;
  undo: boolean;
  persistence: boolean;
  realExecution: boolean;
  providerSettings: boolean;
  tokenUsage: boolean;
  commandExecution: boolean;
  fileEditor?: boolean;
  contextInsights?: boolean;
  projectBots?: boolean;
}

export interface EngineLimits {
  maxFrameBytes: number;
  maxImagesPerMessage: number;
  maxImageBytes: number;
  maxTextBytes: number;
  maxPageSize: number;
}

export interface HelloResult {
  protocolVersion: number;
  engineVersion: string;
  mode: 'core' | 'mock' | string;
  capabilities: EngineCapabilities;
  limits: EngineLimits;
}

export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  directoryKey?: string;
}

export interface ChatRecord {
  id: string;
  title: string;
  projectId: string | null;
  pinned?: boolean;
  archived?: boolean;
  unread?: boolean;
  hidden?: boolean;
  botModelId?: string;
  createdAt: string;
  updatedAt: string;
  activeTaskId: string | null;
}

export interface ProjectDirEntry {
  name: string;
  kind: 'file' | 'directory' | string;
}

export interface FileReference {
  path: string;
  name: string;
  kind: 'file' | 'directory' | string;
}

export interface ComposerContext {
  references: FileReference[];
  goal: string;
  planOnly: boolean;
  quote: string;
}

export interface RetryDraft {
  taskId: string;
  projectId: string | null;
  text: string;
  images: ImageMeta[];
  draft?: { text: string; context: ComposerContext };
  planOnly: boolean;
  scenario?: string;
}

export interface SideQuoteContext {
  text: string;
  sourceText?: string;
}

export interface PendingInstructionItem {
  id: string;
  text: string;
  images: DraftImage[];
  context: ComposerContext;
  scenario?: string;
}

export interface ToolStepRecord {
  id: string;
  name: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  at: string;
  durationMs?: number;
  detail?: string;
  output?: string;
  added?: number;
  removed?: number;
}

export interface TaskActivity {
  phase: 'waiting' | 'thinking' | 'generating_tool' | 'responding' | 'tool' | string;
  label: string;
  tool?: string;
  detail?: string;
  bytes?: number;
}

export interface ImageMeta {
  id: string;
  mediaType: string;
  sizeBytes: number;
}

export interface DraftImage {
  localId: string;
  mediaType: string;
  dataBase64: string;
  sizeBytes: number;
  filename: string;
  previewUrl: string;
}

export interface MessageRecord {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  images: ImageMeta[];
  taskId?: string | null;
  createdAt: string;
  durationMs?: number;
  toolStepCount?: number;
}

export interface ModelInfo {
  cliEngineId?: string;
  cliCanReview?: boolean;
  id: string;
  name: string;
  supportsImage: boolean;
  supportsReasoning?: boolean;
  reasoningEffort?: string;
  reasoningLevels?: string[];
  contextWindow?: number;
  maxOutputTokens?: number;
  useResponsesApi?: boolean;
}

export interface EngineError {
  code: string;
  message: string;
}

export interface TaskInfo {
  id: string;
  teamId?: string;
  chatId: string;
  projectId: string | null;
  userMessageId: string;
  assistantMessageId: string;
  modelId: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  createdAt: string;
  error?: EngineError;
}

export interface FileDiff {
  undone?: boolean;
  path: string;
  absolutePath?: string;
  change: string;
  diff: string;
  added?: number;
  removed?: number;
}

export interface EditorTarget {
  chatId: string;
  taskId?: string;
  path?: string;
}

export interface WebSource {
  title: string;
  url: string;
}

export interface ContextBreakdown {
  system: number;
  skills?: number;
  injected?: number;
  tools: number;
  user: number;
  assistant: number;
  reasoning: number;
  toolCalls: number;
  toolResults: number;
  images: number;
}

export interface ContextItem {
  label: string;
  tokens: number;
  preview?: string;
}

export interface ContextGroup {
  category: string;
  count: number;
  tokens: number;
  items?: ContextItem[];
}

export interface ContextStep {
  cachedTokens?: number;
  taskId?: string;
  round: number;
  at: string;
  inputTokens: number;
  outputTokens: number;
  contextTokens: number;
  contextWindow?: number;
  source: string;
  breakdown: ContextBreakdown;
  groups?: ContextGroup[];
  replied?: boolean;
  durationMs?: number;
  waitMs?: number;
  thinkMs?: number;
  replyMs?: number;
  compactions?: number;
  prunes?: number;
}

export interface ContextUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  contextTokens: number;
  contextWindow?: number;
  source: string;
  contextSource: string;
  rounds: number;
  breakdown?: ContextBreakdown;
}

export interface CommandOutput {
  command: string;
  args?: string[];
  cwd: string;
  purpose?: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs?: number;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
}

export interface TaskResult {
  taskId: string;
  files: FileDiff[];
  sources: WebSource[];
  undo: 'unavailable' | 'available' | 'undone';
  usage?: ContextUsage;
  contextSteps?: ContextStep[];
  toolSteps?: ToolStepRecord[];
  commands?: CommandOutput[];
}

export interface TaskEvent {
  taskId: string;
  seq: number;
  at: string;
  type: string;
  data: Record<string, unknown>;
}

export interface ProviderModelConfig {
  id: string;
  name: string;
  supportsImage: boolean;
  supportsReasoning?: boolean;
  reasoningEffort: string;
  reasoningLevels?: string[];
  contextWindow: number;
  maxOutputTokens?: number;
  useResponsesApi?: boolean;
}

export interface ProviderConfig {
  id: string;
  name: string;
  baseUrl: string;
  hasApiKey: boolean;
  needsApiKey?: boolean;
  models: ProviderModelConfig[];
}

export interface EngineConfig {
  providers: ProviderConfig[];
  search: {
    enabled: boolean;
    provider: 'bing' | 'brave' | string;
  };
  credentialStorage: 'file';
  environmentModel: boolean;
  workspaceRoot?: string;
}

export interface ApprovalRequest {
  multiple?: boolean;
  options?: string[];
  id: string;
  tool: string;
  action: string;
  target: string;
  detail?: string;
  category: string;
}

export type ApprovalDecision = 'allow_once' | 'allow_category' | 'allow_all' | 'deny';

export type ThemeMode = 'system' | 'light' | 'dark';

export interface UiPrefs {
  theme: ThemeMode;
  fontSize: number;
  codeFontSize: number;
  readingWidth: number;
  sendKey: 'enter' | 'mod-enter';
  expandToolSteps: boolean;
  fullAccess: boolean;
  reasoningEffort?: ReasoningTier;
}

export interface Notice {
  level: 'info' | 'warn' | 'error';
  message: string;
  persistent?: boolean;
}

export type ReasoningTier = '' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const REASONING_TIERS: { value: ReasoningTier; label: string; note?: string }[] = [
  { value: '', label: '默认', note: '跟随模型配置' },
  { value: 'none', label: '无' },
  { value: 'minimal', label: '最少' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
  { value: 'xhigh', label: '极致' },
  { value: 'max', label: '最高 (max)' },
];

export function supportsReasoningTier(model: ModelInfo | null | undefined, tier: ReasoningTier): boolean {
  if (!tier || model?.reasoningEffort === tier) return true;
  if (model?.reasoningLevels?.length) return model.reasoningLevels.includes(tier);
  return tier !== 'max';
}
