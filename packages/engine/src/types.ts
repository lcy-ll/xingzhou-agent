import type { DiffFile, TaskRecord } from "@xingzhou/protocol";

/** 单次运行的可调上限，全部有安全默认值。 */
export interface Limits {
  /** read_lines 单次最多返回行数 */
  maxReadLines: number;
  /** search 单次最多返回匹配数 */
  maxSearchResults: number;
  /** list_dir 单次最多返回条目数 */
  maxListEntries: number;
  /** 可读 / 可编辑的单文件最大字节数 */
  maxFileBytes: number;
  /** 命令 stdout/stderr 各保留的最大字节数 */
  maxOutputBytes: number;
  /** 命令默认超时（毫秒） */
  commandTimeoutMs: number;
  /** 单次任务最多模型步数 */
  maxSteps: number;
  /** 回填给模型的单条工具结果最大字符数 */
  maxToolResultChars: number;
  /** 模型请求中 messages 与 tools 的 JSON UTF-8 字节上限，默认 114,688（112 KiB） */
  maxContextBytes?: number;
  /** 每次任务累计模型输入和输出 token 上限；传 null 表示不限制 */
  maxTaskTokens?: number | null;
  /** 压缩时完整保留最近几轮工具调用，默认 2，最少 1 */
  recentToolTurns?: number;
}

export const DEFAULT_LIMITS = {
  maxReadLines: 250,
  maxSearchResults: 50,
  maxListEntries: 200,
  maxFileBytes: 2_000_000,
  maxOutputBytes: 64 * 1024,
  commandTimeoutMs: 60_000,
  maxSteps: 40,
  maxToolResultChars: 12_000,
  maxContextBytes: 112 * 1024,
  maxTaskTokens: 1_000_000,
  recentToolTurns: 2,
} satisfies Limits;

/**
 * 改动记录的生命周期：
 * `pending` 已持久化改前状态、尚未确认写入结果；
 * `applied` / `not_applied` / `unknown` 是写入失败或中断后按实际文件核验出的三种结论；
 * `undone` / `conflict` / `blocked` 是撤销后的结论。
 */
export type JournalState =
  | "pending"
  | "applied"
  | "not_applied"
  | "unknown"
  | "undone"
  | "conflict"
  | "blocked";

/** 文件修改前后状态记录。before/after 为空表示文件不存在。 */
export interface JournalEntry {
  path: string;
  change: "added" | "modified" | "deleted";
  at: string;
  beforeHash: string | null;
  afterHash: string | null;
  beforeBytes: number | null;
  afterBytes: number | null;
  /** 修改前原内容的备份文件路径（新增文件为 null） */
  backupPath: string | null;
  /** 创建备份时的设备、inode 和出生时间，用于安全回收。 */
  backupIdentity?: string;
  /** 改前文件是否存在；false 表示新增文件（改前不存在，可据此核验） */
  beforeExists: boolean;
  /** 记录状态；只有 `applied` 的记录会参与撤销回滚 */
  state: JournalState;
  /** 写入失败或中断时的错误摘要，配合 state 区分未应用 / 已应用 / 无法确认 */
  error?: string;
  /** 写入结果定案时间（applied / not_applied / unknown） */
  settledAt?: string;
  /** 撤销回滚完成时间 */
  undoneAt?: string;
  /** 撤销时未回滚的原因（conflict / blocked） */
  blockReason?: string;
}

/** 撤销时发现的冲突：文件在任务之后被改过，保留用户状态、不回滚。 */
export interface UndoConflict {
  path: string;
  /** 面向用户的原因（桌面端撤销预览直接展示） */
  reason: string;
  /** 记录期望的改后指纹；null 表示该次改动把文件删掉（期望不存在） */
  expectedHash: string | null;
  /** 撤销时实际读到的指纹；null 表示文件不存在 */
  actualHash: string | null;
  /** 因该冲突被跳过、不再回滚的同文件更早记录数（不跨过冲突覆盖） */
  blockedEntries: number;
}

/** 一次撤销的结果明细。 */
export interface UndoReport {
  /** 实际回滚的路径（按回滚顺序去重） */
  restored: string[];
  conflicts: UndoConflict[];
  /** 本次检查过的记录条数 */
  checked: number;
  /** 未应用、已撤销或已被冲突阻断而跳过的记录条数 */
  skipped: number;
}

