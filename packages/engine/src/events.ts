import type { TaskEvent, TaskEventData } from "@xingzhou/protocol";

/**
 * 任务事件总线：按协议生成 taskId + 单调递增 seq + at 的事件，
 * 同时支持实时订阅与按 afterSeq 回放（为后续持久化/传输层预留同一形状）。
 */
export class TaskEventBus {
  private seq = 0;
  private readonly buffer: TaskEvent[] = [];
  private readonly listeners = new Set<(event: TaskEvent) => void>();

  constructor(readonly taskId: string) {}

  emit<K extends keyof TaskEventData>(type: K, data: TaskEventData[K]): TaskEvent {
    const event = {
      taskId: this.taskId,
      seq: ++this.seq,
      at: new Date().toISOString(),
      type,
      data,
    } as TaskEvent;
    this.buffer.push(event);
    for (const listener of this.listeners) {
      listener(event);
    }
    return event;
  }

  getEvents(afterSeq = 0): TaskEvent[] {
    return this.buffer.filter((event) => event.seq > afterSeq);
  }

  get lastSeq(): number {
    return this.seq;
  }

  subscribe(listener: (event: TaskEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
