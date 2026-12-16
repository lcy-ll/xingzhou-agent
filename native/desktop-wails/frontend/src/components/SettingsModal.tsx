/** 原生 macOS 双栏设置弹窗：提供商管理、可视化可搜索拉取模型多选列表、图 3 风格独立「编辑模型」弹窗、联网搜索与常规外观。 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ProtocolError, engineCall, pickDirectory } from '../bridge';
import { DEFAULT_UI_PREFS } from '../hooks/useEngine';
import { REASONING_TIERS } from '../types';
import type { EngineConfig, ProviderModelConfig, UiPrefs } from '../types';
import {
  IconClose,
  IconCpu,
  IconEdit,
  IconEye,
  IconEyeOff,
  IconGlobe,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSliders,
  IconTrash,
} from './Icons';

type SettingsTab = 'providers' | 'search' | 'general';

interface ProviderPreset {
  key: string;
  label: string;
  name: string;
  baseUrl: string;
}

const PROVIDER_PRESETS: ProviderPreset[] = [
  { key: 'openai', label: 'OpenAI', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { key: 'deepseek', label: 'DeepSeek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
  { key: 'ollama', label: '本机 Ollama', name: '本机 Ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
  { key: 'custom', label: '中转 / 自定义', name: '本机中转', baseUrl: 'http://127.0.0.1:7864/v1' },
];

const SELECTABLE_REASONING_LEVELS = REASONING_TIERS.filter((tier) => tier.value !== '');

const DEFAULT_REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh'];

/** 解析 128K / 200K / 1M / 1000000 等 token 数简写 */
function parseTokenLimit(raw: string): number {
  const s = raw.trim().toUpperCase().replaceAll(',', '');
  if (!s) return 0;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([KM])?$/);
  if (!m) {
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  }
  const num = parseFloat(m[1]);
  const unit = m[2];
  if (unit === 'M') return Math.round(num * 1_000_000);
  if (unit === 'K') return Math.round(num * 1_000);
  return Math.round(num);
}

function formatTokenLimit(tokens?: number): string {
  if (!tokens || tokens <= 0) return '';
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  if (tokens >= 1_000 && tokens % 1_000 === 0) return `${tokens / 1_000}K`;
  return String(tokens);
}

function createDefaultModel(id: string): ProviderModelConfig {
  return {
    id,
    name: '',
    supportsImage: true,
    supportsReasoning: true,
    reasoningEffort: '',
    reasoningLevels: [...DEFAULT_REASONING_LEVELS],
    contextWindow: 128000,
    maxOutputTokens: 0,
    useResponsesApi: false,
  };
}

interface ModelEditorDialogProps {
  initial: ProviderModelConfig;
  isNew: boolean;
  existingIds: Set<string>;
  onSave: (model: ProviderModelConfig) => void;
  onClose: () => void;
}

