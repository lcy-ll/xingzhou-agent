import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  defaultModelBaseUrl,
  defaultReasoningEffortLevels,
  modelFieldLimits,
  type DesktopSettings,
  type ModelProviderSummary,
  type ModelSettingsStatus,
  type ProviderModelConfig,
  type ReasoningEffortLevel,
} from '../shared/desktop';
import { errorText } from './format';
import {
  defaultUiPreferences,
  type CodeFontSize,
  type ReadingWidth,
  type SendKey,
  type UiFontSize,
  type UiPreferences,
} from './ui-preferences';

export type SettingsTab = 'general' | 'model' | 'runtime';

type ModelItemDraft = {
  key: string;
  id: string;
  displayName: string;
  contextWindowText: string;
  maxOutputText: string;
  reasoningEnabled: boolean;
  reasoningEffort: string;
  reasoningLevels: ReasoningEffortLevel[];
};

type ProviderDraft = {
  id?: string;
  label: string;
  baseUrl: string;
  name: string;
  keepKey: boolean;
  apiKey: string;
  keyEdited: boolean;
  models: ModelItemDraft[];
};

const maskedKeySentinel = '•'.repeat(36);

let draftKeySeq = 1;
const nextDraftKey = () => `m_${draftKeySeq++}`;

export function formatTokenCount(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '';
  if (value % 1_000_000 === 0) return `${value / 1_000_000}M`;
  if (value % 1_000 === 0) return `${value / 1_000}K`;
  if (value % 1_048_576 === 0) return `${value / 1_048_576}M`;
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(2))}M`;
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}K`;
  return String(value);
}

