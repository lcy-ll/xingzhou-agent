import { randomUUID } from "node:crypto";
import type { DiffFile, TaskEvent, TaskStatus } from "@xingzhou/protocol";
import { runTask, type RunTaskOptions } from "./agent.js";
import { EngineError } from "./errors.js";
import type { RunTaskResult, UndoPreview, UndoReport } from "./types.js";

export interface TaskSessionOptions extends Omit<RunTaskOptions, "taskId" | "signal" | "onEvent"> {
  taskId?: string;
  /** 已通过 onEvent 接管回放的调用方可以关闭会话内的事件副本。 */
  retainEvents?: boolean;
  onEvent?: (event: TaskEvent) => void;
}

/**
 * 单任务会话：内存内保存事件流，支持取消、读取 diff 与撤销。
 * SQLite 持久化与真正的多任务调度留给后续工单，这里只保证协议形状。
 */
export class TaskSession {
  readonly taskId: string;
  readonly done: Promise<RunTaskResult>;
  private readonly controller = new AbortController();
  private readonly collected: TaskEvent[] = [];
  private result: RunTaskResult | null = null;
  private settled = false;

  constructor(options: TaskSessionOptions) {
    const { taskId, onEvent, retainEvents = true, ...rest } = options;
    this.taskId = taskId ?? `task_${randomUUID()}`;
    this.done = runTask({
      ...rest,
      taskId: this.taskId,
      signal: this.controller.signal,
      onEvent: (event) => {
        if (retainEvents) this.collected.push(event);
        onEvent?.(event);
      },
    });
    this.done.then(
      (result) => {
        this.result = result;
        this.settled = true;
      },
      () => {
        this.settled = true;
      },
    );
  }

  get status(): TaskStatus | "starting" {
    if (this.result) return this.result.task.status;
    return this.settled ? "failed" : "running";
  }

  get resultValue(): RunTaskResult | null {
    return this.result;
  }

  cancel(reason = "用户取消"): void {
    this.controller.abort(new Error(reason));
  }

  getEvents(afterSeq = 0): TaskEvent[] {
    return this.collected.filter((event) => event.seq > afterSeq);
  }

  getDiff(): DiffFile[] {
    return this.result?.diff ?? [];
  }

  /** 撤销本任务的全部文件改动（按记录逆序恢复原内容）。返回实际恢复的路径。 */
  async undo(): Promise<string[]> {
    if (!this.result) {
      throw new EngineError("unsupported", "任务尚未结束，无法撤销");
    }
    return this.result.undo();
  }

  /** 与 `undo` 相同，但返回冲突明细（手工编辑/删除的文件保留现状）。 */
  async undoDetailed(): Promise<UndoReport> {
    if (!this.result) {
      throw new EngineError("unsupported", "任务尚未结束，无法撤销");
    }
    return this.result.undoDetailed();
  }

  /**
   * 只读预览撤销：返回每个文件撤销后的反向 diff 与冲突，不改动任何文件与记录。
   * 任务尚未结束时返回 `status: "not_finished"`。
   */
  async previewUndo(): Promise<UndoPreview> {
    if (!this.result) {
      return { status: "not_finished", files: [], conflicts: [], checked: 0 };
    }
    return this.result.previewUndo();
  }

  /** 最近一次撤销的报告（含冲突文件）；未撤销前为 null。 */
  get lastUndoReport(): UndoReport | null {
    return this.result?.lastUndo ?? null;
  }
}

export function startTask(options: TaskSessionOptions): TaskSession {
  return new TaskSession(options);
}

export async function runTaskNow(options: TaskSessionOptions): Promise<RunTaskResult> {
  return startTask(options).done;
}
