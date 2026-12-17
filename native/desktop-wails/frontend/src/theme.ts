/** 主题解析、持久化缓存与应用：支持跟随系统、浅色、深色并向终端等子视图广播切换事件。 */

import type { ThemeMode } from './types';

/** 解析后的实际生效主题（浅色或深色）。 */
export type ResolvedTheme = 'light' | 'dark';

/** 主题偏好在 localStorage 中的缓存键名。 */
export const THEME_CACHE_KEY = 'xingzhou.ui.theme';
const THEME_EVENT_NAME = 'xingzhou:theme-change';

/** 检测当前操作系统是否处于深色外观模式。 */
export function getSystemTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'dark';
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** 将主题模式（含 system）解析为最终生效的浅色或深色主题。 */
export function resolveTheme(mode: ThemeMode): ResolvedTheme {
  if (mode === 'light' || mode === 'dark') return mode;
  return getSystemTheme();
}

/** 读取当前文档根元素上已应用的主题，未设置时回退到系统主题。 */
export function getCurrentResolvedTheme(): ResolvedTheme {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.dataset.theme;
    if (attr === 'light' || attr === 'dark') return attr;
  }
  return getSystemTheme();
}

/** 将主题模式写入文档属性与本地缓存，并派发全局主题变更事件。 */
export function applyThemeMode(mode: ThemeMode): ResolvedTheme {
  const resolved = resolveTheme(mode);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.dataset.theme = resolved;
    root.dataset.themeMode = mode;
    root.style.colorScheme = resolved;
  }
  try {
    window.localStorage.setItem(THEME_CACHE_KEY, mode);
  } catch {
    // 忽略受限存储错误
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<{ mode: ThemeMode; resolved: ResolvedTheme }>(THEME_EVENT_NAME, {
      detail: { mode, resolved },
    }));
  }
  return resolved;
}

/** 订阅全局主题切换事件，返回取消订阅函数。 */
export function subscribeResolvedTheme(listener: (resolved: ResolvedTheme) => void): () => void {
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ resolved?: ResolvedTheme }>).detail;
    listener(detail?.resolved || getCurrentResolvedTheme());
  };
  window.addEventListener(THEME_EVENT_NAME, handler);
  return () => window.removeEventListener(THEME_EVENT_NAME, handler);
}