/** 撤销预览的整体状态。 */
export type UndoPreviewStatus =
  /** 有可回退的改动，且没有冲突 */
  | "ready"
  /** 部分文件与磁盘现状不符，不能无损回退；其余文件仍可回退 */
  | "conflicts"
  /** 没有已落地的改动可撤销 */
  | "no_changes"
  /** 改动已经撤销过（或上次撤销已给出冲突结论），再次撤销是空操作 */
  | "already_undone"
  /** 任务尚未结束，无法预览 */
  | "not_finished";

/** 预览中单个文件撤销后将发生的变化。 */
export type UndoPreviewChange =
  /** 把文件写回改前内容 */
  | "restore"
  /** 删除任务新增的文件 */
  | "delete"
  /** 重建任务删除的文件 */
  | "create"
  /** 撤销不会改变这个文件（通常是冲突文件，或当前文件无法读取） */
  | "none";

/** 撤销预览里的单个文件。 */
export interface UndoPreviewFile {
  path: string;
  change: UndoPreviewChange;
  /** 撤销前（当前磁盘）的内容；null 表示文件不存在或无法读取 */
  before: string | null;
  /** 实际撤销后会得到的内容；null 表示文件将不存在 */
  after: string | null;
  /** 反向 diff：当前内容 → 撤销后的内容；无变化时为空字符串 */
  diff: string;
  /** 该文件不能无损回退的原因；可完整回退时为 null */
  conflict: UndoConflict | null;
}

/** 只读撤销预览：不改动项目文件、备份与改动记录。 */
export interface UndoPreview {
  status: UndoPreviewStatus;
  /** 会参与撤销的文件，按最近一次改动的倒序排列 */
  files: UndoPreviewFile[];
  conflicts: UndoConflict[];
  /** 本次检查过的记录条数 */
  checked: number;
}

/** 引擎内置检查项：受控命令 + 通过判据。 */
export interface CheckSpec {
  name: string;
  command: string;
  args?: string[];
  timeoutMs?: number;
  /** 失败是否导致任务失败，默认 true */
  required?: boolean;
}

export interface CheckResult {
  name: string;
  passed: boolean;
  /** 输出摘要（截断后） */
  detail: string;
  exitCode: number | null;
  durationMs: number;
  required: boolean;
}

export interface CommandResult {
  command: string;
  args: string[];
  cwd: string;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  truncated: boolean;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  /** 取消 / 超时时是否向整个进程组发了终止信号（POSIX 有效；Windows 仅终止直接子进程） */
  killedGroup?: boolean;
  /** 是否因等待上限到达而强制结算（终结信号已发，可能仍有后代在收尾） */
  forced?: boolean;
  /** 人类可读摘要：退出码、耗时、截断后的输出 */
  summary: string;
}

export interface RunTaskResult {
  task: TaskRecord;
  events: import("@xingzhou/protocol").TaskEvent[];
  diff: DiffFile[];
  journal: JournalEntry[];
  checks: CheckResult[];
  /** 模型输出（各步拼接），或预算停机时的进度报告。 */
  text: string;
  /** 模型已报告的用量；缺失项由 budgetUsage 单独计入。 */
  usage: { inputTokens: number; outputTokens: number };
  /** 停机计数：供应商用量加缺失项估算；每个计数在 MAX_SAFE_INTEGER 饱和。 */
  budgetUsage?: { inputTokens: number; outputTokens: number };
  artifactsDir: string;
  backupDir: string;
  /** 撤销本任务改动；SQLite 持久化接入前的临时入口。返回实际回滚的路径。 */
  undo(): Promise<string[]>;
  /** 与 undo 相同，但返回冲突明细；同一批记录只会真正回滚一次 */
  undoDetailed(): Promise<UndoReport>;
  /** 最近一次撤销的报告；未撤销前为 null */
  readonly lastUndo: UndoReport | null;
  /** 只读预览撤销会回退的内容与冲突；不改动任何文件与记录 */
  previewUndo(): Promise<UndoPreview>;
}

export interface AttemptRecord {
  toolCallId: string;
  tool: string;
  input: unknown;
  ok: boolean;
  error?: string;
}
