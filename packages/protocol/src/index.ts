export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_input"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface TaskRecord {
  id: string;
  kind?: "chat";
  projectDir: string;
  prompt: string;
  promptImageIds?: string[];
  status: TaskStatus;
  workspaceDir: string;
  createdAt: string;
  updatedAt: string;
  pendingInstructions?: PendingInstruction[];
}

export interface PendingInstruction { id: string; text: string; imageIds?: string[] }

export type TaskEventData = {
  status: { status: TaskStatus };
  user_message: { text: string; imageIds?: string[] };
  text_delta: { text: string };
  tool_started: { toolCallId: string; tool: string; input?: unknown };
  tool_result: { toolCallId: string; output?: unknown; error?: string };
  file_changed: { path: string; change: "added" | "modified" | "deleted" };
  check_result: { name: string; passed: boolean; detail?: string };
  usage: { inputTokens?: number; outputTokens?: number; costUsd?: number };
  terminal: { status: "completed" | "failed" | "cancelled" | "interrupted"; error?: string };
};

export type TaskEvent = {
  [K in keyof TaskEventData]: {
    taskId: string;
    seq: number;
    at: string;
    type: K;
    data: TaskEventData[K];
  };
}[keyof TaskEventData];

export interface StartTaskRequest { projectDir: string; prompt: string; planOnly?: boolean }
export interface StartTaskResponse { task: TaskRecord }
export interface ListTasksRequest { projectDir?: string }
export interface ListTasksResponse { tasks: TaskRecord[] }
export interface GetTaskRequest { taskId: string }
export interface GetTaskResponse { task: TaskRecord | null }
export interface GetEventsRequest {
  taskId: string;
  afterSeq: number;
  limit?: number;
}
export interface GetEventsResponse {
  events: TaskEvent[];
  nextSeq: number;
  /** 最早仍可读取的序号。afterSeq + 1 小于此值时，中间的事件已被裁剪。 */
  firstAvailableSeq?: number;
  hasMore?: boolean;
}
export type TranscriptEvent = Extract<TaskEvent, { type: "user_message" | "text_delta" | "terminal" | "tool_result" }>;
export interface GetTranscriptRequest { taskId: string; afterSeq: number; limit?: number }
export interface GetTranscriptResponse {
  events: TranscriptEvent[];
  nextSeq: number;
  hasMore: boolean;
  legacyTruncated?: boolean;
  legacySummary?: { role: "user" | "assistant"; content: string }[];
}
export interface CancelTaskRequest { taskId: string }
export interface CancelTaskResponse { task: TaskRecord }
export interface GetDiffRequest { taskId: string }
export interface DiffFile { path: string; diff: string }
export interface GetDiffResponse { files: DiffFile[] }
export interface UndoTaskRequest { taskId: string }
export interface UndoTaskResponse { taskId: string; undone: boolean }
export interface ReplyToTaskRequest { taskId: string; message: string; planOnly?: boolean }
export interface ReplyToTaskResponse { task: TaskRecord }
export interface UpdatePendingInstructionRequest { taskId: string; instructionId: string; text?: string }

export interface TaskProtocol {
  startTask(request: StartTaskRequest): Promise<StartTaskResponse>;
  listTasks(request: ListTasksRequest): Promise<ListTasksResponse>;
  getTask(request: GetTaskRequest): Promise<GetTaskResponse>;
  getEvents(request: GetEventsRequest): Promise<GetEventsResponse>;
  cancelTask(request: CancelTaskRequest): Promise<CancelTaskResponse>;
  getDiff(request: GetDiffRequest): Promise<GetDiffResponse>;
  undoTask(request: UndoTaskRequest): Promise<UndoTaskResponse>;
  replyToTask(request: ReplyToTaskRequest): Promise<ReplyToTaskResponse>;
}