/** 独立「编辑模型」弹窗（参考简洁深色卡片布局：能力复选框、默认思考强度、支持的思考强度网格、输入/输出 token 上限） */
function ModelEditorDialog({ initial, isNew, existingIds, onSave, onClose }: ModelEditorDialogProps) {
  const [id, setId] = useState(initial.id);
  const [name, setName] = useState(initial.name === initial.id ? '' : initial.name);
  const [supportsImage, setSupportsImage] = useState(Boolean(initial.supportsImage));
  const [supportsReasoning, setSupportsReasoning] = useState(
    initial.supportsReasoning !== undefined
      ? initial.supportsReasoning
      : Boolean(initial.reasoningEffort || (initial.reasoningLevels && initial.reasoningLevels.length > 0)),
  );
  const [reasoningEffort, setReasoningEffort] = useState(initial.reasoningEffort || '');
  const [reasoningLevels, setReasoningLevels] = useState<string[]>(
    initial.reasoningLevels && initial.reasoningLevels.length > 0
      ? [...initial.reasoningLevels]
      : [...DEFAULT_REASONING_LEVELS],
  );
  const [contextInput, setContextInput] = useState(formatTokenLimit(initial.contextWindow));
  const [outputInput, setOutputInput] = useState(formatTokenLimit(initial.maxOutputTokens));
  const [useResponsesApi, setUseResponsesApi] = useState(Boolean(initial.useResponsesApi));
  const [error, setError] = useState('');

  const allowCloseReasoning = reasoningLevels.includes('none');

  const toggleLevel = (lv: string) => {
    setReasoningLevels((prev) => (prev.includes(lv) ? prev.filter((x) => x !== lv) : [...prev, lv]));
  };

  const toggleAllowClose = (checked: boolean) => {
    setReasoningLevels((prev) => {
      if (checked) return prev.includes('none') ? prev : [...prev, 'none'];
      return prev.filter((x) => x !== 'none');
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanId = id.trim();
    if (!cleanId) {
      setError('请填写模型 ID（例如 global:deepseek-v4.1-flash）。');
      return;
    }
    if (cleanId !== initial.id && existingIds.has(cleanId)) {
      setError('该模型 ID 已在当前提供商列表中。');
      return;
    }
    const levels = supportsReasoning ? reasoningLevels : [];
    const effort = supportsReasoning ? reasoningEffort : '';
    onSave({
      id: cleanId,
      name: name.trim(),
      supportsImage,
      supportsReasoning,
      reasoningEffort: effort,
      reasoningLevels: levels,
      contextWindow: parseTokenLimit(contextInput),
      maxOutputTokens: parseTokenLimit(outputInput),
      useResponsesApi,
    });
  };

  return (
    <div className="submodal-backdrop" onMouseDown={onClose}>
      <form className="model-editor-modal" onMouseDown={(e) => e.stopPropagation()} onSubmit={handleSubmit}>
        <div className="submodal-head">
          <h3>{isNew ? '添加模型' : '编辑模型'}</h3>
          <button type="button" className="icon-btn" onClick={onClose} title="关闭">
            <IconClose />
          </button>
        </div>

        <div className="submodal-body">
          <div className="field-block">
            <label>模型 ID</label>
            <input
              type="text"
              autoFocus
              value={id}
              onChange={(e) => {
                setId(e.target.value);
                setError('');
              }}
              placeholder="例如 global:deepseek-v4.1-flash"
            />
          </div>

          <div className="field-block">
            <label>显示名称（可选）</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="留空则直接显示模型 ID"
            />
          </div>

          <div className="field-block">
            <label>高级配置</label>
            <div className="check-row-wrap">
              <label className="mac-check">
                <input
                  type="checkbox"
                  checked={supportsImage}
                  onChange={(e) => setSupportsImage(e.target.checked)}
                />
                <span>图片输入</span>
              </label>
              <label className="mac-check">
                <input
                  type="checkbox"
                  checked={supportsReasoning}
                  onChange={(e) => setSupportsReasoning(e.target.checked)}
                />
                <span>思考模式</span>
              </label>
              {supportsReasoning && (
                <label className="mac-check">
                  <input
                    type="checkbox"
                    checked={allowCloseReasoning}
                    onChange={(e) => toggleAllowClose(e.target.checked)}
                  />
                  <span>允许关闭思考</span>
                </label>
              )}
              <label className="mac-check" title="启用后使用 /responses 协议通信，适合 GPT-5 / o3 / Codex 等原生 Responses 模型">
                <input
                  type="checkbox"
                  checked={useResponsesApi}
                  onChange={(e) => setUseResponsesApi(e.target.checked)}
                />
                <span>OpenAI Responses API</span>
              </label>
            </div>
          </div>

          {supportsReasoning && (
            <>
              <div className="field-block">
                <label>默认思考强度</label>
                <select value={reasoningEffort} onChange={(e) => setReasoningEffort(e.target.value)}>
                  {REASONING_TIERS.map((t) => (
                    <option key={t.value || 'default'} value={t.value}>
                      {t.label}{t.note ? `（${t.note}）` : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div className="field-block">
                <label>支持的思考强度</label>
                <div className="level-check-grid">
                  {SELECTABLE_REASONING_LEVELS.map((lv) => (
                    <label key={lv.value} className="mac-check">
                      <input
                        type="checkbox"
                        checked={reasoningLevels.includes(lv.value)}
                        onChange={() => toggleLevel(lv.value)}
                      />
                      <span>{lv.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            </>
          )}

          <div className="field-two-col">
            <div className="field-block">
              <label>输入（上下文窗口）</label>
              <input
                type="text"
                value={contextInput}
                onChange={(e) => setContextInput(e.target.value)}
                placeholder="例如 128K、200K、1M"
              />
            </div>
            <div className="field-block">
              <label>输出（最大输出）</label>
              <input
                type="text"
                value={outputInput}
                onChange={(e) => setOutputInput(e.target.value)}
                placeholder="例如 16K、64K、128K"
              />
            </div>
          </div>

          {error && <div className="submodal-error">{error}</div>}
        </div>

        <div className="submodal-foot">
          <button type="button" className="btn-outline" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="btn-light-primary">
            保存
          </button>
        </div>
      </form>
    </div>
  );
}

interface SettingsModalProps {
  providerSettingsEnabled: boolean;
  uiPrefs: UiPrefs;
  onUpdateUiPrefs: (next: UiPrefs) => void;
  onEngineConfigChanged: () => Promise<void>;
  onClose: () => void;
}

export function SettingsModal({
  providerSettingsEnabled,
  uiPrefs,
  onUpdateUiPrefs,
  onEngineConfigChanged,
  onClose,
}: SettingsModalProps) {
  const [tab, setTab] = useState<SettingsTab>(providerSettingsEnabled ? 'providers' : 'general');
  const [config, setConfig] = useState<EngineConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusLevel, setStatusLevel] = useState<'info' | 'ok' | 'err'>('info');
  const [statusText, setStatusText] = useState(
    providerSettingsEnabled ? '' : '模拟模式下可以调整「常规」外观。请使用本地核心模式配置提供商。',
  );

  // 提供商编辑表单状态
  const [selectedId, setSelectedId] = useState<string>('');
  const [draftId, setDraftId] = useState<string>(() => crypto.randomUUID().replaceAll('-', ''));
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [clearKey, setClearKey] = useState(false);
  const [models, setModels] = useState<ProviderModelConfig[]>([]);

  // 远端模型多选抽屉状态
  const [remoteModels, setRemoteModels] = useState<string[]>([]);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [remoteSearch, setRemoteSearch] = useState('');

  // 图 3 风格独立「编辑模型」弹窗状态
  const [editingModel, setEditingModel] = useState<{ index: number | null; data: ProviderModelConfig } | null>(null);

  // 搜索表单状态
  const [searchEnabled, setSearchEnabled] = useState(true);
  const [searchProvider, setSearchProvider] = useState('bing');

  const setStatus = (level: 'info' | 'ok' | 'err', text: string) => {
    setStatusLevel(level);
    setStatusText(text);
  };

  const fillProvider = useCallback((cfg: EngineConfig, targetId: string) => {
    const found = cfg.providers.find((p) => p.id === targetId);
    if (found) {
      setSelectedId(found.id);
      setDraftId(found.id);
      setName(found.name);
      setBaseUrl(found.baseUrl || 'https://api.openai.com/v1');
      setModels(found.models.map((m) => ({ ...m, reasoningLevels: m.reasoningLevels ? [...m.reasoningLevels] : undefined })));
    } else {
      setSelectedId('');
      setDraftId(crypto.randomUUID().replaceAll('-', ''));
      setName('');
      setBaseUrl('https://api.openai.com/v1');
      setModels([]);
    }
    setApiKey('');
    setClearKey(false);
    setRemoteModels([]);
    setRemoteOpen(false);
    setRemoteSearch('');
  }, []);

  const applyConfig = useCallback(
    (cfg: EngineConfig, preferId?: string) => {
      setConfig(cfg);
      setSearchEnabled(Boolean(cfg.search?.enabled));
      setSearchProvider(cfg.search?.provider || 'bing');
      const target =
        preferId && cfg.providers.some((p) => p.id === preferId)
          ? preferId
          : cfg.providers[0]?.id || '';
      fillProvider(cfg, target);
    },
    [fillProvider],
  );

  useEffect(() => {
    if (!providerSettingsEnabled) return;
    let alive = true;
    setBusy(true);
    void engineCall<EngineConfig>('config.get')
      .then((cfg) => {
        if (!alive) return;
        applyConfig(cfg);
      })
      .catch((err) => {
        if (!alive) return;
        setStatus('err', err instanceof Error ? err.message : '读取设置失败');
      })
      .finally(() => {
        if (alive) setBusy(false);
      });
    return () => {
      alive = false;
    };
  }, [applyConfig, providerSettingsEnabled]);

  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (editingModel) setEditingModel(null);
      else onClose();
    };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [editingModel, onClose]);

  const activeProvider = config?.providers.find((p) => p.id === selectedId) || null;
  const configuredIds = useMemo(() => new Set(models.map((m) => m.id)), [models]);

  const filteredRemoteModels = useMemo(() => {
    const kw = remoteSearch.trim().toLowerCase();
    if (!kw) return remoteModels;
    return remoteModels.filter((id) => id.toLowerCase().includes(kw));
  }, [remoteModels, remoteSearch]);

  const applyPreset = (preset: ProviderPreset) => {
    setSelectedId('');
    setDraftId(crypto.randomUUID().replaceAll('-', ''));
    setName(preset.name);
    setBaseUrl(preset.baseUrl);
    setApiKey('');
    setClearKey(false);
    setModels([]);
    setRemoteModels([]);
    setRemoteOpen(false);
    setStatus('info', `已套用「${preset.label}」模板。模型可以手动添加，也可以从远端列表勾选。`);
  };

  const probe = async (method: 'provider.test' | 'provider.models') => {
    setBusy(true);
    setStatus('info', method === 'provider.test' ? '正在测试连接…' : '正在拉取远端模型列表…');
    try {
      const payload: Record<string, unknown> = {
        id: clearKey ? '' : draftId,
        baseUrl: baseUrl.trim(),
      };
      if (apiKey.trim()) payload.apiKey = apiKey.trim();
      const res = await engineCall<{ modelCount?: number; modelIds?: string[] }>(method, payload);
      const ids = res.modelIds ?? [];
      setRemoteModels(ids);
      setRemoteOpen(true);
      setRemoteSearch('');
      const prefix = method === 'provider.test' ? '连接成功，返回' : '已拉取';
      setStatus('ok', `${prefix} ${ids.length} 个模型。`);
    } catch (err) {
      setStatus('err', err instanceof ProtocolError ? err.message : '连接失败，请检查 Base URL 与 API Key。');
    } finally {
      setBusy(false);
    }
  };

  const toggleRemoteModel = (id: string) => {
    setModels((prev) => {
      if (prev.some((m) => m.id === id)) {
        return prev.filter((m) => m.id !== id);
      }
      return [...prev, createDefaultModel(id)];
    });
  };

  const selectAllFilteredRemote = () => {
    setModels((prev) => {
      const existing = new Set(prev.map((m) => m.id));
      const added: ProviderModelConfig[] = [];
      for (const id of filteredRemoteModels) {
        if (!existing.has(id)) added.push(createDefaultModel(id));
      }
      return [...prev, ...added];
    });
  };

  const saveProvider = async () => {
    const trimmedName = name.trim();
    const trimmedUrl = baseUrl.trim();
    if (!trimmedName) {
      setStatus('err', '请先填写提供商显示名称。');
      return;
    }
    if (!trimmedUrl) {
      setStatus('err', '请先填写 Base URL。');
      return;
    }
    const cleanModels = models
      .map((m) => ({
        id: m.id.trim(),
        name: m.name.trim(),
        supportsImage: Boolean(m.supportsImage),
        supportsReasoning: Boolean(m.supportsReasoning),
        reasoningEffort: m.reasoningEffort || '',
        reasoningLevels: m.reasoningLevels || [],
        contextWindow: Number(m.contextWindow) || 0,
        maxOutputTokens: Number(m.maxOutputTokens) || 0,
        useResponsesApi: Boolean(m.useResponsesApi),
      }))
      .filter((m) => m.id.length > 0);

    setBusy(true);
    setStatus('info', '正在保存提供商配置…');
    try {
      const payload: Record<string, unknown> = {
        id: draftId,
        name: trimmedName,
        baseUrl: trimmedUrl,
        models: cleanModels,
        clearApiKey: clearKey,
      };
      if (apiKey.trim() && !clearKey) payload.apiKey = apiKey.trim();
      const updated = await engineCall<EngineConfig>('provider.save', payload);
      applyConfig(updated, draftId);
      await onEngineConfigChanged();
      setStatus('ok', `已保存「${trimmedName}」（共 ${cleanModels.length} 个模型）。`);
    } catch (err) {
      setStatus('err', err instanceof Error ? err.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const removeProvider = async () => {
    if (!activeProvider) return;
    setBusy(true);
    try {
      const updated = await engineCall<EngineConfig>('provider.remove', { id: activeProvider.id });
      applyConfig(updated);
      await onEngineConfigChanged();
      setStatus('ok', '已删除该提供商。');
    } catch (err) {
      setStatus('err', err instanceof Error ? err.message : '删除失败');
    } finally {
      setBusy(false);
    }
  };

  const saveSearch = async () => {
    setBusy(true);
    try {
      const updated = await engineCall<EngineConfig>('search.settings.set', {
        enabled: searchEnabled,
        provider: searchProvider,
      });
      applyConfig(updated, selectedId);
      await onEngineConfigChanged();
      setStatus('ok', '搜索设置已保存。');
    } catch (err) {
      setStatus('err', err instanceof Error ? err.message : '保存搜索设置失败');
    } finally {
      setBusy(false);
    }
  };

  const chooseWorkspaceRoot = async () => {
    try {
      const selected = await pickDirectory();
      if (!selected) return;
      setBusy(true);
      const updated = await engineCall<EngineConfig>('workspace.root.set', { root: selected });
      setConfig(updated);
      await onEngineConfigChanged();
      setStatus('ok', `默认保存位置已设置为 ${updated.workspaceRoot || selected}，之后新建的未选项目对话将保存到该文件夹。`);
    } catch (err) {
      setStatus('err', err instanceof Error ? err.message : '保存默认保存位置失败');
    } finally {
      setBusy(false);
    }
  };

  const resetWorkspaceRoot = async () => {
    setBusy(true);
    try {
      const updated = await engineCall<EngineConfig>('workspace.root.set', { root: '' });
      setConfig(updated);
      await onEngineConfigChanged();
      setStatus('ok', '已恢复为行舟内置工作区。');
    } catch (err) {
      setStatus('err', err instanceof Error ? err.message : '恢复默认保存位置失败');
    } finally {
      setBusy(false);
    }
  };

  const workspaceRoot = config?.workspaceRoot || '';

  const tabTitle = tab === 'providers' ? '模型提供商' : tab === 'search' ? '联网搜索' : '常规与外观';

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="settings-modal" onMouseDown={(e) => e.stopPropagation()}>
        <aside className="settings-nav">
          <div className="settings-nav-title">设置</div>
          <button
            type="button"
            className={`settings-nav-item ${tab === 'providers' ? 'active' : ''}`}
            onClick={() => setTab('providers')}
            disabled={!providerSettingsEnabled}
          >
            <IconCpu />
            <span>模型提供商</span>
          </button>
          <button
            type="button"
            className={`settings-nav-item ${tab === 'search' ? 'active' : ''}`}
            onClick={() => setTab('search')}
            disabled={!providerSettingsEnabled}
          >
            <IconGlobe />
            <span>联网搜索</span>
          </button>
          <button
            type="button"
            className={`settings-nav-item ${tab === 'general' ? 'active' : ''}`}
            onClick={() => setTab('general')}
          >
            <IconSliders />
            <span>常规</span>
          </button>
        </aside>

        <section className="settings-content">
          {/* 独立固定顶栏，彻底避免关闭按钮遮挡滚动正文 */}
          <header className="settings-header">
            <h2>{tabTitle}</h2>
            <button type="button" className="icon-btn" onClick={onClose} title="关闭设置">
              <IconClose />
            </button>
          </header>

          <div className="settings-scroll">
            {tab === 'providers' && (
              <div className="settings-pane">
                {/* 已有提供商切换条 + 新建 */}
                <div className="provider-pills-bar">
                  {(config?.providers || []).map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={`provider-pill ${selectedId === p.id ? 'active' : ''}`}
                      disabled={busy}
                      onClick={() => config && fillProvider(config, p.id)}
                    >
                      <span>{p.name}</span>
                      <small>{p.models.length}</small>
                    </button>
                  ))}
                  <button
                    type="button"
                    className={`provider-pill new-pill ${selectedId === '' ? 'active' : ''}`}
                    disabled={busy}
                    onClick={() => config && fillProvider(config, '')}
                  >
                    <IconPlus className="ico sm" />
                    <span>新建提供商</span>
                  </button>
                </div>

                {/* 仅在新建时展示快捷模板，避免编辑已有提供商时产生歧义 */}
                {selectedId === '' && (
                  <div className="preset-bar">
                    <span>常用模板：</span>
                    {PROVIDER_PRESETS.map((p) => (
                      <button
                        key={p.key}
                        type="button"
                        className="preset-chip"
                        disabled={busy}
                        onClick={() => applyPreset(p)}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                )}

                {/* 接口连接配置卡片 */}
                <div className="settings-card">
                  <div className="form-grid">
                    <label>显示名称</label>
                    <input
                      type="text"
                      value={name}
                      disabled={busy}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="例如 本机中转、DeepSeek、OpenAI"
                    />

                    <label>Base URL</label>
                    <input
                      type="text"
                      value={baseUrl}
                      disabled={busy}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      placeholder="https://api.openai.com/v1"
                    />

                    <label>API Key</label>
                    <div className="key-input-row">
                      <div className="key-input-box">
                        <input
                          type={showKey ? 'text' : 'password'}
                          value={apiKey}
                          disabled={busy || clearKey}
                          onChange={(e) => setApiKey(e.target.value)}
                          placeholder={
                            activeProvider?.needsApiKey
                              ? '请重新输入一次并保存'
                              : activeProvider?.hasApiKey
                                ? '本地已保存，留空保留原密钥'
                                : '输入后保存到本地文件'
                          }
                        />
                        <button
                          type="button"
                          className="eye-btn"
                          onClick={() => setShowKey((v) => !v)}
                          title={showKey ? '隐藏 API Key' : '显示 API Key'}
                        >
                          {showKey ? <IconEye /> : <IconEyeOff />}
                        </button>
                      </div>
                      <button
                        type="button"
                        className="btn-outline"
                        disabled={busy}
                        onClick={() => void probe('provider.test')}
                      >
                        测试连接
                      </button>
                    </div>

                    {(activeProvider?.hasApiKey || activeProvider?.needsApiKey) && (
                      <>
                        <span />
                        <label className="checkbox-inline">
                          <input
                            type="checkbox"
                            checked={clearKey}
                            disabled={busy}
                            onChange={(e) => setClearKey(e.target.checked)}
                          />
                          <span>{activeProvider.needsApiKey ? '此提供商无需密钥' : '清除已保存的密钥'}</span>
                        </label>
                      </>
                    )}
                  </div>
                </div>

                {/* 模型管理卡片：可视化拉取列表 + 紧凑模型行（点击编辑弹出图 3 风格弹窗） */}
                <div className="settings-card">
                  <div className="models-card-head">
                    <div className="models-card-title">
                      <strong>模型列表</strong>
                      <span>已选 {models.length} 个</span>
                    </div>
                    <div className="models-card-actions">
                      <button
                        type="button"
                        className="btn-outline sm"
                        disabled={busy}
                        onClick={() => void probe('provider.models')}
                      >
                        <IconRefresh className="ico sm" />
                        <span>拉取模型列表</span>
                      </button>
                      <button
                        type="button"
                        className="btn-outline sm"
                        disabled={busy}
                        onClick={() => setEditingModel({ index: null, data: createDefaultModel('') })}
                      >
                        <IconPlus className="ico sm" />
                        <span>手动添加</span>
                      </button>
                    </div>
                  </div>

                  {/* 拉取出来的远端模型多选区：全部展示、支持搜索、一键勾选添加 */}
                  {remoteOpen && (
                    <div className="remote-picker-box">
                      <div className="remote-picker-bar">
                        <label className="remote-search-input">
                          <IconSearch className="ico sm" />
                          <input
                            type="text"
                            value={remoteSearch}
                            onChange={(e) => setRemoteSearch(e.target.value)}
                            placeholder={`搜索远端模型（共 ${remoteModels.length} 个）…`}
                          />
                        </label>
                        {filteredRemoteModels.length > 0 && (
                          <button type="button" className="btn-ghost sm" onClick={selectAllFilteredRemote}>
                            全部勾选
                          </button>
                        )}
                        <button type="button" className="btn-ghost sm" onClick={() => setRemoteOpen(false)}>
                          收起
                        </button>
                      </div>

                      {filteredRemoteModels.length === 0 ? (
                        <div className="remote-picker-empty">
                          {remoteModels.length === 0 ? '服务端未返回任何模型，可点击「手动添加」。' : '没有匹配的模型'}
                        </div>
                      ) : (
                        <div className="remote-picker-list">
                          {filteredRemoteModels.map((id) => {
                            const checked = configuredIds.has(id);
                            return (
                              <button
                                key={id}
                                type="button"
                                className={`remote-model-row ${checked ? 'checked' : ''}`}
                                onClick={() => toggleRemoteModel(id)}
                              >
                                <span className={`remote-check-box ${checked ? 'on' : ''}`}>
                                  {checked ? '✓' : ''}
                                </span>
                                <span className="remote-model-id">{id}</span>
                                <span className="remote-model-action">{checked ? '已添加' : '+ 选择'}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {/* 已配置模型紧凑列表：点铅笔打开独立「编辑模型」弹窗 */}
                  {models.length === 0 ? (
                    <div className="model-empty">
                      点击右上角「拉取模型列表」直接勾选，或点「手动添加」配置模型。
                    </div>
                  ) : (
                    <div className="compact-model-list">
                      {models.map((m, idx) => {
                        const displayName = m.name && m.name !== m.id ? m.name : m.id;
                        const effortLabel = REASONING_TIERS.find((t) => t.value === m.reasoningEffort)?.label;
                        const winTag = formatTokenLimit(m.contextWindow);
                        const outTag = formatTokenLimit(m.maxOutputTokens);
                        return (
                          <div key={`${m.id}-${idx}`} className="compact-model-row">
                            <div className="compact-model-info">
                              <div className="compact-model-name">{displayName}</div>
                              {m.name && m.name !== m.id && <div className="compact-model-id">{m.id}</div>}
                            </div>

                            <div className="compact-model-tags">
                              {m.supportsImage && <span className="m-tag">视觉</span>}
                              {m.useResponsesApi && <span className="m-tag">Responses</span>}
                              {(m.supportsReasoning || m.reasoningEffort) && (
                                <span className="m-tag accent">
                                  思考{effortLabel && m.reasoningEffort ? `·${effortLabel}` : ''}
                                </span>
                              )}
                              {winTag && <span className="m-tag mono">{winTag}</span>}
                              {outTag && <span className="m-tag mono">出 {outTag}</span>}
                            </div>

                            <div className="compact-model-ops">
                              <button
                                type="button"
                                className="icon-btn sm"
                                title="编辑模型能力与思考强度"
                                onClick={() => setEditingModel({ index: idx, data: { ...m } })}
                              >
                                <IconEdit className="ico sm" />
                              </button>
                              <button
                                type="button"
                                className="icon-btn sm danger"
                                title="移除该模型"
                                onClick={() => setModels((prev) => prev.filter((_, i) => i !== idx))}
                              >
                                <IconTrash className="ico sm" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}

            {tab === 'search' && (
              <div className="settings-pane">
                <p className="settings-sub">有项目与无项目对话均可使用联网搜索，来源链接自动附在回复下方。</p>
                <div className="settings-card">
                  <div className="form-grid">
                    <label>开关</label>
                    <label className="checkbox-inline">
                      <input
                        type="checkbox"
                        checked={searchEnabled}
                        disabled={busy}
                        onChange={(e) => setSearchEnabled(e.target.checked)}
                      />
                      <span>启用联网搜索</span>
                    </label>

                    <label>搜索服务</label>
                    <select value={searchProvider} disabled={busy} onChange={(e) => setSearchProvider(e.target.value)}>
                      <option value="bing">Bing RSS（默认，免密钥）</option>
                      <option value="brave">Brave Search（使用环境变量密钥）</option>
                    </select>
                  </div>
                </div>
              </div>
            )}

            {tab === 'general' && (
              <div className="settings-pane">
                <p className="settings-sub">调节界面与代码字号、阅读宽度、发送快捷键及工具过程默认展开状态，立即生效并自动保存。</p>
                {providerSettingsEnabled && (
                  <div className="settings-card">
                    <div className="models-card-head">
                      <div className="models-card-title">
                        <strong>默认保存位置</strong>
                        <span>未选择项目的对话</span>
                      </div>
                    </div>
                    <div className="workspace-root-row">
                      <div
                        className={`workspace-root-path ${workspaceRoot ? '' : 'empty'}`}
                        title={workspaceRoot || '默认（行舟应用数据目录内的聊天工作区）'}
                      >
                        {workspaceRoot || '默认（行舟应用数据目录内的聊天工作区）'}
                      </div>
                      <button type="button" className="btn-outline" disabled={busy} onClick={() => void chooseWorkspaceRoot()}>
                        选择文件夹
                      </button>
                      {workspaceRoot && (
                        <button type="button" className="btn-ghost" disabled={busy} onClick={() => void resetWorkspaceRoot()}>
                          恢复默认
                        </button>
                      )}
                    </div>
                    <p className="workspace-root-note">
                      未选择项目的对话会把生成文件保存到所选文件夹下的「日期 / 对话 ID」子目录。修改后仅对之后新建的对话生效，已有对话保持原目录。
                    </p>
                  </div>
                )}
                <div className="settings-card">
                  <div className="form-grid">
                    <label>界面字号</label>
                    <div className="segmented-group">
                      {[
                        { label: '12px', value: 12 },
                        { label: '13px', value: 13 },
                        { label: '14px', value: 14 },
                        { label: '15px', value: 15 },
                      ].map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          className={uiPrefs.fontSize === opt.value ? 'active' : ''}
                          onClick={() => onUpdateUiPrefs({ ...uiPrefs, fontSize: opt.value })}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>

                    <label>代码字号</label>
                    <div className="segmented-group">
                      {[
                        { label: '11px', value: 11 },
                        { label: '12px', value: 12 },
                        { label: '13px', value: 13 },
                        { label: '14px', value: 14 },
                      ].map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          className={uiPrefs.codeFontSize === opt.value ? 'active' : ''}
                          onClick={() => onUpdateUiPrefs({ ...uiPrefs, codeFontSize: opt.value })}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>

                    <label>阅读列宽</label>
                    <div className="segmented-group">
                      {[
                        { label: '紧凑 680', value: 680 },
                        { label: '标准 780', value: 780 },
                        { label: '宽屏 980', value: 980 },
                      ].map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          className={uiPrefs.readingWidth === opt.value ? 'active' : ''}
                          onClick={() => onUpdateUiPrefs({ ...uiPrefs, readingWidth: opt.value })}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>

                    <label>发送按键</label>
                    <div className="segmented-group">
                      {[
                        { label: 'Enter 发送', value: 'enter' as const },
                        { label: '⌘+Enter 发送', value: 'mod-enter' as const },
                      ].map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          className={uiPrefs.sendKey === opt.value ? 'active' : ''}
                          onClick={() => onUpdateUiPrefs({ ...uiPrefs, sendKey: opt.value })}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>

                    <label>工具过程</label>
                    <label className="checkbox-inline">
                      <input
                        type="checkbox"
                        checked={uiPrefs.expandToolSteps}
                        onChange={(e) => onUpdateUiPrefs({ ...uiPrefs, expandToolSteps: e.target.checked })}
                      />
                      <span>默认展开每轮对话中的工具调用步骤</span>
                    </label>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* 固定底部操作栏：保存/删除按钮始终可见，不再随长列表滚走 */}
          <footer className="settings-footer">
            <span className={`settings-status lv-${statusLevel}`}>{statusText}</span>
            <div className="settings-footer-actions">
              {tab === 'providers' && (
                <>
                  {activeProvider && (
                    <button
                      type="button"
                      className="btn-danger"
                      disabled={busy}
                      onClick={() => void removeProvider()}
                    >
                      删除提供商
                    </button>
                  )}
                  <button type="button" className="btn-primary" disabled={busy} onClick={() => void saveProvider()}>
                    保存提供商
                  </button>
                </>
              )}
              {tab === 'search' && (
                <button type="button" className="btn-primary" disabled={busy} onClick={() => void saveSearch()}>
                  保存搜索设置
                </button>
              )}
              {tab === 'general' && (
                <button
                  type="button"
                  className="btn-outline"
                  onClick={() => {
                    onUpdateUiPrefs(DEFAULT_UI_PREFS);
                    setStatus('ok', '已恢复常规与外观默认设置。');
                  }}
                >
                  恢复默认
                </button>
              )}
              <button type="button" className="btn-outline" onClick={onClose}>
                完成
              </button>
            </div>
          </footer>
        </section>
      </div>

      {/* 独立「编辑模型」子弹窗（参考简洁深色卡片风格） */}
      {editingModel && (
        <ModelEditorDialog
          initial={editingModel.data}
          isNew={editingModel.index === null}
          existingIds={configuredIds}
          onClose={() => setEditingModel(null)}
          onSave={(saved) => {
            setModels((prev) => {
              if (editingModel.index === null) return [...prev, saved];
              return prev.map((row, idx) => (idx === editingModel.index ? saved : row));
            });
            setEditingModel(null);
            setStatus('info', `已更新模型「${saved.name || saved.id}」，请点击右下角「保存提供商」生效。`);
          }}
        />
      )}
    </div>
  );
}
