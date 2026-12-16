import type { DiffFile, GetDiffRequest, GetDiffResponse, GetEventsRequest, GetEventsResponse, StartTaskRequest, TaskEvent, TaskProtocol, TaskStatus, UndoTaskRequest } from '@xingzhou/protocol';
import type { GetTranscriptRequest, GetTranscriptResponse, ReplyToTaskRequest, ReplyToTaskResponse, StartTaskResponse, TranscriptEvent, UpdatePendingInstructionRequest } from '@xingzhou/protocol';
import { isWebSearchResults } from './web-search';

export type UndoPreview =
  | { kind: 'ready'; files: DiffFile[]; resultRevision?: number }
  | { kind: 'conflict'; files: DiffFile[]; conflicts: { path: string; reason: string }[] }
  | { kind: 'unavailable'; reason: string };

export type TaskCheckEvent = Extract<TaskEvent, { type: 'check_result' }>;

export type DesktopTasks = Pick<TaskProtocol,
  'listTasks' | 'cancelTask'
> & {
  startTask(request: StartTaskRequest & { maxContextBytes?: number; images?: string[] }): Promise<StartTaskResponse>;
  startChat(request: { prompt: string; maxContextBytes?: number; images?: string[] }): Promise<StartTaskResponse>;
  replyToTask(request: ReplyToTaskRequest & { expectedProjectDir?: string; maxContextBytes?: number; images?: string[] }): Promise<ReplyToTaskResponse>;
  getEvents(request: GetEventsRequest): Promise<GetEventsResponse & { resultRevision?: number }>;
  getTranscript(request: GetTranscriptRequest): Promise<GetTranscriptResponse>;
  updatePendingInstruction(request: UpdatePendingInstructionRequest): Promise<ReplyToTaskResponse>;
  getDiff(request: GetDiffRequest): Promise<GetDiffResponse & {
    resultRevision?: number; checks?: TaskCheckEvent[]; projectDir?: string; projectTerminalSeq?: number | null;
  }>;
  previewUndo(request: UndoTaskRequest): Promise<UndoPreview>;
  undoTask(request: UndoTaskRequest & { expectedResultRevision?: number }): ReturnType<TaskProtocol['undoTask']>;
};

export type DesktopProject = { name: string; dir: string };
export type SidebarItem = { name?: string; pinned?: boolean; sectionId?: string | null; unread?: boolean; archived?: boolean };
export type SidebarLayout = {
  projects: Record<string, SidebarItem>;
  conversations: Record<string, SidebarItem>;
  sections: { id: string; name: string }[];
};
export const emptySidebar: SidebarLayout = { projects: {}, conversations: {}, sections: [] };
export type SidebarTarget = { kind: 'project' | 'conversation'; id: string };

/* ---------- 项目绑定与文件编辑 ---------- */

export type FileEntry = { name: string; path: string; kind: 'directory' | 'file'; bytes: number };

/** 一次目录列举：`dir` 为项目内相对路径，根目录用 `.`。 */
export type FileListing = { dir: string; entries: FileEntry[]; truncated: boolean };

/** 打开文件的结果：`hash` 是打开那一刻磁盘内容的指纹，保存与撤销都拿它做冲突校验。 */
export type FileContent = { path: string; text: string; bytes: number; hash: string };

export type SavePreview =
  | { kind: 'unchanged'; path: string }
  | { kind: 'ready'; path: string; files: DiffFile[]; bytes: number }
  | { kind: 'conflict'; path: string; reason: string };

export type FileSave = { saveId: string; path: string; hash: string; bytes: number };

export type ListFilesRequest = { projectDir: string; dir: string };
export type ReadFileRequest = { projectDir: string; path: string };
export type SaveFileRequest = { projectDir: string; path: string; text: string; baseHash: string };
export type FileUndoRequest = { projectDir: string; saveId: string };
export type RemoveProjectRequest = { dir: string };
export type AddProjectRequest = { token: string };

export const defaultModelBaseUrl = 'https://api.openai.com/v1';
export const modelFieldLimits = { label: 64, name: 256, displayName: 128, baseUrl: 2048, apiKey: 4096 } as const;

export type ReasoningEffortLevel = {
  label: string;
  value: string;
};

export const defaultReasoningEffortLevels: readonly ReasoningEffortLevel[] = [
  { label: 'off', value: '' },
  { label: 'low', value: 'low' },
  { label: 'medium', value: 'medium' },
  { label: 'high', value: 'high' },
  { label: '极致', value: 'xhigh' },
];

export type ProviderModelConfig = {
  id: string;
  displayName?: string;
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
  reasoningEnabled?: boolean;
  reasoningEffort?: string;
  reasoningLevels?: ReasoningEffortLevel[];
};

