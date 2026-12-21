/** 行舟本机协议 v1 数据类型定义（与 native/contracts/README.md 对齐）。 */

/** 引擎在 hello 握手中声明支持的功能特性开关。 */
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
  artifacts?: boolean;
  werewolf?: boolean;
}

/** 引擎在协议层约定的单帧、图片、文本与分页大小限制。 */
export interface EngineLimits {
  maxFrameBytes: number;
  maxImagesPerMessage: number;
  maxImageBytes: number;
  maxTextBytes: number;
  maxPageSize: number;
}

/** 引擎 hello 握手返回的版本、运行模式、能力集与限制信息。 */
export interface HelloResult {
  protocolVersion: number;
  engineVersion: string;
  mode: 'core' | 'mock' | string;
  capabilities: EngineCapabilities;
  limits: EngineLimits;
}

/** 绑定到本地目录的项目记录。 */
export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  directoryKey?: string;
}

/** 会话元数据记录，包含标题、关联项目、置顶/归档/未读及当前活动任务。 */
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

/** 项目目录枚举返回的文件或子目录项。 */
export interface ProjectDirEntry {
  name: string;
  kind: 'file' | 'directory' | string;
}

/** 输入框中附加的项目相对路径文件或文件夹引用。 */
export interface FileReference {
  path: string;
  name: string;
  kind: 'file' | 'directory' | string;
}

/** 输入框附加的上下文配置（文件引用、任务目标、仅规划模式与引用文本）。 */
export type PermissionMode = 'read' | 'workspace' | 'auto_review' | 'full';

export interface ComposerContext {
  references: FileReference[];
  goal: string;
  planOnly: boolean;
  quote: string;
  /** 四级权限模式；缺省时按 planOnly / fullAccess 推导，兼容旧草稿。 */
  permission?: PermissionMode;
}

/** 引擎返回的可恢复重试草稿数据。 */
export interface RetryDraft {
  taskId: string;
  projectId: string | null;
  text: string;
  images: ImageMeta[];
  draft?: { text: string; context: ComposerContext };
  planOnly: boolean;
  scenario?: string;
}

/** 侧边提问抽屉中引用的选区文本及其所在原文上下文。 */
export interface SideQuoteContext {
  text: string;
  sourceText?: string;
}

/** 任务运行期间用户排队等待自动发送的补充指令项。 */
export interface PendingInstructionItem {
  id: string;
  text: string;
  images: DraftImage[];
  context: ComposerContext;
  scenario?: string;
}

/** 单次工具调用步骤的实时状态、耗时与产出详情。 */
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

/** 任务当前所处的执行阶段与实时活动提示。 */
export interface TaskActivity {
  phase: 'waiting' | 'thinking' | 'generating_tool' | 'responding' | 'tool' | string;
  label: string;
  tool?: string;
  detail?: string;
  bytes?: number;
}

/** 已持久化消息中的图片附件元信息。 */
export interface ImageMeta {
  id: string;
  mediaType: string;
  sizeBytes: number;
}

/** 输入框待发送的本地图片草稿，含 Base64 数据与预览 URL。 */
export interface DraftImage {
  localId: string;
  mediaType: string;
  dataBase64: string;
  sizeBytes: number;
  filename: string;
  previewUrl: string;
}

/** 会话中的单条用户或助手消息记录。 */
export interface MessageRecord {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  images: ImageMeta[];
  taskId?: string | null;
  /** 协作步骤内部简报标记（由引擎写入，界面折叠为摘要行而不是大段气泡）。 */
  teamBrief?: boolean;
  createdAt: string;
  durationMs?: number;
  toolStepCount?: number;
  /** 用户对这条消息的表情反馈（单个 emoji，空表示未反馈）。 */
  reaction?: string;
}

/** 可选模型描述信息，包含视觉、推理强度、上下文窗口与 CLI 能力标记。 */
export interface ModelInfo {
  cliEngineId?: string;
  cliCanReview?: boolean;
  geminiDock?: boolean;
  id: string;
  name: string;
  /** 模型来源名称（提供商名称或本地 CLI 引擎名称）。 */
  provider?: string;
  /** 是否来自本机地址的模型提供商（本地模型）。 */
  local?: boolean;
  supportsImage: boolean;
  supportsReasoning?: boolean;
  reasoningEffort?: string;
  reasoningLevels?: string[];
  contextWindow?: number;
  maxOutputTokens?: number;
  useResponsesApi?: boolean;
}

/** 引擎协议返回的结构化错误对象。 */
export interface EngineError {
  code: string;
  message: string;
}

