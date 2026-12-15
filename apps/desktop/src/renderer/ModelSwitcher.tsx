import { useEffect, useMemo, useRef, useState } from 'react';
import {
  defaultModelBaseUrl,
  defaultReasoningEffortLevels,
  type DesktopSettings,
  type ModelSettingsStatus,
  type ProviderModelConfig,
} from '../shared/desktop';
import { errorText } from './format';
import { formatTokenCount } from './ModelSettingsDialog';

export function ModelSwitcher({ settings, disabled, onChange, onOpenSettings }: {
  settings: DesktopSettings;
  disabled: boolean;
  onChange: (next: ModelSettingsStatus) => void;
  onOpenSettings: () => void;
}) {
  const { model, modelIssue, providers, activeProviderId } = settings;
  const container = useRef<HTMLDivElement>(null);
  const requestId = useRef(0);
  const [open, setOpen] = useState(false);
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [loadedKey, setLoadedKey] = useState('');
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [error, setError] = useState('');

  const connectionKey = `${model.source}|${activeProviderId ?? ''}|${model.baseUrl}|${model.hasApiKey ? '1' : '0'}|${modelIssue ?? ''}`;
  const configured = !modelIssue && model.hasApiKey;

  const activeProvider = useMemo(
    () => providers.find(item => item.id === activeProviderId) ?? providers.find(item => item.active),
    [providers, activeProviderId],
  );

  const savedModels = activeProvider?.models ?? [];

  const mergedModels = useMemo<ProviderModelConfig[]>(() => {
    const byId = new Map<string, ProviderModelConfig>();
    for (const item of savedModels) byId.set(item.id, item);
    for (const id of fetchedModels) {
      if (!byId.has(id)) byId.set(id, { id });
    }
    if (configured && model.name && !byId.has(model.name)) {
      byId.set(model.name, { id: model.name });
    }
    return [...byId.values()];
  }, [savedModels, fetchedModels, configured, model.name]);

  const activeModelConfig = useMemo(
    () => mergedModels.find(item => item.id === model.name),
    [mergedModels, model.name],
  );

  const activeReasoningLevels = activeModelConfig?.reasoningEnabled
    ? (activeModelConfig.reasoningLevels?.length ? activeModelConfig.reasoningLevels : defaultReasoningEffortLevels)
    : [];

  const activeReasoningLabel = useMemo(() => {
    if (!activeModelConfig?.reasoningEnabled) return '';
    const effort = activeModelConfig.reasoningEffort ?? '';
    if (!effort) return '';
    const found = activeReasoningLevels.find(level => level.value === effort);
    return found?.label || effort;
  }, [activeModelConfig, activeReasoningLevels]);

  useEffect(() => {
    setFetchedModels([]);
    setLoadedKey('');
    setFilter('');
    setError('');
    if (!configured) setOpen(false);
  }, [connectionKey, configured]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: MouseEvent) {
      if (!container.current?.contains(event.target as Node | null)) setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false);
    }
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  async function loadModels(targetBaseUrl = model.baseUrl, targetProviderId = activeProviderId, key = connectionKey) {
    const id = ++requestId.current;
    setLoading(true);
    setError('');
    try {
      const baseUrl = targetBaseUrl === defaultModelBaseUrl ? '' : targetBaseUrl;
      const { models: fetched } = await window.desktopTasks.listModels({
        baseUrl,
        ...(targetProviderId ? { providerId: targetProviderId } : {}),
      });
      if (requestId.current !== id) return;
      setFetchedModels(fetched);
      setLoadedKey(key);
    } catch (caught) {
      if (requestId.current !== id) return;
      setFetchedModels([]);
      setError(errorText(caught));
    } finally {
      if (requestId.current === id) setLoading(false);
    }
  }

  function toggle() {
    if (disabled) return;
    if (!configured) {
      onOpenSettings();
      return;
    }
    const nextOpen = !open;
    setOpen(nextOpen);
    // 只有尚未保存多模型列表且本次还没拉取过时才自动请求 /models；已配置的列表立即可用，也可点「刷新」补充拉取。
    if (nextOpen && savedModels.length <= 1 && loadedKey !== connectionKey && !loading) {
      void loadModels();
    }
  }

  async function switchProvider(providerId: string) {
    if (selecting || providerId === activeProviderId) return;
    setSelecting(true);
    setError('');
    try {
      const next = await window.desktopTasks.activateModelProvider({ id: providerId });
      onChange(next);
      const nextProvider = next.providers.find(item => item.id === providerId);
      const nextKey = `${next.model.source}|${next.activeProviderId ?? ''}|${next.model.baseUrl}|${next.model.hasApiKey ? '1' : '0'}|${next.modelIssue ?? ''}`;
      if (!nextProvider || nextProvider.models.length <= 1) {
        void loadModels(next.model.baseUrl, next.activeProviderId, nextKey);
      }
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setSelecting(false);
    }
  }

  async function choose(nextName: string) {
    if (selecting) return;
    if (nextName === model.name) {
      setOpen(false);
      return;
    }
    setSelecting(true);
    setError('');
    try {
      const next = await window.desktopTasks.selectModel({ name: nextName });
      onChange(next);
      setOpen(false);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setSelecting(false);
    }
  }

  async function chooseReasoning(effort: string) {
    if (selecting || !configured) return;
    setSelecting(true);
    setError('');
    try {
      const next = await window.desktopTasks.selectModel({ name: model.name, reasoningEffort: effort });
      onChange(next);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setSelecting(false);
    }
  }

  const filteredModels = useMemo(() => {
    const keyword = filter.trim().toLowerCase();
    if (!keyword) return mergedModels;
    return mergedModels.filter(item =>
      item.id.toLowerCase().includes(keyword) || (item.displayName?.toLowerCase().includes(keyword) ?? false));
  }, [mergedModels, filter]);

  const triggerLabel = configured
    ? (activeModelConfig?.displayName || model.name)
    : '选择模型';

  return <div className="model-switcher" ref={container}>
    <button type="button" className={`model-switcher-trigger ${!configured ? 'warn' : ''}`}
      aria-haspopup="listbox" aria-expanded={open} disabled={disabled}
      title={configured ? `当前模型：${model.name}${activeReasoningLabel ? ` · 推理 ${activeReasoningLabel}` : ''}（点击切换）` : '尚未配置模型，点击打开设置'}
      onClick={toggle}>
      <svg className="ico" viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor"
        strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M10 2.8l6.2 3.6v7.2L10 17.2l-6.2-3.6V6.4z" />
        <path d="M10 10l6.2-3.6M10 10v7.2M10 10L3.8 6.4" />
      </svg>
      <span className="model-switcher-name">{triggerLabel}</span>
      {activeReasoningLabel && <small className="model-switcher-effort">{activeReasoningLabel}</small>}
      <svg className="ico chevron" viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor"
        strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M6 12l4-4 4 4" />
      </svg>
    </button>

    {open && <div className="model-switcher-popover" role="dialog" aria-label="选择模型">
      <div className="model-switcher-head">
        <span>选择模型{mergedModels.length > 0 ? `（${mergedModels.length}）` : ''}</span>
        <div className="model-switcher-actions">
          <button type="button" className="ghost" disabled={loading || selecting}
            onClick={() => { void loadModels(); }}>{loading ? '拉取中…' : '刷新'}</button>
          <button type="button" className="ghost" disabled={selecting}
            onClick={() => { setOpen(false); onOpenSettings(); }}>设置</button>
        </div>
      </div>

      {providers.length > 1 && <div className="model-switcher-providers" role="group" aria-label="切换模型提供商">
        {providers.map(provider => <button key={provider.id} type="button"
          className={`provider-chip ${provider.active ? 'selected' : ''}`}
          aria-pressed={provider.active} disabled={selecting}
          onClick={() => { void switchProvider(provider.id); }}>
          {provider.label}
        </button>)}
      </div>}

      {activeModelConfig?.reasoningEnabled && activeReasoningLevels.length > 0 && (
        <div className="model-switcher-reasoning" role="group" aria-label="切换推理等级">
          <span>推理</span>
          <div className="model-switcher-reasoning-chips">
            {activeReasoningLevels.map((level, index) => {
              const selected = (activeModelConfig.reasoningEffort ?? '') === level.value;
              return <button key={`${level.label}-${index}`} type="button"
                className={`provider-chip ${selected ? 'selected' : ''}`}
                aria-pressed={selected} disabled={selecting}
                onClick={() => { void chooseReasoning(level.value); }}>
                {level.label}
              </button>;
            })}
          </div>
        </div>
      )}

      {mergedModels.length > 6 && <input className="model-switcher-filter" type="search" value={filter} autoFocus
        aria-label="搜索模型" placeholder="搜索模型…" disabled={selecting}
        onChange={event => setFilter(event.target.value)} />}

      <div className="model-switcher-body">
        {loading && mergedModels.length === 0 ? <p className="model-switcher-empty">正在拉取模型列表…</p>
          : error && mergedModels.length === 0 ? <div className="model-switcher-state">
            <p className="model-error">{error}</p>
            <button type="button" className="ghost" disabled={loading} onClick={() => { void loadModels(); }}>重试</button>
          </div>
            : mergedModels.length === 0 ? <div className="model-switcher-state">
              <p className="model-switcher-empty">接口未返回模型列表。</p>
              <button type="button" className="ghost" onClick={() => { setOpen(false); onOpenSettings(); }}>打开设置手动填写</button>
            </div>
              : <div className="model-switcher-list" role="listbox" aria-label="可用模型">
                {error && <p className="model-error model-switcher-inline-error">{error}</p>}
                {filteredModels.length > 0 ? filteredModels.map(item => {
                  const ctxBadge = formatTokenCount(item.contextWindow);
                  return <button key={item.id} type="button"
                    className={`model-switcher-option ${item.id === model.name ? 'selected' : ''}`}
                    aria-pressed={item.id === model.name} disabled={selecting}
                    title={item.displayName ? `${item.displayName} (${item.id})` : item.id}
                    onClick={() => { void choose(item.id); }}>
                    <span className="model-switcher-option-main">
                      <span>{item.displayName || item.id}</span>
                      {item.displayName && item.displayName !== item.id && <small>{item.id}</small>}
                    </span>
                    <span className="model-switcher-option-meta">
                      {ctxBadge && <em>{ctxBadge}</em>}
                      {item.id === model.name && <i aria-hidden="true">✓</i>}
                    </span>
                  </button>;
                }) : <p className="model-switcher-empty">没有匹配的模型。</p>}
              </div>}
      </div>
    </div>}
  </div>;
}
