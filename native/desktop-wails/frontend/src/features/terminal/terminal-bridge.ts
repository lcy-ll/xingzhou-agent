/** 终端原生桥接：封装 Wails 绑定与 terminal:data / terminal:exit 事件。 */

export interface TerminalSessionInfo {
  id: string;
  title: string;
  cwd: string;
  shell: string;
  integration: boolean;
  alive: boolean;
  createdAt: string;
}

export interface TerminalSnapshot {
  data: string;
  seq: number;
}

export interface TerminalHistoryEntry {
  command: string;
  cwd?: string;
  at?: string;
  exitCode?: number;
}

export interface TerminalDataEvent {
  id: string;
  seq: number;
  data: string;
}

export interface TerminalExitEvent {
  id: string;
  exitCode: number;
}

export interface TerminalCreateOptions {
  cwd?: string;
  cols?: number;
  rows?: number;
  shell?: string;
}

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

function bindings(): TerminalBindings {
  const app = (window as unknown as { go?: { main?: { App?: Record<string, unknown> } } }).go?.main?.App;
  if (!app) {
    throw new Error('Wails 桥接尚未就绪。');
  }
  return app as unknown as TerminalBindings;
}

export function terminalCreate(opts: TerminalCreateOptions): Promise<TerminalSessionInfo> {
  return bindings().TerminalCreate(opts);
}

export function terminalList(): Promise<TerminalSessionInfo[]> {
  return bindings().TerminalList();
}

export function terminalWrite(id: string, data: string): Promise<void> {
  return bindings().TerminalWrite(id, data);
}

export function terminalResize(id: string, cols: number, rows: number): Promise<void> {
  return bindings().TerminalResize(id, cols, rows);
}

export function terminalSnapshot(id: string): Promise<TerminalSnapshot> {
  return bindings().TerminalSnapshot(id);
}

export function terminalClose(id: string): Promise<void> {
  return bindings().TerminalClose(id);
}

export function terminalHistory(query: string, cwd: string, limit: number): Promise<TerminalHistoryEntry[]> {
  return bindings().TerminalHistory(query, cwd, limit);
}

export function terminalRecordCommand(entry: TerminalHistoryEntry): Promise<void> {
  return bindings().TerminalRecordCommand(entry);
}

export function decodeBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export type TerminalEventKind = 'data' | 'exit';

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