function parseTokenCount(raw: string, min: number, max: number, label: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(trimmed);
  if (!match) throw new Error(`${label}格式无效，请输入数字或如 128K、1M。`);
  const base = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  const multiplier = unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1;
  const value = Math.round(base * multiplier);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label}需在 ${formatTokenCount(min)} 到 ${formatTokenCount(max)} 之间。`);
  }
  return value;
}

function toModelItemDraft(config: ProviderModelConfig): ModelItemDraft {
  const levels = config.reasoningLevels?.length
    ? config.reasoningLevels.map(level => ({ ...level }))
    : defaultReasoningEffortLevels.map(level => ({ ...level }));
  return {
    key: nextDraftKey(),
    id: config.id,
    displayName: config.displayName ?? '',
    contextWindowText: formatTokenCount(config.contextWindow),
    maxOutputText: formatTokenCount(config.maxOutputTokens),
    reasoningEnabled: config.reasoningEnabled === true,
    reasoningEffort: config.reasoningEffort ?? '',
    reasoningLevels: levels,
  };
}

const providerPresets: Array<{ title: string; label: string; baseUrl: string }> = [
  { title: 'OpenAI', label: 'OpenAI', baseUrl: defaultModelBaseUrl },
  { title: 'DeepSeek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
  { title: '本机', label: '本机', baseUrl: 'http://127.0.0.1:11434/v1' },
  { title: '自定义', label: '', baseUrl: '' },
];

const uiFontOptions: Array<{ value: UiFontSize; label: string }> = [
  { value: 12, label: '小' },
  { value: 13, label: '标准' },
  { value: 14, label: '大' },
  { value: 15, label: '特大' },
];

const codeFontOptions: Array<{ value: CodeFontSize; label: string }> = [
  { value: 11, label: '小' },
  { value: 12, label: '标准' },
  { value: 13, label: '大' },
  { value: 14, label: '特大' },
];

const readingWidthOptions: Array<{ value: ReadingWidth; label: string }> = [
  { value: 'compact', label: '紧凑' },
  { value: 'standard', label: '标准' },
  { value: 'wide', label: '宽屏' },
];

const sendKeyOptions: Array<{ value: SendKey; label: string }> = [
  { value: 'enter', label: 'Enter 发送' },
  { value: 'mod-enter', label: '⌘ / Ctrl + Enter' },
];

export function ModelSettingsDialog({
  settings,
  initialTab,
  preferences,
  onPreferencesChange,
  onChange,
  close,
}: {
  settings: DesktopSettings;
  initialTab?: SettingsTab;
  preferences: UiPreferences;
  onPreferencesChange: (next: UiPreferences) => void;
  onChange: (next: ModelSettingsStatus) => void;
  close: () => void;
}) {
  const { model, modelIssue, providers } = settings;
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<SettingsTab>(initialTab ?? (modelIssue ? 'model' : 'general'));
  const [draft, setDraft] = useState<ProviderDraft | null>(null);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [idPickerKey, setIdPickerKey] = useState<string | null>(null);
  const [remoteModels, setRemoteModels] = useState<string[]>([]);
  const [remoteLoadedKey, setRemoteLoadedKey] = useState('');
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteError, setRemoteError] = useState('');
  const remoteRequestId = useRef(0);
  const [showKey, setShowKey] = useState(false);
  const [revealedKey, setRevealedKey] = useState('');
  const [revealingKey, setRevealingKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [modelFilter, setModelFilter] = useState('');
  const [fetching, setFetching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const disabled = busy || fetching || testing || revealingKey;

  const filteredModels = useMemo(() => {
    const items = draft?.models ?? [];
    const keyword = modelFilter.trim().toLowerCase();
    if (!keyword) return items;
    return items.filter(item =>
      item.id.toLowerCase().includes(keyword) || item.displayName.toLowerCase().includes(keyword));
  }, [draft?.models, modelFilter]);

  useEffect(() => { dialog.current?.showModal(); }, []);

  function updatePref<K extends keyof UiPreferences>(key: K, value: UiPreferences[K]) {
    onPreferencesChange({ ...preferences, [key]: value });
  }

  function resetRemoteCatalog() {
    remoteRequestId.current++;
    setIdPickerKey(null);
    setRemoteModels([]);
    setRemoteLoadedKey('');
    setRemoteLoading(false);
    setRemoteError('');
  }

  function remoteKeyFor(target: ProviderDraft) {
    return `${target.id ?? ''}|${target.baseUrl.trim()}|${target.keyEdited ? target.apiKey.trim() : 'saved'}`;
  }

  async function loadRemoteModels(target: ProviderDraft | null, force = false) {
    if (!target) return;
    const key = remoteKeyFor(target);
    if (!force && remoteLoadedKey === key && remoteModels.length > 0) return;
    const reqId = ++remoteRequestId.current;
    const submittedKey = target.keyEdited ? target.apiKey.trim() : '';
    setRemoteLoading(true);
    setRemoteError('');
    try {
      const { models: fetched } = await window.desktopTasks.listModels({
        baseUrl: target.baseUrl,
        ...(submittedKey !== '' ? { apiKey: submittedKey } : target.id ? { providerId: target.id } : {}),
      });
      if (remoteRequestId.current !== reqId) return;
      setRemoteModels(fetched);
      setRemoteLoadedKey(key);
    } catch (caught) {
      if (remoteRequestId.current !== reqId) return;
      setRemoteModels([]);
      setRemoteError(errorText(caught));
    } finally {
      if (remoteRequestId.current === reqId) setRemoteLoading(false);
    }
  }

  function startAdd() {
    setDraft({ label: '', baseUrl: '', name: '', keepKey: false, apiKey: '', keyEdited: false, models: [] });
    setExpandedKey(null);
    resetRemoteCatalog();
    setShowKey(false);
    setRevealedKey('');
    setModelFilter('');
    setError('');
    setNotice('');
    setDeletingId(null);
    setConfirmClear(false);
  }

  function startEdit(provider: ModelProviderSummary) {
    const existingModels = provider.models.length > 0
      ? provider.models.map(toModelItemDraft)
      : provider.name ? [toModelItemDraft({ id: provider.name })] : [];
    setDraft({
      id: provider.id,
      label: provider.label,
      baseUrl: provider.baseUrl === defaultModelBaseUrl ? '' : provider.baseUrl,
      name: provider.name,
      keepKey: provider.hasApiKey,
      apiKey: '',
      keyEdited: false,
      models: existingModels,
    });
    setExpandedKey(null);
    resetRemoteCatalog();
    setShowKey(false);
    setRevealedKey('');
    setModelFilter('');
    setError('');
    setNotice('');
    setDeletingId(null);
    setConfirmClear(false);
  }

  function cancelEdit() {
    setDraft(null);
    setExpandedKey(null);
    resetRemoteCatalog();
    setShowKey(false);
    setRevealedKey('');
    setModelFilter('');
    setError('');
    setNotice('');
  }

  async function toggleShowKey() {
    if (!draft || disabled) return;
    if (showKey) {
      setShowKey(false);
      if (!draft.keyEdited) setRevealedKey('');
      return;
    }
    if (draft.keepKey && !draft.keyEdited && draft.id && !revealedKey) {
      setRevealingKey(true);
      setError('');
      try {
        const { apiKey } = await window.desktopTasks.revealModelProviderKey({ id: draft.id });
        setRevealedKey(apiKey);
        setShowKey(true);
      } catch (caught) {
        setError(errorText(caught));
      } finally {
        setRevealingKey(false);
      }
      return;
    }
    setShowKey(true);
  }

  async function testConnection() {
    if (disabled || !draft) return;
    const submittedKey = draft.keyEdited ? draft.apiKey.trim() : '';
    setTesting(true);
    setError('');
    setNotice('');
    try {
      const result = await window.desktopTasks.testModelConnection({
        baseUrl: draft.baseUrl,
        ...(submittedKey !== '' ? { apiKey: submittedKey } : draft.id ? { providerId: draft.id } : {}),
        ...(draft.name.trim() ? { modelName: draft.name.trim() } : {}),
      });
      const countText = result.modelCount > 0 ? `，发现 ${result.modelCount} 个可用模型` : '';
      setNotice(`连接成功（${result.latencyMs} ms${countText}）。`);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setTesting(false);
    }
  }

  function updateModelItem(key: string, updater: (item: ModelItemDraft) => ModelItemDraft) {
    setDraft(current => {
      if (!current) return current;
      const before = current.models.find(item => item.key === key);
      const nextModels = current.models.map(item => item.key === key ? updater(item) : item);
      const after = nextModels.find(item => item.key === key);
      const nextName = before && after && current.name === before.id && after.id.trim()
        ? after.id : current.name;
      return { ...current, name: nextName, models: nextModels };
    });
  }

  function addCustomModel() {
    const created = toModelItemDraft({ id: '' });
    setDraft(current => current ? { ...current, models: [...current.models, created] } : current);
    setExpandedKey(created.key);
    setIdPickerKey(created.key);
    setModelFilter('');
    setError('');
    if (draft) void loadRemoteModels(draft);
  }

  function removeModelItem(key: string) {
    setDraft(current => {
      if (!current) return current;
      const target = current.models.find(item => item.key === key);
      const remaining = current.models.filter(item => item.key !== key);
      const nextName = target && current.name === target.id
        ? (remaining[0]?.id ?? '')
        : current.name;
      return { ...current, name: nextName, models: remaining };
    });
    if (expandedKey === key) setExpandedKey(null);
    if (idPickerKey === key) setIdPickerKey(null);
  }

  async function saveProvider(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || !draft) return;
    const apiKey = draft.keyEdited ? draft.apiKey : '';
    setError('');
    setNotice('');

    let serializedModels: ProviderModelConfig[] = [];
    try {
      const seenIds = new Set<string>();
      for (const item of draft.models) {
        const trimmedId = item.id.trim();
        if (!trimmedId) {
          setExpandedKey(item.key);
          throw new Error('模型列表中存在未填写模型 ID 的条目，请补全或删除该行。');
        }
        if (seenIds.has(trimmedId)) continue;
        seenIds.add(trimmedId);
        const contextWindow = parseTokenCount(item.contextWindowText, 1024, 10_000_000, `${trimmedId} 上下文窗口`);
        const maxOutputTokens = parseTokenCount(item.maxOutputText, 1, 1_000_000, `${trimmedId} 最大输出 token 数`);
        const levels = item.reasoningEnabled
          ? item.reasoningLevels
            .map(level => ({ label: level.label.trim(), value: level.value.trim() }))
            .filter(level => level.label.length > 0)
          : undefined;
        serializedModels.push({
          id: trimmedId,
          ...(item.displayName.trim() ? { displayName: item.displayName.trim() } : {}),
          ...(contextWindow !== null ? { contextWindow } : {}),
          ...(maxOutputTokens !== null ? { maxOutputTokens } : {}),
          ...(item.reasoningEnabled ? {
            reasoningEnabled: true,
            reasoningEffort: item.reasoningEffort.trim(),
            reasoningLevels: levels && levels.length > 0 ? levels : [...defaultReasoningEffortLevels],
          } : {}),
        });
      }
    } catch (caught) {
      setError(errorText(caught));
      return;
    }

    const activeName = draft.name.trim() || serializedModels[0]?.id || '';
    if (!activeName) {
      setError('请至少添加一个模型，或填写默认模型名称。');
      return;
    }
    if (!serializedModels.some(item => item.id === activeName)) {
      serializedModels = [{ id: activeName }, ...serializedModels];
    }

    setBusy(true);
    try {
      const next = await window.desktopTasks.saveModelProvider({
        ...(draft.id ? { id: draft.id } : {}),
        label: draft.label,
        name: activeName,
        baseUrl: draft.baseUrl,
        ...(!draft.keyEdited && draft.keepKey ? {} : { apiKey }),
        activate: true,
        models: serializedModels,
      });
      setRevealedKey('');
      setShowKey(false);
      onChange(next);
      close();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  }

  async function activateProvider(id: string) {
    if (disabled) return;
    setBusy(true);
    setError('');
    setNotice('');
    setDeletingId(null);
    setConfirmClear(false);
    try {
      const next = await window.desktopTasks.activateModelProvider({ id });
      onChange(next);
      setNotice('已切换当前使用的模型提供商。');
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  }

  async function deleteProvider(id: string) {
    if (disabled) return;
    setBusy(true);
    setError('');
    setNotice('');
    setDeletingId(null);
    setConfirmClear(false);
    try {
      const next = await window.desktopTasks.deleteModelProvider({ id });
      onChange(next);
      setNotice(next.providers.length === 0 ? '已删除模型提供商。演示模式仍可使用。' : '已删除模型提供商。');
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  }

  async function clearAll() {
    if (disabled) return;
    setBusy(true);
    setError('');
    setNotice('');
    setDeletingId(null);
    setConfirmClear(false);
    try {
      const next = await window.desktopTasks.clearModelSettings();
      setDraft(null);
      setExpandedKey(null);
      setModelFilter('');
      setNotice('已清除模型配置。演示模式仍可使用。');
      onChange(next);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  }

  async function fetchModels() {
    if (disabled || !draft) return;
    const apiKey = draft.keyEdited ? draft.apiKey.trim() : '';
    setFetching(true);
    setError('');
    setNotice('');
    try {
      const { models: fetched } = await window.desktopTasks.listModels({
        baseUrl: draft.baseUrl,
        ...(apiKey !== '' ? { apiKey } : draft.id ? { providerId: draft.id } : {}),
      });
      setRemoteModels(fetched);
      setRemoteLoadedKey(remoteKeyFor(draft));
      setRemoteError('');
      setModelFilter('');
      if (fetched.length === 0) {
        setNotice('接口未返回可用模型，可点击「＋ 添加模型」手动填写。');
      } else {
        setDraft(current => {
          if (!current) return current;
          const byId = new Map(current.models.filter(item => item.id.trim()).map(item => [item.id.trim(), item]));
          const merged: ModelItemDraft[] = [];
          for (const id of fetched) {
            merged.push(byId.get(id) ?? toModelItemDraft({ id }));
            byId.delete(id);
          }
          // 保留用户手工添加但接口未返回的模型条目
          for (const custom of byId.values()) merged.push(custom);
          return {
            ...current,
            name: current.name.trim() || fetched[0],
            models: merged,
          };
        });
        setNotice(`已拉取 ${fetched.length} 个模型，点击模型可设为默认，展开右侧箭头可设置上下文窗口与推理参数。`);
      }
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setFetching(false);
    }
  }

  return <dialog className="model-dialog settings-dialog" ref={dialog} aria-labelledby="settings-dialog-title"
    onCancel={event => { event.preventDefault(); if (!disabled) close(); }}>
    <div className="settings-layout">
      <aside className="settings-nav" aria-label="设置分组">
        <h2 id="settings-dialog-title">设置</h2>
        <div className="settings-nav-list" role="tablist" aria-orientation="vertical">
          <button type="button" role="tab" aria-selected={tab === 'general'}
            className={`settings-nav-item ${tab === 'general' ? 'chosen' : ''}`}
            disabled={disabled} onClick={() => { setTab('general'); setError(''); setNotice(''); }}>
            <svg className="ico" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor"
              strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="10" cy="10" r="2.6" />
              <path d="M10 3.2v1.6M10 15.2v1.6M3.2 10h1.6M15.2 10h1.6M5.2 5.2l1.1 1.1M13.7 13.7l1.1 1.1M14.8 5.2l-1.1 1.1M6.3 13.7l-1.1 1.1" />
            </svg>
            <span>常规</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'model'}
            className={`settings-nav-item ${tab === 'model' ? 'chosen' : ''}`}
            disabled={disabled} onClick={() => { setTab('model'); setError(''); setNotice(''); }}>
            <svg className="ico" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor"
              strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <ellipse cx="10" cy="5.5" rx="6" ry="2.5" />
              <path d="M4 5.5v4.5c0 1.38 2.69 2.5 6 2.5s6-1.12 6-2.5V5.5" />
              <path d="M4 10v4.5c0 1.38 2.69 2.5 6 2.5s6-1.12 6-2.5V10" />
            </svg>
            <span>模型</span>
            {modelIssue && <i className="nav-warn-dot" aria-hidden="true" />}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'runtime'}
            className={`settings-nav-item ${tab === 'runtime' ? 'chosen' : ''}`}
            disabled={disabled} onClick={() => { setTab('runtime'); setError(''); setNotice(''); }}>
            <svg className="ico" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor"
              strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 6l4 4-4 4M10.5 14H16" />
            </svg>
            <span>运行与命令</span>
          </button>
        </div>
      </aside>

      <section className="settings-content">
        <button type="button" className="icon settings-close" aria-label="关闭设置" title="关闭（Esc）"
          disabled={disabled} onClick={close}>
          <svg className="ico" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor"
            strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
            <path d="M5.5 5.5l9 9M14.5 5.5l-9 9" />
          </svg>
        </button>

        {tab === 'general' && <div className="settings-panel" role="tabpanel" aria-label="常规设置">
          <header className="settings-panel-head">
            <h3>常规</h3>
            <p>调整界面字号、阅读宽度与操作习惯，修改后立即生效。</p>
          </header>

          <div className="setting-cards">
            <div className="setting-card">
              <div className="setting-card-info">
                <strong>界面字号</strong>
                <span>正文、侧栏与对话框文字大小（当前 {preferences.uiFontSize}px）</span>
              </div>
              <div className="segmented" role="group" aria-label="界面字号">
                {uiFontOptions.map(option => <button key={option.value} type="button"
                  className={preferences.uiFontSize === option.value ? 'chosen' : ''}
                  aria-pressed={preferences.uiFontSize === option.value}
                  onClick={() => updatePref('uiFontSize', option.value)}>
                  {option.label}
                </button>)}
              </div>
            </div>

            <div className="setting-card">
              <div className="setting-card-info">
                <strong>代码与日志字号</strong>
                <span>差异对比与工具日志字号（当前 {preferences.codeFontSize}px）</span>
              </div>
              <div className="segmented" role="group" aria-label="代码与日志字号">
                {codeFontOptions.map(option => <button key={option.value} type="button"
                  className={preferences.codeFontSize === option.value ? 'chosen' : ''}
                  aria-pressed={preferences.codeFontSize === option.value}
                  onClick={() => updatePref('codeFontSize', option.value)}>
                  {option.label}
                </button>)}
              </div>
            </div>

            <div className="setting-card">
              <div className="setting-card-info">
                <strong>对话阅读宽度</strong>
                <span>控制对话流和输入框的最大列宽</span>
              </div>
              <div className="segmented" role="group" aria-label="对话阅读宽度">
                {readingWidthOptions.map(option => <button key={option.value} type="button"
                  className={preferences.readingWidth === option.value ? 'chosen' : ''}
                  aria-pressed={preferences.readingWidth === option.value}
                  onClick={() => updatePref('readingWidth', option.value)}>
                  {option.label}
                </button>)}
              </div>
            </div>

            <div className="setting-card">
              <div className="setting-card-info">
                <strong>发送快捷键</strong>
                <span>{preferences.sendKey === 'enter' ? 'Enter 直接发送，Shift + Enter 换行' : '⌘ / Ctrl + Enter 发送，Enter 换行'}</span>
              </div>
              <div className="segmented" role="group" aria-label="发送快捷键">
                {sendKeyOptions.map(option => <button key={option.value} type="button"
                  className={preferences.sendKey === option.value ? 'chosen' : ''}
                  aria-pressed={preferences.sendKey === option.value}
                  onClick={() => updatePref('sendKey', option.value)}>
                  {option.label}
                </button>)}
              </div>
            </div>

            <div className="setting-card">
              <div className="setting-card-info">
                <strong>默认展开工具过程</strong>
                <span>在对话流里自动展开每轮工具调用步骤，无需手动点击</span>
              </div>
              <button type="button" role="switch" aria-checked={preferences.expandToolSteps}
                className={`toggle-switch ${preferences.expandToolSteps ? 'on' : ''}`}
                onClick={() => updatePref('expandToolSteps', !preferences.expandToolSteps)}>
                <span />
              </button>
            </div>
          </div>

          <div className="settings-panel-foot">
            <button type="button" className="ghost" onClick={() => onPreferencesChange({ ...defaultUiPreferences })}>
              恢复默认设置
            </button>
          </div>
        </div>}

        {tab === 'model' && <div className="settings-panel" role="tabpanel" aria-label="模型设置">
          {draft === null ? <>
            <header className="settings-panel-head">
              <h3>模型</h3>
              <p>配置自定义模型提供商的接口地址、API 密钥与可用模型列表，即可在输入框下方随时切换使用。</p>
            </header>

            {modelIssue && <p className="model-message model-warn">{modelIssue}</p>}

            <div className="provider-cards">
              {model.source === 'environment' && providers.length === 0 && !modelIssue && <div className="provider-card active">
                <div className="provider-card-main">
                  <div className="provider-card-title">
                    <strong>启动环境配置</strong>
                    <span className="provider-tag">环境变量</span>
                    <i className="provider-dot active" aria-hidden="true" />
                    <span className="provider-active-text">已启用</span>
                  </div>
                  <span className="provider-card-meta">{model.baseUrl} · {model.name}</span>
                </div>
              </div>}

              {providers.map(provider => <div key={provider.id}
                className={`provider-card ${provider.active ? 'active' : ''}`}>
                <div className="provider-card-main">
                  <div className="provider-card-title">
                    <strong>{provider.label}</strong>
                    <span className="provider-tag">自定义</span>
                    {provider.models.length > 0 && <span className="provider-tag">{provider.models.length} 个模型</span>}
                    <i className={`provider-dot ${provider.active ? 'active' : ''}`} aria-hidden="true" />
                    {provider.active && <span className="provider-active-text">当前使用</span>}
                  </div>
                  <span className="provider-card-meta" title={`${provider.baseUrl} · ${provider.name}`}>
                    {provider.baseUrl} · {provider.name}
                  </span>
                </div>
                <div className="provider-card-actions">
                  {!provider.active && <button type="button" className="ghost" disabled={disabled}
                    onClick={() => { void activateProvider(provider.id); }}>启用</button>}
                  <button type="button" className="ghost" disabled={disabled}
                    onClick={() => startEdit(provider)}>编辑</button>
                  <button type="button" className="ghost danger" disabled={disabled}
                    onClick={() => {
                      if (deletingId === provider.id) void deleteProvider(provider.id);
                      else setDeletingId(provider.id);
                    }}>
                    {deletingId === provider.id ? '确认删除' : '删除'}
                  </button>
                </div>
              </div>)}

              <button type="button" className="provider-add-button" disabled={disabled} onClick={startAdd}>
                ＋ 添加模型提供商
              </button>
            </div>

            {confirmClear && <p className="model-message">清除全部配置后，新真实任务需要重新添加模型提供商。</p>}
            {notice && <p className="model-message" role="status">{notice}</p>}
            {error && <p className="model-message model-error" role="alert">{error}</p>}

            {(model.source !== 'none' && (providers.length > 0 || model.hasApiKey || !!model.name || !!modelIssue)) && (
              <div className="settings-panel-foot">
                <button type="button" className="ghost danger model-clear" disabled={disabled}
                  onClick={confirmClear ? () => { void clearAll(); } : () => setConfirmClear(true)}>
                  {confirmClear ? '确认清除全部' : '清除配置'}
                </button>
              </div>
            )}
          </> : <>
            <header className="settings-panel-head provider-edit-head">
              <div className="provider-edit-title">
                <button type="button" className="ghost back-button" disabled={disabled} onClick={cancelEdit}>
                  ← 返回
                </button>
                <h3>{draft.id ? `编辑 · ${draft.label || '自定义提供商'}` : '添加模型提供商'}</h3>
              </div>
              <p>支持任意 OpenAI 兼容接口（如 OpenAI、DeepSeek、Ollama、vLLM、中转网关）。</p>
            </header>

            {!draft.id && <div className="provider-presets" role="group" aria-label="快捷预设">
              {providerPresets.map(preset => <button key={preset.title} type="button" className="ghost"
                disabled={disabled} onClick={() => {
                  setDraft(current => current ? {
                    ...current,
                    label: preset.label,
                    baseUrl: preset.baseUrl === defaultModelBaseUrl ? '' : preset.baseUrl,
                  } : current);
                  setError('');
                }}>
                {preset.title}
              </button>)}
            </div>}

            <form autoComplete="off" onSubmit={event => { void saveProvider(event); }}>
              <label>提供商名称
                <input name="providerLabel" autoFocus value={draft.label}
                  onChange={event => setDraft(current => current ? { ...current, label: event.target.value } : current)}
                  maxLength={modelFieldLimits.label} placeholder="例如 本机、DeepSeek、崇澈"
                  disabled={disabled} required spellCheck={false} />
              </label>
              <label>Base URL
                <input name="baseUrl" value={draft.baseUrl}
                  onChange={event => setDraft(current => current ? { ...current, baseUrl: event.target.value } : current)}
                  maxLength={modelFieldLimits.baseUrl} placeholder={defaultModelBaseUrl}
                  disabled={disabled} spellCheck={false} />
              </label>
              <div className="api-key-field">
                <label htmlFor="provider-api-key">API Key</label>
                <div className="api-key-row">
                  <div className="api-key-input-wrap">
                    <input
                      id="provider-api-key"
                      name="apiKey"
                      type={showKey ? 'text' : 'password'}
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={modelFieldLimits.apiKey}
                      value={draft.keyEdited ? draft.apiKey : draft.keepKey ? (showKey ? revealedKey : maskedKeySentinel) : ''}
                      placeholder="输入 API Key"
                      disabled={disabled}
                      required={!draft.keepKey}
                      onFocus={event => {
                        if (draft.keepKey && !draft.keyEdited && !showKey) {
                          event.currentTarget.select();
                        }
                      }}
                      onChange={event => {
                        const value = event.target.value;
                        setDraft(current => current ? { ...current, apiKey: value, keyEdited: true } : current);
                      }}
                    />
                    <button
                      type="button"
                      className="api-key-toggle"
                      aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
                      aria-pressed={showKey}
                      title={showKey ? '隐藏 API Key' : '显示 API Key'}
                      disabled={disabled}
                      onClick={() => { void toggleShowKey(); }}
                    >
                      {showKey ? (
                        <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor"
                          strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M2.2 10s3-5.2 7.8-5.2S17.8 10 17.8 10s-3 5.2-7.8 5.2S2.2 10 2.2 10z" />
                          <circle cx="10" cy="10" r="2.3" />
                        </svg>
                      ) : (
                        <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor"
                          strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M3 8.8c1.9 2.3 4.3 3.4 7 3.4s5.1-1.1 7-3.4" />
                          <path d="M5 10.6l-1.3 2.1M8.2 12l-.6 2.3M11.8 12l.6 2.3M15 10.6l1.3 2.1" />
                        </svg>
                      )}
                    </button>
                  </div>
                  <button
                    type="button"
                    className="ghost test-connection-button"
                    disabled={disabled}
                    onClick={() => { void testConnection(); }}
                  >
                    {testing ? '测试中…' : '测试连接'}
                  </button>
                </div>
              </div>

              <div className="model-name-field">
                <div className="model-name-head">
                  <label htmlFor="model-name-input">默认模型</label>
                  <div className="model-name-actions">
                    <button type="button" className="ghost fetch-models-button" disabled={disabled}
                      onClick={() => { void fetchModels(); }}>
                      {fetching ? '拉取中…' : '拉取模型'}
                    </button>
                    <button type="button" className="ghost fetch-models-button" disabled={disabled}
                      onClick={addCustomModel}>
                      ＋ 添加模型
                    </button>
                  </div>
                </div>
                <input id="model-name-input" name="modelName" value={draft.name}
                  onChange={event => setDraft(current => current ? { ...current, name: event.target.value } : current)}
                  maxLength={modelFieldLimits.name}
                  placeholder="例如 gpt-4o、deepseek-v4.1-flash，或点右侧「拉取模型」"
                  disabled={disabled} required spellCheck={false} />

                <div className="model-config-section" aria-label="模型列表与参数配置">
                  <div className="model-picker-head">
                    <span>模型列表（{filteredModels.length}{filteredModels.length !== draft.models.length ? ` / ${draft.models.length}` : ''}）</span>
                    {draft.models.length > 6 && <input className="model-filter" type="search" value={modelFilter}
                      aria-label="筛选模型" placeholder="筛选模型…" disabled={disabled}
                      onChange={event => setModelFilter(event.target.value)} />}
                  </div>

                  {draft.models.length === 0 ? (
                    <p className="model-list-empty">点击右上角「拉取模型」获取全部接口模型，或点击「＋ 添加模型」手动配置。</p>
                  ) : filteredModels.length === 0 ? (
                    <p className="model-list-empty">没有匹配的模型。</p>
                  ) : (
                    <div className="model-config-list" role="listbox" aria-label="模型列表">
                      {filteredModels.map(item => {
                        const isDefault = item.id.trim() !== '' && item.id === draft.name;
                        const expanded = expandedKey === item.key;
                        return <div key={item.key} className={`model-card ${isDefault ? 'is-default' : ''} ${expanded ? 'expanded' : ''}`}>
                          <div className="model-card-head">
                            <button
                              type="button"
                              className={`model-option ${isDefault ? 'selected' : ''}`}
                              aria-pressed={isDefault}
                              disabled={disabled}
                              title={isDefault ? '当前默认模型' : '点击设为默认模型'}
                              onClick={() => {
                                if (item.id.trim()) {
                                  setDraft(current => current ? { ...current, name: item.id } : current);
                                  setError('');
                                } else {
                                  setExpandedKey(item.key);
                                }
                              }}
                            >
                              <span>{item.id || '新模型（请填写 ID）'}</span>
                              {item.displayName.trim() && item.displayName.trim() !== item.id.trim() && (
                                <small className="model-card-alias">{item.displayName.trim()}</small>
                              )}
                              <b className="model-card-badges">
                                {item.contextWindowText.trim() && <em className="model-meta-pill">{item.contextWindowText.trim()}</em>}
                                {item.maxOutputText.trim() && <em className="model-meta-pill">输出 {item.maxOutputText.trim()}</em>}
                                {item.reasoningEnabled && <em className="model-meta-pill accent">推理</em>}
                                {isDefault && <i aria-hidden="true">默认</i>}
                              </b>
                            </button>
                            <button
                              type="button"
                              className="model-card-icon"
                              aria-expanded={expanded}
                              aria-label={`配置 ${item.id || '模型'} 参数`}
                              title={expanded ? '收起参数' : '展开设置参数'}
                              disabled={disabled}
                              onClick={() => setExpandedKey(expanded ? null : item.key)}
                            >
                              <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor"
                                strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d={expanded ? 'M6 8l4 4 4-4' : 'M8 6l4 4-4 4'} />
                              </svg>
                            </button>
                            <button
                              type="button"
                              className="model-card-icon danger"
                              aria-label={`删除 ${item.id || '模型'}`}
                              title="从列表移除"
                              disabled={disabled}
                              onClick={() => removeModelItem(item.key)}
                            >
                              <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor"
                                strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M4.5 6h11M8 6V4.5h4V6M6.5 6l.7 9.5h5.6l.7-9.5" />
                              </svg>
                            </button>
                          </div>

                          {expanded && <div className="model-card-body">
                            <div className="model-card-grid">
                              <div className="model-id-field">
                                <label>模型 ID
                                  <div className="model-id-input-wrap">
                                    <input
                                      value={item.id}
                                      maxLength={modelFieldLimits.name}
                                      placeholder="搜索或选择模型 ID"
                                      disabled={disabled}
                                      spellCheck={false}
                                      onFocus={() => {
                                        setIdPickerKey(item.key);
                                        if (draft) void loadRemoteModels(draft);
                                      }}
                                      onChange={event => {
                                        const value = event.target.value;
                                        updateModelItem(item.key, current => ({ ...current, id: value }));
                                        setIdPickerKey(item.key);
                                      }}
                                    />
                                    <button
                                      type="button"
                                      className="model-id-toggle"
                                      aria-label="从接口列表选择模型"
                                      aria-expanded={idPickerKey === item.key}
                                      title="从接口列表选择模型"
                                      disabled={disabled}
                                      onClick={() => {
                                        const nextOpen = idPickerKey === item.key ? null : item.key;
                                        setIdPickerKey(nextOpen);
                                        if (nextOpen && draft) void loadRemoteModels(draft);
                                      }}
                                    >
                                      <svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor"
                                        strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                        <path d={idPickerKey === item.key ? 'M6 12l4-4 4 4' : 'M6 8l4 4 4-4'} />
                                      </svg>
                                    </button>
                                  </div>
                                </label>
                              </div>
                              <label>显示名称
                                <input
                                  value={item.displayName}
                                  maxLength={modelFieldLimits.displayName}
                                  placeholder="可选，例如 DeepSeek-V4.1-Flash"
                                  disabled={disabled}
                                  spellCheck={false}
                                  onChange={event => updateModelItem(item.key, current => ({ ...current, displayName: event.target.value }))}
                                />
                              </label>
                            </div>

                            {idPickerKey === item.key && (() => {
                              const existingIds = new Set(
                                draft.models.filter(entry => entry.key !== item.key && entry.id.trim()).map(entry => entry.id.trim()),
                              );
                              const keyword = item.id.trim().toLowerCase();
                              const candidates = remoteModels
                                .filter(id => !keyword || id.toLowerCase().includes(keyword))
                                .sort((a, b) => Number(existingIds.has(a)) - Number(existingIds.has(b)) || a.localeCompare(b));
                              return <div className="model-id-picker" role="listbox" aria-label="从接口模型中选择">
                                <div className="model-id-picker-head">
                                  <span>从接口模型选择{remoteModels.length > 0 ? `（${candidates.length}${candidates.length !== remoteModels.length ? ` / ${remoteModels.length}` : ''}）` : ''}</span>
                                  <div className="model-id-picker-actions">
                                    <button type="button" className="ghost" disabled={remoteLoading || disabled}
                                      onClick={() => { if (draft) void loadRemoteModels(draft, true); }}>
                                      {remoteLoading ? '拉取中…' : '刷新'}
                                    </button>
                                    <button type="button" className="ghost" onClick={() => setIdPickerKey(null)}>收起</button>
                                  </div>
                                </div>
                                {remoteLoading && remoteModels.length === 0 ? (
                                  <p className="model-list-empty">正在从接口拉取可用模型…</p>
                                ) : remoteError && remoteModels.length === 0 ? (
                                  <p className="model-list-empty">{remoteError}（可直接手动输入模型 ID）</p>
                                ) : candidates.length === 0 ? (
                                  <p className="model-list-empty">
                                    {remoteModels.length === 0 ? '接口未返回模型列表，可直接手动输入模型 ID。' : '没有匹配的模型，将使用当前手动输入的 ID。'}
                                  </p>
                                ) : (
                                  <div className="model-id-picker-list">
                                    {candidates.map(candidateId => {
                                      const added = existingIds.has(candidateId);
                                      const currentSelected = item.id.trim() === candidateId;
                                      return <button
                                        key={candidateId}
                                        type="button"
                                        className={`model-id-choice ${currentSelected ? 'selected' : ''}`}
                                        aria-pressed={currentSelected}
                                        disabled={disabled}
                                        onClick={() => {
                                          updateModelItem(item.key, current => ({ ...current, id: candidateId }));
                                          setDraft(current => current && !current.name.trim() ? { ...current, name: candidateId } : current);
                                          setIdPickerKey(null);
                                          setError('');
                                        }}
                                      >
                                        <span>{candidateId}</span>
                                        {currentSelected ? <i>当前</i> : added ? <small>已在列表</small> : null}
                                      </button>;
                                    })}
                                  </div>
                                )}
                              </div>;
                            })()}

                            <div className="model-card-grid">
                              <label>上下文窗口
                                <input
                                  value={item.contextWindowText}
                                  placeholder="例如 128K、200K、1M"
                                  disabled={disabled}
                                  spellCheck={false}
                                  onChange={event => updateModelItem(item.key, current => ({ ...current, contextWindowText: event.target.value }))}
                                />
                              </label>
                              <label>最大输出 token 数
                                <input
                                  value={item.maxOutputText}
                                  placeholder="例如 16K、64K、128K"
                                  disabled={disabled}
                                  spellCheck={false}
                                  onChange={event => updateModelItem(item.key, current => ({ ...current, maxOutputText: event.target.value }))}
                                />
                              </label>
                            </div>

                            <div className="model-reasoning-block">
                              <div className="model-reasoning-head">
                                <div>
                                  <strong>推理等级</strong>
                                  <span>开启后在聊天切换器中可选档位，请求时下发 reasoning_effort</span>
                                </div>
                                <button
                                  type="button"
                                  role="switch"
                                  aria-label={`启用 ${item.id || '模型'} 推理等级`}
                                  aria-checked={item.reasoningEnabled}
                                  className={`toggle-switch ${item.reasoningEnabled ? 'on' : ''}`}
                                  disabled={disabled}
                                  onClick={() => updateModelItem(item.key, current => ({
                                    ...current,
                                    reasoningEnabled: !current.reasoningEnabled,
                                  }))}
                                >
                                  <span />
                                </button>
                              </div>

                              {item.reasoningEnabled && <div className="model-reasoning-editor">
                                <div className="model-reasoning-cols">
                                  <span>档位</span>
                                  <span>API 参数值（留空表示关闭）</span>
                                  <span />
                                </div>
                                {item.reasoningLevels.map((level, index) => (
                                  <div key={index} className="model-reasoning-row">
                                    <input
                                      value={level.label}
                                      maxLength={32}
                                      placeholder="档位名"
                                      disabled={disabled}
                                      onChange={event => updateModelItem(item.key, current => ({
                                        ...current,
                                        reasoningLevels: current.reasoningLevels.map((entry, i) =>
                                          i === index ? { ...entry, label: event.target.value } : entry),
                                      }))}
                                    />
                                    <input
                                      value={level.value}
                                      maxLength={64}
                                      placeholder="留空不传 / low / medium / high"
                                      disabled={disabled}
                                      spellCheck={false}
                                      onChange={event => updateModelItem(item.key, current => ({
                                        ...current,
                                        reasoningLevels: current.reasoningLevels.map((entry, i) =>
                                          i === index ? { ...entry, value: event.target.value } : entry),
                                      }))}
                                    />
                                    <button
                                      type="button"
                                      className="model-card-icon danger"
                                      aria-label={`删除档位 ${level.label || index + 1}`}
                                      disabled={disabled || item.reasoningLevels.length <= 1}
                                      onClick={() => updateModelItem(item.key, current => ({
                                        ...current,
                                        reasoningLevels: current.reasoningLevels.filter((_, i) => i !== index),
                                      }))}
                                    >
                                      ×
                                    </button>
                                  </div>
                                ))}
                                <div className="model-reasoning-foot">
                                  {item.reasoningLevels.length < 8 && (
                                    <button
                                      type="button"
                                      className="ghost"
                                      disabled={disabled}
                                      onClick={() => updateModelItem(item.key, current => ({
                                        ...current,
                                        reasoningLevels: [...current.reasoningLevels, { label: '', value: '' }],
                                      }))}
                                    >
                                      ＋ 添加档位
                                    </button>
                                  )}
                                  <label className="model-reasoning-default">
                                    默认档位
                                    <select
                                      value={item.reasoningEffort}
                                      disabled={disabled}
                                      onChange={event => updateModelItem(item.key, current => ({
                                        ...current,
                                        reasoningEffort: event.target.value,
                                      }))}
                                    >
                                      {item.reasoningLevels.map((level, index) => (
                                        <option key={index} value={level.value}>
                                          {level.label || (level.value || '关闭')}
                                        </option>
                                      ))}
                                    </select>
                                  </label>
                                </div>
                              </div>}
                            </div>
                          </div>}
                        </div>;
                      })}
                    </div>
                  )}
                </div>
              </div>

              {notice && <p className="model-message" role="status">{notice}</p>}
              {error && <p className="model-message model-error" role="alert">{error}</p>}

              <footer>
                <button type="button" className="ghost" disabled={disabled} onClick={cancelEdit}>取消</button>
                <button className="primary" disabled={disabled}>{busy ? '保存中…' : '保存'}</button>
              </footer>
            </form>
          </>}
        </div>}

        {tab === 'runtime' && <div className="settings-panel" role="tabpanel" aria-label="运行与命令">
          <header className="settings-panel-head">
            <h3>运行与命令</h3>
            <p>当前桌面端生效的任务并发与本地命令授权。</p>
          </header>
          <div className="setting-cards">
            <div className="setting-card runtime-card">
              <div className="setting-card-info">
                <strong>任务并发上限</strong>
                <span>环境变量 <code>XINGZHOU_DESKTOP_CONCURRENCY</code></span>
              </div>
              <span className="runtime-badge">{settings.concurrency} 个</span>
            </div>
            <div className="setting-card runtime-card vertical">
              <div className="setting-card-info">
                <strong>授权开发命令</strong>
                <span>可用 <code>XINGZHOU_DESKTOP_ALLOWED_COMMANDS</code> 指定命令名单，修改后需重启桌面端</span>
              </div>
              <div className="command-chips">
                {settings.allowAnyCommand ? <span className="model-message">使用系统 PATH 中的命令</span>
                  : settings.allowedCommands.length > 0
                  ? settings.allowedCommands.map(cmd => <code key={cmd}>{cmd}</code>)
                  : <span className="model-message">未授权任何命令</span>}
              </div>
            </div>
          </div>
          {settings.commandIssue && <p className="model-message model-error" role="alert">{settings.commandIssue}</p>}
        </div>}
      </section>
    </div>
  </dialog>;
}
