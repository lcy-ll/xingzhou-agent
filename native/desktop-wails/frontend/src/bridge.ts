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
  Notify?(title: string, body: string): Promise<void>;
  SetDockBadge?(count: number): Promise<void>;
  ReadProjectText?(projectPath: string, relPath: string): Promise<string>;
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

/** 封装引擎协议错误，携带机器可读错误码与中文错误提示。 */
export class ProtocolError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message || `引擎错误（${code}）`);
    this.code = code || 'internal_error';
  }
}

/** 获取 Wails 注入到 window 的 Go App 绑定对象。 */
function getApp(): WailsAppBinding {
  const binding = window.go?.main?.App;
  if (!binding) {
    throw new ProtocolError('disconnected', 'Wails 桥接尚未就绪。');
  }
  return binding;
}

/** 解析 Go 侧透传的协议响应，存在错误时抛出 ProtocolError。 */
function parseResponse<T>(resp: CallResponse): T {
  if (resp.error) {
    throw new ProtocolError(resp.error.code, resp.error.message);
  }
  if (!resp.result) {
    return undefined as T;
  }
  return JSON.parse(resp.result) as T;
}

/** 通知原生外壳退出快问模式并恢复主窗口原状。 */
export function closeQuick() { return getApp().CloseQuick(); }

/** 获取当前 Go 引擎握手信息（若未启动则自动拉起）。 */
export async function engineHello(): Promise<HelloResult> {
  return parseResponse<HelloResult>(await getApp().EngineHello());
}

/** 重启底层 Go 引擎并重新完成协议握手。 */
export async function restartEngine(): Promise<HelloResult> {
  return parseResponse<HelloResult>(await getApp().RestartEngine());
}

/** 调用任意 v1 引擎协议方法并反序列化 JSON 结果。 */
export async function engineCall<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
  const payload = params ? JSON.stringify(params) : '';
  const resp = await getApp().EngineCall(method, payload);
  return parseResponse<T>(resp);
}

/** 调起系统原生目录选择框，返回选中的项目目录路径。 */
export async function pickDirectory(): Promise<string> {
  return getApp().PickDirectory();
}

/** 用系统默认浏览器打开 http/https 外部链接。 */
export async function openExternalUrl(url: string): Promise<void> {
  return getApp().OpenExternalURL(url);
}

/** 用系统默认应用打开项目内的指定文件。 */
export async function openProjectFile(projectPath: string, relPath: string): Promise<void> {
  return getApp().OpenProjectFile(projectPath, relPath);
}

/** 在系统文件管理器（Finder）中定位并选中项目内文件。 */
export async function revealProjectFile(projectPath: string, relPath: string): Promise<void> {
  return getApp().RevealProjectFile(projectPath, relPath);
}

/** 在系统文件管理器（Finder）中打开指定目录。 */
export async function revealDirectory(dirPath: string): Promise<void> {
  return getApp().RevealDirectory(dirPath);
}

/** 调起系统保存对话框并将文本内容写入用户选择的文件。 */
export async function saveTextFile(defaultName: string, content: string): Promise<boolean> {
  return getApp().SaveTextFile(defaultName, content);
}

/** 同步编辑器未保存状态给原生外壳，用于关闭窗口前拦截确认。 */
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

/** 读取本地界面外观与操作偏好，失败时回退默认配置。 */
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
      notifications: res.notifications !== false,
      reasoningEffort: (res.reasoningEffort || '') as UiPrefs['reasoningEffort'],
      lastChatId: res.lastChatId || '',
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
      notifications: true,
      reasoningEffort: '',
      lastChatId: '',
    };
  }
}

/** 将界面外观与操作偏好保存至本地资料目录。 */
export async function saveUiPrefs(prefs: UiPrefs): Promise<void> {
  try {
    await getApp().SaveUiPrefs(prefs);
  } catch {
    // 忽略非关键偏好保存失败
  }
}

/** Go 引擎推送事件的回调集合。 */
export interface EngineEventHandlers {
  onConnected: (hello: HelloResult) => void;
  onDisconnected: (reason: string) => void;
  onEvent: (event: TaskEvent) => void;
  onSubscriptionError: (taskId: string, error: EngineError) => void;
}

/** 订阅 Wails 运行时转发的引擎连接、断开、任务事件与订阅错误，返回取消订阅函数。 */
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


/** 请求原生壳发送系统通知（应用在后台时由 macOS 通知中心展示）。 */
export async function notifyNative(title: string, body: string): Promise<void> {
  try {
    const app = window.go?.main?.App;
    if (app?.Notify) await app.Notify(title, body);
  } catch {
    // 通知失败不影响主流程
  }
}

/** 更新 Dock 角标数字；0 表示清除。 */
export async function setDockBadge(count: number): Promise<void> {
  try {
    const app = window.go?.main?.App;
    if (app?.SetDockBadge) await app.SetDockBadge(Math.max(0, Math.round(count)));
  } catch {
    // 角标失败不影响主流程
  }
}

/** 读取项目内文本文件供产物/文件预览；超限或二进制由原生壳返回错误。 */
export async function readProjectText(projectPath: string, relPath: string): Promise<string> {
  const app = getApp();
  if (!app.ReadProjectText) throw new ProtocolError('unsupported', '当前桌面壳不支持文本预览。');
  return app.ReadProjectText(projectPath, relPath);
}
