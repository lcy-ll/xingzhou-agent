/** 主题解析、持久化缓存与应用：支持跟随系统、浅色、深色并向终端等子视图广播切换事件。 */

import type { ThemeMode } from './types';

export type ResolvedTheme = 'light' | 'dark';

export const THEME_CACHE_KEY = 'xingzhou.ui.theme';
const THEME_EVENT_NAME = 'xingzhou:theme-change';

export function getSystemTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'dark';
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function resolveTheme(mode: ThemeMode): ResolvedTheme {
  if (mode === 'light' || mode === 'dark') return mode;
  return getSystemTheme();
}

export function getCurrentResolvedTheme(): ResolvedTheme {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.dataset.theme;
    if (attr === 'light' || attr === 'dark') return attr;
  }
  return getSystemTheme();
}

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

export function subscribeResolvedTheme(listener: (resolved: ResolvedTheme) => void): () => void {
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ resolved?: ResolvedTheme }>).detail;
    listener(detail?.resolved || getCurrentResolvedTheme());
  };
  window.addEventListener(THEME_EVENT_NAME, handler);
  return () => window.removeEventListener(THEME_EVENT_NAME, handler);
}
