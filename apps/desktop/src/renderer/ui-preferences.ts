import type { ContextBudgetPreset } from '../shared/desktop';

export type UiFontSize = 12 | 13 | 14 | 15;
export type CodeFontSize = 11 | 12 | 13 | 14;
export type ReadingWidth = 'compact' | 'standard' | 'wide';
export type SendKey = 'enter' | 'mod-enter';

export interface UiPreferences {
  uiFontSize: UiFontSize;
  codeFontSize: CodeFontSize;
  readingWidth: ReadingWidth;
  sendKey: SendKey;
  expandToolSteps: boolean;
  contextPreset: ContextBudgetPreset;
}

export const defaultUiPreferences: UiPreferences = {
  uiFontSize: 13,
  codeFontSize: 12,
  readingWidth: 'standard',
  sendKey: 'enter',
  expandToolSteps: false,
  contextPreset: 'default',
};

const storageKey = 'xingzhou:ui-preferences:v1';
const readingWidthPixels: Record<ReadingWidth, string> = {
  compact: '680px',
  standard: '780px',
  wide: '980px',
};

function validUiFontSize(value: unknown): UiFontSize {
  return value === 12 || value === 13 || value === 14 || value === 15 ? value : defaultUiPreferences.uiFontSize;
}

function validCodeFontSize(value: unknown): CodeFontSize {
  return value === 11 || value === 12 || value === 13 || value === 14 ? value : defaultUiPreferences.codeFontSize;
}

function validReadingWidth(value: unknown): ReadingWidth {
  return value === 'compact' || value === 'standard' || value === 'wide' ? value : defaultUiPreferences.readingWidth;
}

function validSendKey(value: unknown): SendKey {
  return value === 'enter' || value === 'mod-enter' ? value : defaultUiPreferences.sendKey;
}

function validContextPreset(value: unknown): ContextBudgetPreset {
  return value === 'compact' || value === 'default' || value === 'extended' ? value : defaultUiPreferences.contextPreset;
}

export function loadUiPreferences(): UiPreferences {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return { ...defaultUiPreferences };
    const parsed = JSON.parse(raw) as Partial<UiPreferences> | null;
    if (!parsed || typeof parsed !== 'object') return { ...defaultUiPreferences };
    return {
      uiFontSize: validUiFontSize(parsed.uiFontSize),
      codeFontSize: validCodeFontSize(parsed.codeFontSize),
      readingWidth: validReadingWidth(parsed.readingWidth),
      sendKey: validSendKey(parsed.sendKey),
      expandToolSteps: typeof parsed.expandToolSteps === 'boolean'
        ? parsed.expandToolSteps
        : defaultUiPreferences.expandToolSteps,
      contextPreset: validContextPreset(parsed.contextPreset),
    };
  } catch {
    return { ...defaultUiPreferences };
  }
}

export function saveUiPreferences(prefs: UiPreferences): void {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(prefs));
  } catch {
    // 忽略受限环境下的存储写入失败
  }
}

export function applyUiPreferences(prefs: UiPreferences): void {
  const root = document.documentElement;
  root.style.setProperty('--ui-font-size', `${prefs.uiFontSize}px`);
  root.style.setProperty('--code-font-size', `${prefs.codeFontSize}px`);
  root.style.setProperty('--reading-width-pref', readingWidthPixels[prefs.readingWidth]);
}
