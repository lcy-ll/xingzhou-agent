/** Wails 原生桥接封装：统一处理协议调用、事件监听与系统能力。 */

import type { MouseEvent as ReactMouseEvent } from 'react';
import type { EngineError, HelloResult, TaskEvent, UiPrefs } from './types';

interface CallResponse {
  result?: string;
  error?: EngineError;
}

interface WailsAppBinding {
  CloseQuick():Promise<void>;
  EngineHello(): Promise<CallResponse>;
  RestartEngine(): Promise<CallResponse>;
  EngineCall(method: string, paramsJSON: string): Promise<CallResponse>;
  PickDirectory(): Promise<string>;
  OpenExternalURL(rawURL: string): Promise<void>;
  OpenProjectFile(projectPath: string, relPath: string): Promise<void>;
  RevealProjectFile(projectPath: string, relPath: string): Promise<void>;
  RevealDirectory(dirPath: string): Promise<void>;
  SaveTextFile(defaultName: string, content: string): Promise<boolean>;
  LoadUiPrefs(): Promise<UiPrefs>;
  SaveUiPrefs(prefs: UiPrefs): Promise<void>;
  SetEditorDirty(dirty: boolean): Promise<void>;
  ToggleWindowMaximize(): Promise<void>;
}

interface WailsRuntime {
  EventsOn(eventName: string, callback: (...data: unknown[]) => void): () => void;
  WindowToggleMaximise?: () => void;
}

declare global {
  interface Window {
    go?: { main?: { App?: WailsAppBinding } };
    runtime?: WailsRuntime;
  }
}

export class ProtocolError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message || `引擎错误（${code}）`);
    this.code = code || 'internal_error';
  }
}

function getApp(): WailsAppBinding {
  const binding = window.go?.main?.App;
  if (!binding) {
    throw new ProtocolError('disconnected', 'Wails 桥接尚未就绪。');
  }
  return binding;
}

function parseResponse<T>(resp: CallResponse): T {
  if (resp.error) {
    throw new ProtocolError(resp.error.code, resp.error.message);
  }
  if (!resp.result) {
    return undefined as T;
  }
  return JSON.parse(resp.result) as T;
}

export function closeQuick() { return getApp().CloseQuick(); }

export async function engineHello(): Promise<HelloResult> {
  return parseResponse<HelloResult>(await getApp().EngineHello());
}

export async function restartEngine(): Promise<HelloResult> {
  return parseResponse<HelloResult>(await getApp().RestartEngine());
}

export async function engineCall<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
  const payload = params ? JSON.stringify(params) : '';
  const resp = await getApp().EngineCall(method, payload);
  return parseResponse<T>(resp);
}

export async function pickDirectory(): Promise<string> {
  return getApp().PickDirectory();
}

export async function openExternalUrl(url: string): Promise<void> {
  return getApp().OpenExternalURL(url);
}

export async function openProjectFile(projectPath: string, relPath: string): Promise<void> {
  return getApp().OpenProjectFile(projectPath, relPath);
}

export async function revealProjectFile(projectPath: string, relPath: string): Promise<void> {
  return getApp().RevealProjectFile(projectPath, relPath);
}

export async function revealDirectory(dirPath: string): Promise<void> {
  return getApp().RevealDirectory(dirPath);
}

export async function saveTextFile(defaultName: string, content: string): Promise<boolean> {
  return getApp().SaveTextFile(defaultName, content);
}

export async function setEditorDirty(dirty: boolean): Promise<void> {
  return getApp().SetEditorDirty(dirty);
}

/** 切换窗口铺满/还原（双击顶栏空白区域触发，自动忽略按钮与输入框上的双击）。 */
export function handleTitlebarDoubleClick(e: ReactMouseEvent): void {
  const target = e.target as HTMLElement | null;
  if (target?.closest('button, a, input, select, textarea, [role="button"]')) return;
  if (window.runtime?.WindowToggleMaximise) {
    window.runtime.WindowToggleMaximise();
    return;
  }
  void window.go?.main?.App?.ToggleWindowMaximize?.();
}

export async function loadUiPrefs(): Promise<UiPrefs> {
  try {
    const res = await getApp().LoadUiPrefs();
    return {
      theme: res.theme === 'light' || res.theme === 'dark' ? res.theme : 'system',
      fontSize: res.fontSize || 13,
      codeFontSize: res.codeFontSize || 12,
      readingWidth: res.readingWidth || 780,
      sendKey: res.sendKey === 'mod-enter' ? 'mod-enter' : 'enter',
      expandToolSteps: Boolean(res.expandToolSteps),
      fullAccess: Boolean(res.fullAccess),
      reasoningEffort: (res.reasoningEffort || '') as UiPrefs['reasoningEffort'],
    };
  } catch {
    return {
      theme: 'system',
      fontSize: 13,
      codeFontSize: 12,
      readingWidth: 780,
      sendKey: 'enter',
      expandToolSteps: false,
      fullAccess: false,
      reasoningEffort: '',
    };
  }
}

export async function saveUiPrefs(prefs: UiPrefs): Promise<void> {
  try {
    await getApp().SaveUiPrefs(prefs);
  } catch {
    // 忽略非关键偏好保存失败
  }
}

export interface EngineEventHandlers {
  onConnected: (hello: HelloResult) => void;
  onDisconnected: (reason: string) => void;
  onEvent: (event: TaskEvent) => void;
  onSubscriptionError: (taskId: string, error: EngineError) => void;
}

export function subscribeEngineEvents(handlers: EngineEventHandlers): () => void {
  const rt = window.runtime;
  if (!rt) return () => {};
  const unsubs = [
    rt.EventsOn('engine:connected', (raw: unknown) => {
      if (typeof raw === 'string' && raw) {
        try {
          handlers.onConnected(JSON.parse(raw) as HelloResult);
        } catch {
          // ignore malformed payload
        }
      }
    }),
    rt.EventsOn('engine:disconnected', (reason: unknown) => {
      handlers.onDisconnected(typeof reason === 'string' ? reason : '引擎连接已断开。');
    }),
    rt.EventsOn('engine:event', (raw: unknown) => {
      if (typeof raw === 'string' && raw) {
        try {
          handlers.onEvent(JSON.parse(raw) as TaskEvent);
        } catch {
          // ignore malformed payload
        }
      }
    }),
    rt.EventsOn('engine:subscription_error', (raw: unknown) => {
      if (raw && typeof raw === 'object') {
        const obj = raw as { taskId?: string; error?: string };
        try {
          const err = obj.error ? (JSON.parse(obj.error) as EngineError) : { code: 'internal_error', message: '订阅中断' };
          handlers.onSubscriptionError(obj.taskId || '', err);
        } catch {
          handlers.onSubscriptionError(obj.taskId || '', { code: 'internal_error', message: '订阅中断' });
        }
      }
    }),
  ];
  return () => {
    for (const off of unsubs) off();
  };
}