/** 单轮问答或协作任务的生命周期与状态信息。 */
export interface TaskInfo {
  id: string;
  teamId?: string;
  chatId: string;
  projectId: string | null;
  userMessageId: string;
  assistantMessageId: string;
  modelId: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  planOnly?: boolean;
  createdAt: string;
  error?: EngineError;
}

/** 任务产生的单个文件变更 diff 及增删行统计。 */
export interface FileDiff {
  undone?: boolean;
  path: string;
  absolutePath?: string;
  change: string;
  diff: string;
  added?: number;
  removed?: number;
}

/** 工作区内置文件编辑器要打开的会话、任务与目标路径。 */
export interface EditorTarget {
  chatId: string;
  taskId?: string;
  path?: string;
}

/** 联网搜索引用来源的标题与链接。 */
export interface WebSource {
  title: string;
  url: string;
}

/** 单轮模型请求的上下文 token 构成明细。 */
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

/** 上下文分组中的单条明细项及其 token 占用。 */
export interface ContextItem {
  label: string;
  tokens: number;
  preview?: string;
}

/** 按类别汇总的上下文 token 统计分组。 */
export interface ContextGroup {
  category: string;
  count: number;
  tokens: number;
  items?: ContextItem[];
}

/** 单轮模型调用的上下文快照、耗时与压缩裁剪统计。 */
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

/** 任务维度的累计 token 用量与上下文占比统计。 */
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

/** 任务期间执行终端命令的入参、输出、退出码与耗时记录。 */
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

/** 任务执行完成后的完整产物汇总（文件改动、搜索来源、撤销状态、用量与命令输出）。 */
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

/** 引擎通过流式订阅推送的单条有序任务事件。 */
export interface TaskEvent {
  taskId: string;
  seq: number;
  at: string;
  type: string;
  data: Record<string, unknown>;
}

/** 提供商配置中的单个模型条目定义。 */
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

/** 模型服务提供商配置（API Key 仅以脱敏状态 hasApiKey 返回）。 */
export interface ProviderConfig {
  id: string;
  name: string;
  baseUrl: string;
  hasApiKey: boolean;
  needsApiKey?: boolean;
  models: ProviderModelConfig[];
}

/** 引擎全局配置快照，包含提供商列表、搜索设置与工作区根目录。 */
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

/** 工具执行前或向用户提问时挂起的交互式审批请求。 */
export interface ApprovalRequest {
  multiple?: boolean;
  options?: string[];
  id: string;
  tool: string;
  action: string;
  target: string;
  detail?: string;
  category: string;
  noCache?: boolean;
  allowTaskGrant?: boolean;
  preview?: string;
}

/** 用户对审批请求做出的授权或拒绝决策。 */
export type ApprovalDecision = 'allow_once' | 'allow_category' | 'allow_all' | 'allow_task' | 'deny';

/** 界面外观主题模式（跟随系统、浅色或深色）。 */
export type ThemeMode = 'system' | 'light' | 'dark';

/** 持久化在本地桌面端的界面外观与交互偏好配置。 */
export interface UiPrefs {
  theme: ThemeMode;
  fontSize: number;
  codeFontSize: number;
  readingWidth: number;
  sendKey: 'enter' | 'mod-enter';
  expandToolSteps: boolean;
  fullAccess: boolean;
  notifications: boolean;
  reasoningEffort?: ReasoningTier;
  /** 上次关闭时打开的会话 ID，用于启动时恢复原页面。 */
  lastChatId?: string;
}

/** 会话任务产生的可预览产物（网页、文档、表格、图片等）。 */
export interface ArtifactRecord {
  taskId: string;
  chatId: string;
  projectId?: string;
  path: string;
  absolutePath?: string;
  title: string;
  kind: 'web' | 'doc' | 'slide' | 'sheet' | 'image' | 'data' | 'canvas' | string;
  change: string;
  undone?: boolean;
  added?: number;
  removed?: number;
  createdAt: string;
}

/** 顶部全局提示条的通知级别、文案与常驻标记。 */
export interface Notice {
  level: 'info' | 'warn' | 'error';
  message: string;
  persistent?: boolean;
}

/** 模型推理强度档位（空字符串表示跟随模型默认配置）。 */
export type ReasoningTier = '' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** 界面可选的推理强度档位及其展示标签列表。 */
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

/** 判断指定模型是否支持某个推理强度档位。 */
export function supportsReasoningTier(model: ModelInfo | null | undefined, tier: ReasoningTier): boolean {
  if (!tier || model?.reasoningEffort === tier) return true;
  if (model?.reasoningLevels?.length) return model.reasoningLevels.includes(tier);
  return tier !== 'max';
}
