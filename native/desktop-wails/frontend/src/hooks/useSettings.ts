/** 界面偏好与推理强度设置 Hook：同步更新 React 状态、文档样式及本地偏好文件。 */

import { useCallback, type RefObject } from 'react';
import { saveUiPrefs } from '../bridge';
import type { UiPrefs, ReasoningTier } from '../types';

/** 提供更新界面外观偏好与单独切换推理强度档位的回调。 */
export function useSettings(
  uiPrefsRef: RefObject<UiPrefs>,
  setUiPrefs: (value: UiPrefs) => void,
  setReasoningOverride: (value: ReasoningTier) => void,
  applyPrefsToDocument: (value: UiPrefs) => void,
) {
  /** 更新完整界面偏好，立即应用 CSS 变量与主题并持久化到磁盘。 */
  const updateUiPrefs = useCallback((next: UiPrefs) => {
    setUiPrefs(next);
    applyPrefsToDocument(next);
    void saveUiPrefs(next);
  }, []);

  /** 更新当前选中的推理强度档位并同步写入本地界面偏好。 */
  const selectReasoningOverride = useCallback((tier: ReasoningTier) => {
    setReasoningOverride(tier);
    const next: UiPrefs = { ...uiPrefsRef.current, reasoningEffort: tier };
    setUiPrefs(next);
    void saveUiPrefs(next);
  }, []);

  return { updateUiPrefs, selectReasoningOverride };
}
