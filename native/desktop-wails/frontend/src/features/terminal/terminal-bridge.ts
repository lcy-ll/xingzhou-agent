/** 终端原生桥接：封装 Wails 绑定与 terminal:data / terminal:exit 事件。 */

/** 单个 PTY 终端会话的基本信息。 */
export interface TerminalSessionInfo {
  id: string;
  title: string;
  cwd: string;
  shell: string;
  integration: boolean;
  alive: boolean;
  createdAt: string;
}

/** 终端输出缓冲快照及其字节序号。 */
export interface TerminalSnapshot {
  data: string;
  seq: number;
}

/** 单条终端命令历史记录。 */
export interface TerminalHistoryEntry {
  command: string;
  cwd?: string;
  at?: string;
  exitCode?: number;
}

/** 终端实时输出数据事件载荷（Base64 编码）。 */
export interface TerminalDataEvent {
  id: string;
  seq: number;
  data: string;
}

/** 终端进程退出事件载荷。 */
export interface TerminalExitEvent {
  id: string;
  exitCode: number;
}

/** 创建新 PTY 终端会话的可选参数。 */
export interface TerminalCreateOptions {
  cwd?: string;
  cols?: number;
  rows?: number;
  shell?: string;
}

// Wails 后端暴露的终端方法集合
interface TerminalBindings {
  TerminalCreate(opts: TerminalCreateOptions): Promise<TerminalSessionInfo>;
  TerminalList(): Promise<TerminalSessionInfo[]>;
  TerminalWrite(id: string, data: string): Promise<void>;
  TerminalResize(id: string, cols: number, rows: number): Promise<void>;
  TerminalSnapshot(id: string): Promise<TerminalSnapshot>;
  TerminalClose(id: string): Promise<void>;
  TerminalHistory(query: string, cwd: string, limit: number): Promise<TerminalHistoryEntry[]>;
  TerminalRecordCommand(entry: TerminalHistoryEntry): Promise<void>;
}

interface RuntimeLike {
  EventsOn(eventName: string, callback: (...data: unknown[]) => void): () => void;
}

// 获取 Wails 注入的终端原生绑定对象
function bindings(): TerminalBindings {
  const app = (window as unknown as { go?: { main?: { App?: Record<string, unknown> } } }).go?.main?.App;
  if (!app) {
    throw new Error('Wails 桥接尚未就绪。');
  }
  return app as unknown as TerminalBindings;
}

/** 创建新的后端 PTY 终端会话。 */
export function terminalCreate(opts: TerminalCreateOptions): Promise<TerminalSessionInfo> {
  return bindings().TerminalCreate(opts);
}

/** 查询当前所有存活的终端会话列表。 */
export function terminalList(): Promise<TerminalSessionInfo[]> {
  return bindings().TerminalList();
}

/** 向指定终端会话写入键盘输入数据。 */
export function terminalWrite(id: string, data: string): Promise<void> {
  return bindings().TerminalWrite(id, data);
}

/** 同步终端视口列数与行数到后端 PTY。 */
export function terminalResize(id: string, cols: number, rows: number): Promise<void> {
  return bindings().TerminalResize(id, cols, rows);
}

/** 拉取指定终端当前缓冲快照及最新字节序号。 */
export function terminalSnapshot(id: string): Promise<TerminalSnapshot> {
  return bindings().TerminalSnapshot(id);
}

/** 关闭指定终端会话并终止对应子进程。 */
export function terminalClose(id: string): Promise<void> {
  return bindings().TerminalClose(id);
}

/** 按关键词与目录检索本地终端命令历史。 */
export function terminalHistory(query: string, cwd: string, limit: number): Promise<TerminalHistoryEntry[]> {
  return bindings().TerminalHistory(query, cwd, limit);
}

/** 将执行的终端命令写入本地历史记录。 */
export function terminalRecordCommand(entry: TerminalHistoryEntry): Promise<void> {
  return bindings().TerminalRecordCommand(entry);
}

/** 将后端推送的 Base64 终端输出解码为字节数组。 */
export function decodeBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** 终端原生事件类型（输出数据或进程退出）。 */
export type TerminalEventKind = 'data' | 'exit';

/** 订阅 Wails 推送的终端输出与退出事件，返回取消订阅函数。 */
export function onTerminalEvent(
  handler: (kind: TerminalEventKind, payload: TerminalDataEvent | TerminalExitEvent) => void,
): () => void {
  const rt = (window as unknown as { runtime?: RuntimeLike }).runtime;
  if (!rt) return () => {};
  const parse = (raw: unknown): Record<string, unknown> | null => {
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
    if (raw && typeof raw === 'object') {
      return raw as Record<string, unknown>;
    }
    return null;
  };
  const offData = rt.EventsOn('terminal:data', (raw) => {
    const payload = parse(raw);
    if (payload && typeof payload.id === 'string' && typeof payload.data === 'string') {
      handler('data', {
        id: payload.id,
        seq: Number(payload.seq) || 0,
        data: payload.data,
      });
    }
  });
  const offExit = rt.EventsOn('terminal:exit', (raw) => {
    const payload = parse(raw);
    if (payload && typeof payload.id === 'string') {
      handler('exit', { id: payload.id, exitCode: Number(payload.exitCode) || 0 });
    }
  });
  return () => {
    offData();
    offExit();
  };
}