export type ModelSettings = {
  source: 'none' | 'environment' | 'application';
  name: string;
  baseUrl: string;
  hasApiKey: boolean;
};

export type ModelProviderSummary = {
  id: string;
  label: string;
  name: string;
  baseUrl: string;
  hasApiKey: boolean;
  active: boolean;
  models: ProviderModelConfig[];
};

export type ModelSettingsStatus = {
  model: ModelSettings;
  modelIssue: string | null;
  providers: ModelProviderSummary[];
  activeProviderId: string | null;
};
/** Omit apiKey to keep a usable key already saved by the application. */
export type SaveModelSettingsRequest = { name: string; baseUrl: string; apiKey?: string };
export type SaveModelProviderRequest = {
  id?: string;
  label: string;
  name: string;
  baseUrl: string;
  apiKey?: string;
  activate?: boolean;
  models?: ProviderModelConfig[];
};
export type ProviderIdRequest = { id: string };
export type RevealModelProviderKeyResponse = { apiKey: string };
export type TestModelConnectionRequest = { baseUrl: string; apiKey?: string; providerId?: string; modelName?: string };
export type TestModelConnectionResponse = { ok: true; modelCount: number; latencyMs: number };
export type SelectModelRequest = { name: string; reasoningEffort?: string };
export type ListModelsRequest = { baseUrl: string; apiKey?: string; providerId?: string };
export type ListModelsResponse = { models: string[] };
export type ContextBudgetPreset = 'compact' | 'default' | 'extended';

export const contextBudgetPresets: readonly {
  id: ContextBudgetPreset;
  label: string;
  shortLabel: string;
  bytes: number;
  note: string;
}[] = [
  { id: 'compact', label: '64 KB 上下文 · 省流', shortLabel: '省流', bytes: 64 * 1024, note: '更早触发自动压缩，控制单轮输入开销' },
  { id: 'default', label: '112 KB 上下文 · 默认', shortLabel: '默认', bytes: 112 * 1024, note: '引擎默认高水位，满载时批量压缩至 60%' },
  { id: 'extended', label: '256 KB 上下文 · 扩展', shortLabel: '扩展', bytes: 256 * 1024, note: '保留更多长文件读取与历史轮次，减少压缩' },
];

export type ContextBaselineRequest = { projectDir?: string; planOnly?: boolean };
export type ContextBaseline = {
  mode: 'project' | 'chat';
  systemPromptBytes: number;
  projectRulesBytes: number;
  projectRulesFile: string | null;
  toolSchemasBytes: number;
  toolCount: number;
  planOnly: boolean;
};

export type DesktopSettings = ModelSettingsStatus & {
  concurrency: number;
  commandIssue: string | null;
  allowAnyCommand: boolean;
  allowedCommands: string[];
  projects: DesktopProject[];
};

export type DesktopBridge = DesktopTasks & {
  openWebLink(request: { url: string }): Promise<void>;
  getChatImages(request: { taskId: string; ids: string[] }): Promise<Record<string, string>>;
  setConversationProject(request: { taskId: string; projectDir: string | null }): Promise<ReplyToTaskResponse>;
  getSidebar(): Promise<{ layout: SidebarLayout; projects: DesktopProject[] }>;
  updateSidebarItem(request: SidebarTarget & { changes: SidebarItem }): Promise<SidebarLayout>;
  createSidebarSection(request: SidebarTarget & { name: string }): Promise<SidebarLayout>;
  archiveProjectChats(request: { dir: string }): Promise<SidebarLayout>;
  revealProject(request: { dir: string }): Promise<void>;
  forkConversation(request: { taskId: string }): Promise<StartTaskResponse>;
  deleteConversation(request: { taskId: string }): Promise<void>;
  openConversationWindow(request: { taskId: string }): Promise<void>;
  exportConversation(request: { taskId: string }): Promise<boolean>;
  copyConversation(request: { taskId: string; part: 'name' | 'transcript' | 'id' }): Promise<void>;
  getSettings(): Promise<DesktopSettings>;
  getContextBaseline(request: ContextBaselineRequest): Promise<ContextBaseline>;
  saveModelSettings(request: SaveModelSettingsRequest): Promise<ModelSettingsStatus>;
  saveModelProvider(request: SaveModelProviderRequest): Promise<ModelSettingsStatus>;
  activateModelProvider(request: ProviderIdRequest): Promise<ModelSettingsStatus>;
  deleteModelProvider(request: ProviderIdRequest): Promise<ModelSettingsStatus>;
  revealModelProviderKey(request: ProviderIdRequest): Promise<RevealModelProviderKeyResponse>;
  testModelConnection(request: TestModelConnectionRequest): Promise<TestModelConnectionResponse>;
  selectModel(request: SelectModelRequest): Promise<ModelSettingsStatus>;
  clearModelSettings(): Promise<ModelSettingsStatus>;
  listModels(request: ListModelsRequest): Promise<ListModelsResponse>;
  /** 只弹选择框，不绑定、不落盘。返回一次性令牌，路径留在主进程，不交给渲染层。 */
  chooseProject(): Promise<{ token: string; dir: string } | null>;
  /** 只接受 chooseProject 刚发出的令牌，用一次即作废；令牌对应的目录才会被绑定并落盘。 */
  addProject(request: AddProjectRequest): Promise<DesktopProject>;
  removeProject(request: RemoveProjectRequest): Promise<{ projects: DesktopProject[] }>;
  listFiles(request: ListFilesRequest): Promise<FileListing>;
  readFile(request: ReadFileRequest): Promise<FileContent>;
  openHtmlFile(request: ReadFileRequest): Promise<void>;
  previewSave(request: SaveFileRequest): Promise<SavePreview>;
  saveFile(request: SaveFileRequest): Promise<FileSave>;
  latestFileSave(request: { projectDir: string }): Promise<Pick<FileSave, 'saveId' | 'path'> | null>;
  previewFileUndo(request: FileUndoRequest): Promise<UndoPreview>;
  undoFileSave(request: FileUndoRequest): Promise<{ saveId: string; undone: boolean; restored: string[] }>;
};

