import { useCallback, type RefObject } from 'react';
import { saveUiPrefs } from '../bridge';
import type { UiPrefs, ReasoningTier } from '../types';

export function useSettings(
  uiPrefsRef: RefObject<UiPrefs>,
  setUiPrefs: (value: UiPrefs) => void,
  setReasoningOverride: (value: ReasoningTier) => void,
  applyPrefsToDocument: (value: UiPrefs) => void,
) {
  const updateUiPrefs = useCallback((next: UiPrefs) => {
    setUiPrefs(next);
    applyPrefsToDocument(next);
    void saveUiPrefs(next);
  }, []);

  const selectReasoningOverride = useCallback((tier: ReasoningTier) => {
    setReasoningOverride(tier);
    const next: UiPrefs = { ...uiPrefsRef.current, reasoningEffort: tier };
    setUiPrefs(next);
    void saveUiPrefs(next);
  }, []);

  return { updateUiPrefs, selectReasoningOverride };
}
