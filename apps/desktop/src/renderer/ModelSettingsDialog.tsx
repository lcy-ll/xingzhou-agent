import { useEffect, useRef, useState, type FormEvent } from 'react';
import { defaultModelBaseUrl, modelFieldLimits, type ModelSettingsStatus } from '../shared/desktop';
import { errorText } from './format';

export function ModelSettingsDialog({ status, onChange, close }: {
  status: ModelSettingsStatus;
  onChange: (next: ModelSettingsStatus) => void;
  close: () => void;
}) {
  const { model, modelIssue } = status;
  const dialog = useRef<HTMLDialogElement>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(model.name);
  const [baseUrl, setBaseUrl] = useState(model.baseUrl === defaultModelBaseUrl ? '' : model.baseUrl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const keepKey = model.source === 'application' && model.hasApiKey && !modelIssue;

  useEffect(() => { dialog.current?.showModal(); }, []);

  async function apply(operation: () => Promise<ModelSettingsStatus>, message: string) {
    setBusy(true);
    setError('');
    setNotice('');
    setConfirmClear(false);
    try {
      const next = await operation();
      setName(next.model.name);
      setBaseUrl(next.model.baseUrl === defaultModelBaseUrl ? '' : next.model.baseUrl);
      setNotice(message);
      onChange(next);
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = keyInput.current;
    if (busy || !input) return;
    const apiKey = input.value;
    input.value = '';
    void apply(() => window.desktopTasks.saveModelSettings({
      name, baseUrl, ...(apiKey === '' && keepKey ? {} : { apiKey }),
    }), '已保存。新任务将使用当前连接。');
  }

  function clear() {
    if (keyInput.current) keyInput.current.value = '';
    void apply(() => window.desktopTasks.clearModelSettings(), '已清除模型配置。演示模式仍可使用。');
  }

  return <dialog className="model-dialog" ref={dialog} aria-labelledby="model-dialog-title"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <h2 id="model-dialog-title">模型连接</h2>
    <p className="model-status" role="status">
      {model.source === 'environment' ? '启动环境' : model.source === 'application' ? '应用内设置' : '未配置'}
      {' · '}{model.hasApiKey ? '有 API Key' : '无 API Key'}
      {model.name && !modelIssue ? ` · ${model.name}` : ''}
    </p>
    {modelIssue && <p className="model-message">{modelIssue}</p>}
    <form autoComplete="off" onSubmit={save}>
      <label>模型名称
        <input autoFocus value={name} onChange={event => setName(event.target.value)} maxLength={modelFieldLimits.name}
          disabled={busy} required spellCheck={false} />
      </label>
      <label>Base URL
        <input value={baseUrl} onChange={event => setBaseUrl(event.target.value)} maxLength={modelFieldLimits.baseUrl}
          placeholder={defaultModelBaseUrl} disabled={busy} spellCheck={false} />
      </label>
      <label>API Key
        <input ref={keyInput} type="password" autoComplete="off" maxLength={modelFieldLimits.apiKey}
          placeholder={keepKey ? '留空保留已保存的 API Key' : '输入 API Key'} disabled={busy} required={!keepKey} />
      </label>
      {confirmClear && <p className="model-message">清除后，新真实任务需要重新配置模型。</p>}
      {notice && <p className="model-message" role="status">{notice}</p>}
      {error && <p className="model-message model-error" role="alert">{error}</p>}
      <footer>
        {(model.source !== 'none' && (model.hasApiKey || !!model.name || !!modelIssue)) && <button type="button"
          className="ghost danger model-clear" disabled={busy}
          onClick={confirmClear ? clear : () => setConfirmClear(true)}>{confirmClear ? '确认清除' : '清除配置'}</button>}
        <button type="button" className="ghost" disabled={busy} onClick={close}>关闭</button>
        <button className="primary" disabled={busy}>{busy ? '处理中…' : '保存'}</button>
      </footer>
    </form>
  </dialog>;
}