export const channels = {
  openWebLink: 'desktop:open-web-link',
  getChatImages: 'tasks:chat-images',
  setConversationProject: 'tasks:set-conversation-project',
  startTask: 'tasks:start',
  startChat: 'tasks:start-chat',
  getSidebar: 'sidebar:get',
  updateSidebarItem: 'sidebar:update-item',
  createSidebarSection: 'sidebar:create-section',
  archiveProjectChats: 'sidebar:archive-project-chats',
  revealProject: 'sidebar:reveal-project',
  forkConversation: 'sidebar:fork-conversation',
  deleteConversation: 'sidebar:delete-conversation',
  openConversationWindow: 'sidebar:open-conversation-window',
  exportConversation: 'sidebar:export-conversation',
  copyConversation: 'sidebar:copy-conversation',
  listTasks: 'tasks:list',
  getEvents: 'tasks:events',
  getTranscript: 'tasks:transcript',
  updatePendingInstruction: 'tasks:update-pending-instruction',
  getDiff: 'tasks:diff',
  cancelTask: 'tasks:cancel',
  replyToTask: 'tasks:reply',
  previewUndo: 'tasks:preview-undo',
  undoTask: 'tasks:undo',
  getSettings: 'desktop:settings',
  getContextBaseline: 'desktop:context-baseline',
  saveModelSettings: 'desktop:save-model-settings',
  saveModelProvider: 'desktop:save-model-provider',
  activateModelProvider: 'desktop:activate-model-provider',
  deleteModelProvider: 'desktop:delete-model-provider',
  revealModelProviderKey: 'desktop:reveal-model-provider-key',
  testModelConnection: 'desktop:test-model-connection',
  selectModel: 'desktop:select-model',
  clearModelSettings: 'desktop:clear-model-settings',
  listModels: 'desktop:list-models',
  chooseProject: 'desktop:choose-project',
  addProject: 'desktop:add-project',
  removeProject: 'desktop:remove-project',
  listFiles: 'files:list',
  readFile: 'files:read',
  openHtmlFile: 'files:open-html',
  previewSave: 'files:preview-save',
  saveFile: 'files:save',
  latestFileSave: 'files:latest-save',
  previewFileUndo: 'files:preview-undo',
  undoFileSave: 'files:undo',
} as const satisfies Record<keyof DesktopBridge, string>;

export const demoProjects: DesktopProject[] = [
  { name: '行舟演示', dir: '/demo/xingzhou-agent' },
  { name: '航线工具', dir: '/demo/route-tools' },
];
export const demoConcurrency = 3;
export const desktopTaskHistoryLimit = 100;
export const desktopTaskEventLimit = 500;

export function isTranscriptEvent(event: TaskEvent): event is TranscriptEvent {
  return event.type === 'user_message' || event.type === 'text_delta' || event.type === 'terminal'
    || (event.type === 'tool_result' && isWebSearchResults(event.data.output));
}

export function isActive(status: TaskStatus) {
  return status === 'queued' || status === 'running' || status === 'waiting_input';
}
