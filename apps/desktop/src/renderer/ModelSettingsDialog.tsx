import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  defaultModelBaseUrl,
  modelFieldLimits,
  type DesktopSettings,
  type ModelProviderSummary,
  type ModelSettingsStatus,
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

type ProviderDraft = {
  id?: string;
  label: string;
  baseUrl: string;
  name: string;
  keepKey: boolean;
};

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
  const keyInput = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<SettingsTab>(initialTab ?? (modelIssue ? 'model' : 'general'));
  const [draft, setDraft] = useState<ProviderDraft | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [modelFilter, setModelFilter] = useState('');
  const [fetching, setFetching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const disabled = busy || fetching;

  const filteredModels = useMemo(() => {
    const keyword = modelFilter.trim().toLowerCase();
    if (!keyword) return models;
    return models.filter(item => item.toLowerCase().includes(keyword));
  }, [models, modelFilter]);

  useEffect(() => { dialog.current?.showModal(); }, []);

  function updatePref<K extends keyof UiPreferences>(key: K, value: UiPreferences[K]) {
    onPreferencesChange({ ...preferences, [key]: value });
  }

  function startAdd() {
    setDraft({ label: '', baseUrl: '', name: '', keepKey: false });
    setModels([]);
    setModelFilter('');
    setError('');
    setNotice('');
    setDeletingId(null);
    setConfirmClear(false);
  }

  function startEdit(provider: ModelProviderSummary) {
    setDraft({
      id: provider.id,
      label: provider.label,
      baseUrl: provider.baseUrl === defaultModelBaseUrl ? '' : provider.baseUrl,
      name: provider.name,
      keepKey: provider.hasApiKey,
    });
    setModels([]);
    setModelFilter('');
    setError('');
    setNotice('');
    setDeletingId(null);
    setConfirmClear(false);
  }

  function cancelEdit() {
    if (keyInput.current) keyInput.current.value = '';
    setDraft(null);
    setModels([]);
    setModelFilter('');
    setError('');
    setNotice('');
  }

  async function saveProvider(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = keyInput.current;
    if (disabled || !draft || !input) return;
    const apiKey = input.value;
    input.value = '';
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next = await window.desktopTasks.saveModelProvider({
        ...(draft.id ? { id: draft.id } : {}),
        label: draft.label,
        name: draft.name,
        baseUrl: draft.baseUrl,
        ...(apiKey === '' && draft.keepKey ? {} : { apiKey }),
        activate: true,
      });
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
      setModels([]);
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
    const apiKey = keyInput.current?.value.trim() ?? '';
    setFetching(true);
    setError('');
    setNotice('');
    try {
      const { models: fetched } = await window.desktopTasks.listModels({
        baseUrl: draft.baseUrl,
        ...(apiKey !== '' ? { apiKey } : draft.id ? { providerId: draft.id } : {}),
      });
      setModels(fetched);
      setModelFilter('');
      if (fetched.length === 0) {
        setNotice('接口未返回可用模型，请手动填写模型名称。');
      } else {
        if (!draft.name.trim()) setDraft(current => current ? { ...current, name: fetched[0] } : current);
        setNotice(`已拉取 ${fetched.length} 个模型，点击下方列表可直接选择。`);
      }
    } catch (caught) {
      setModels([]);
      setModelFilter('');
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
                <span>差异对比、工具日志与文件编辑器字号（当前 {preferences.codeFontSize}px）</span>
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
              <p>配置自定义模型提供商的接口地址与 API 密钥，即可在输入框下方随时切换使用。</p>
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
                  setModels([]);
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
              <label>API Key
                <input ref={keyInput} name="apiKey" type="password" autoComplete="off"
                  maxLength={modelFieldLimits.apiKey}
                  placeholder={draft.keepKey ? '留空保留已保存的 API Key' : '输入 API Key'}
                  disabled={disabled} required={!draft.keepKey} />
              </label>
              <div className="model-name-field">
                <div className="model-name-head">
                  <label htmlFor="model-name-input">默认模型</label>
                  <button type="button" className="ghost fetch-models-button" disabled={disabled}
                    onClick={() => { void fetchModels(); }}>
                    {fetching ? '拉取中…' : '拉取模型'}
                  </button>
                </div>
                <input id="model-name-input" name="modelName" value={draft.name}
                  onChange={event => setDraft(current => current ? { ...current, name: event.target.value } : current)}
                  maxLength={modelFieldLimits.name}
                  placeholder="例如 gpt-4o、deepseek-chat，或点右上角拉取"
                  disabled={disabled} required spellCheck={false} />
                {models.length > 0 && <div className="model-picker" aria-label="可用模型列表">
                  <div className="model-picker-head">
                    <span>可用模型（{filteredModels.length}{filteredModels.length !== models.length ? ` / ${models.length}` : ''}）</span>
                    {models.length > 6 && <input className="model-filter" type="search" value={modelFilter}
                      aria-label="筛选模型" placeholder="筛选模型…" disabled={disabled}
                      onChange={event => setModelFilter(event.target.value)} />}
                  </div>
                  <div className="model-list" role="listbox" aria-label="模型列表">
                    {filteredModels.length > 0 ? filteredModels.map(item => <button key={item} type="button"
                      className={`model-option ${item === draft.name ? 'selected' : ''}`}
                      aria-pressed={item === draft.name} disabled={disabled}
                      onClick={() => {
                        setDraft(current => current ? { ...current, name: item } : current);
                        setError('');
                      }}>
                      <span>{item}</span>
                      {item === draft.name && <i aria-hidden="true">✓</i>}
                    </button>) : <p className="model-list-empty">没有匹配的模型。</p>}
                  </div>
                </div>}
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
            <p>当前桌面端生效的任务并发与本地命令白名单配置。</p>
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
                <span>通过 <code>XINGZHOU_DESKTOP_ALLOWED_COMMANDS</code> 覆盖，修改后需重启桌面端</span>
              </div>
              <div className="command-chips">
                {settings.allowedCommands.length > 0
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
