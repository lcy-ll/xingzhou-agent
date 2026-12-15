import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { defaultModelBaseUrl, modelFieldLimits, type DesktopSettings, type ModelSettingsStatus } from '../shared/desktop';
import { errorText } from './format';

type SettingsTab = 'model' | 'runtime';

export function ModelSettingsDialog({ settings, onChange, close }: {
  settings: DesktopSettings;
  onChange: (next: ModelSettingsStatus) => void;
  close: () => void;
}) {
  const { model, modelIssue } = settings;
  const dialog = useRef<HTMLDialogElement>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<SettingsTab>('model');
  const [name, setName] = useState(model.name);
  const [baseUrl, setBaseUrl] = useState(model.baseUrl === defaultModelBaseUrl ? '' : model.baseUrl);
  const [models, setModels] = useState<string[]>([]);
  const [modelFilter, setModelFilter] = useState('');
  const [fetching, setFetching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const keepKey = model.source === 'application' && model.hasApiKey && !modelIssue;
  const disabled = busy || fetching;

  const filteredModels = useMemo(() => {
    const keyword = modelFilter.trim().toLowerCase();
    if (!keyword) return models;
    return models.filter(item => item.toLowerCase().includes(keyword));
  }, [models, modelFilter]);

  useEffect(() => { dialog.current?.showModal(); }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = keyInput.current;
    if (disabled || !input) return;
    const apiKey = input.value;
    input.value = '';
    setBusy(true);
    setError('');
    setNotice('');
    setConfirmClear(false);
    try {
      const next = await window.desktopTasks.saveModelSettings({
        name, baseUrl, ...(apiKey === '' && keepKey ? {} : { apiKey }),
      });
      onChange(next);
      close();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  }

  async function clear() {
    if (disabled) return;
    if (keyInput.current) keyInput.current.value = '';
    setBusy(true);
    setError('');
    setNotice('');
    setConfirmClear(false);
    try {
      const next = await window.desktopTasks.clearModelSettings();
      setName(next.model.name);
      setBaseUrl(next.model.baseUrl === defaultModelBaseUrl ? '' : next.model.baseUrl);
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
    if (disabled) return;
    const apiKey = keyInput.current?.value.trim() ?? '';
    setFetching(true);
    setError('');
    setNotice('');
    setConfirmClear(false);
    try {
      const { models: fetched } = await window.desktopTasks.listModels({
        baseUrl,
        ...(apiKey !== '' ? { apiKey } : {}),
      });
      setModels(fetched);
      setModelFilter('');
      if (fetched.length === 0) {
        setNotice('接口未返回可用模型，请手动填写模型名称。');
      } else {
        if (!name.trim()) setName(fetched[0]);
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
    <header className="settings-head">
      <h2 id="settings-dialog-title">设置</h2>
      <div className="settings-tabs" role="tablist" aria-label="设置分组">
        <button type="button" role="tab" aria-selected={tab === 'model'} className={tab === 'model' ? 'chosen' : ''}
          disabled={disabled} onClick={() => setTab('model')}>模型连接</button>
        <button type="button" role="tab" aria-selected={tab === 'runtime'} className={tab === 'runtime' ? 'chosen' : ''}
          disabled={disabled} onClick={() => setTab('runtime')}>运行信息</button>
      </div>
    </header>

    {tab === 'model' ? <>
      <p className="model-status" role="status">
        {model.source === 'environment' ? '启动环境' : model.source === 'application' ? '应用内设置' : '未配置'}
        {' · '}{model.hasApiKey ? '有 API Key' : '无 API Key'}
        {model.name && !modelIssue ? ` · ${model.name}` : ''}
      </p>
      {modelIssue && <p className="model-message">{modelIssue}</p>}
      <form autoComplete="off" onSubmit={event => { void save(event); }}>
        <label>Base URL
          <input name="baseUrl" value={baseUrl} onChange={event => setBaseUrl(event.target.value)}
            maxLength={modelFieldLimits.baseUrl} placeholder={defaultModelBaseUrl} disabled={disabled} spellCheck={false} />
        </label>
        <label>API Key
          <input ref={keyInput} name="apiKey" type="password" autoComplete="off" maxLength={modelFieldLimits.apiKey}
            placeholder={keepKey ? '留空保留已保存的 API Key' : '输入 API Key'} disabled={disabled} required={!keepKey} />
        </label>
        <div className="model-name-field">
          <div className="model-name-head">
            <label htmlFor="model-name-input">模型名称</label>
            <button type="button" className="ghost fetch-models-button" disabled={disabled}
              onClick={() => { void fetchModels(); }}>
              {fetching ? '拉取中…' : '拉取模型'}
            </button>
          </div>
          <input id="model-name-input" name="modelName" autoFocus value={name}
            onChange={event => setName(event.target.value)} maxLength={modelFieldLimits.name}
            placeholder="例如 gpt-4o、deepseek-chat，或点右上角拉取" disabled={disabled} required spellCheck={false} />
          {models.length > 0 && <div className="model-picker" aria-label="可用模型列表">
            <div className="model-picker-head">
              <span>可用模型（{filteredModels.length}{filteredModels.length !== models.length ? ` / ${models.length}` : ''}）</span>
              {models.length > 6 && <input className="model-filter" type="search" value={modelFilter}
                aria-label="筛选模型" placeholder="筛选模型…" disabled={disabled}
                onChange={event => setModelFilter(event.target.value)} />}
            </div>
            <div className="model-list" role="listbox" aria-label="模型列表">
              {filteredModels.length > 0 ? filteredModels.map(item => <button key={item} type="button"
                className={`model-option ${item === name ? 'selected' : ''}`}
                aria-pressed={item === name} disabled={disabled}
                onClick={() => { setName(item); setError(''); }}>
                <span>{item}</span>
                {item === name && <i aria-hidden="true">✓</i>}
              </button>) : <p className="model-list-empty">没有匹配的模型。</p>}
            </div>
          </div>}
        </div>
        {confirmClear && <p className="model-message">清除后，新真实任务需要重新配置模型。</p>}
        {notice && <p className="model-message" role="status">{notice}</p>}
        {error && <p className="model-message model-error" role="alert">{error}</p>}
        <footer>
          {(model.source !== 'none' && (model.hasApiKey || !!model.name || !!modelIssue)) && <button type="button"
            className="ghost danger model-clear" disabled={disabled}
            onClick={confirmClear ? () => { void clear(); } : () => setConfirmClear(true)}>
            {confirmClear ? '确认清除' : '清除配置'}
          </button>}
          <button type="button" className="ghost" disabled={disabled} onClick={close}>关闭</button>
          <button className="primary" disabled={disabled}>{busy ? '保存中…' : '保存'}</button>
        </footer>
      </form>
    </> : <div className="runtime-settings">
      <dl className="runtime-grid">
        <div>
          <dt>任务并发上限</dt>
          <dd>{settings.concurrency} 个（环境变量 <code>XINGZHOU_DESKTOP_CONCURRENCY</code>）</dd>
        </div>
        <div>
          <dt>授权开发命令</dt>
          <dd>{settings.allowedCommands.length > 0
            ? settings.allowedCommands.map(cmd => <code key={cmd}>{cmd}</code>)
            : '未授权任何命令'}</dd>
        </div>
      </dl>
      {settings.commandIssue && <p className="model-message model-error" role="alert">{settings.commandIssue}</p>}
      <p className="model-message">授权命令可通过环境变量 <code>XINGZHOU_DESKTOP_ALLOWED_COMMANDS</code> 覆盖，修改后需重启桌面端。</p>
      <footer>
        <button type="button" className="ghost" onClick={close}>关闭</button>
      </footer>
    </div>}
  </dialog>;
}
