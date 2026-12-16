/** 原生 macOS 双栏极简设置弹窗：模型提供商（钥匙串/显隐眼睛/拉取远端模型/测试连接）、联网搜索、常规外观。 */

import { useCallback, useEffect, useState } from 'react';
import { ProtocolError, engineCall } from '../bridge';
import { REASONING_TIERS } from '../types';
import type { EngineConfig, ProviderModelConfig, UiPrefs } from '../types';
import { IconClose, IconCpu, IconEye, IconEyeOff, IconGlobe, IconSliders, IconTrash } from './Icons';

type SettingsTab = 'providers' | 'search' | 'general';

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
  const [statusText, setStatusText] = useState(
    providerSettingsEnabled ? '' : '模拟模式下仅可调整「常规」外观；本地核心模式支持管理提供商与系统钥匙串。',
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
  const [remoteModels, setRemoteModels] = useState<string[]>([]);
  const [pickedRemote, setPickedRemote] = useState('');

  // 搜索表单状态
  const [searchEnabled, setSearchEnabled] = useState(true);
  const [searchProvider, setSearchProvider] = useState('bing');

  const fillProvider = useCallback((cfg: EngineConfig, targetId: string) => {
    const found = cfg.providers.find((p) => p.id === targetId);
    if (found) {
      setSelectedId(found.id);
      setDraftId(found.id);
      setName(found.name);
      setBaseUrl(found.baseUrl || 'https://api.openai.com/v1');
      setModels(found.models.map((m) => ({ ...m })));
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
    setPickedRemote('');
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
        setStatusText(err instanceof Error ? err.message : '读取设置失败');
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
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [onClose]);

  const activeProvider = config?.providers.find((p) => p.id === selectedId) || null;
  const keychainAvailable = Boolean(config?.keychainAvailable);

  const probe = async (method: 'provider.test' | 'provider.models') => {
    setBusy(true);
    setStatusText(method === 'provider.test' ? '正在测试连接…' : '正在拉取远端模型列表…');
    try {
      const payload: Record<string, unknown> = {
        id: clearKey ? '' : draftId,
        baseUrl: baseUrl.trim(),
      };
      if (apiKey.trim()) payload.apiKey = apiKey.trim();
      const res = await engineCall<{ modelCount?: number; modelIds?: string[] }>(method, payload);
      if (method === 'provider.test') {
        setStatusText(`连接成功，提供商返回 ${res.modelCount ?? 0} 个模型。`);
      } else {
        const ids = Array.isArray(res.modelIds) ? res.modelIds : [];
        setRemoteModels(ids);
        setPickedRemote(ids[0] || '');
        setStatusText(`已拉取 ${ids.length} 个远端模型，可一键加入下方列表。`);
      }
    } catch (err) {
      setStatusText(err instanceof ProtocolError ? err.message : '连接探测失败，请检查地址与 API Key。');
    } finally {
      setBusy(false);
    }
  };

  const saveProvider = async () => {
    setBusy(true);
    setStatusText('正在保存提供商配置…');
    try {
      const payload: Record<string, unknown> = {
        id: draftId,
        name: name.trim(),
        baseUrl: baseUrl.trim(),
        models: models.map((m) => ({
          id: m.id.trim(),
          name: m.name.trim(),
          supportsImage: Boolean(m.supportsImage),
          reasoningEffort: m.reasoningEffort || '',
          contextWindow: Number(m.contextWindow) || 0,
        })),
        clearApiKey: clearKey,
      };
      if (apiKey.trim() && !clearKey) payload.apiKey = apiKey.trim();
      const updated = await engineCall<EngineConfig>('provider.save', payload);
      applyConfig(updated, draftId);
      await onEngineConfigChanged();
      setStatusText('提供商设置已保存。');
    } catch (err) {
      setStatusText(err instanceof Error ? err.message : '保存失败');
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
      setStatusText('已删除该提供商。');
    } catch (err) {
      setStatusText(err instanceof Error ? err.message : '删除失败');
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
      setStatusText('搜索设置已保存。');
    } catch (err) {
      setStatusText(err instanceof Error ? err.message : '保存搜索设置失败');
    } finally {
      setBusy(false);
    }
  };

  const addModelRow = (id = '') => {
    if (id && models.some((m) => m.id === id)) return;
    setModels((prev) => [
      ...prev,
      { id, name: '', supportsImage: true, reasoningEffort: '', contextWindow: 128000 },
    ]);
  };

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
          <div className="settings-top-close">
            <button type="button" className="icon-btn" onClick={onClose} title="关闭设置">
              <IconClose />
            </button>
          </div>

          <div className="settings-scroll">
            {tab === 'providers' && (
              <div className="settings-pane">
                <h2>模型提供商</h2>
                <p className="settings-sub">
                  支持任意 OpenAI 兼容接口（OpenAI、DeepSeek、Ollama、本机中转），API Key 仅保存在 macOS 系统钥匙串。
                </p>

                <div className="settings-card">
                  <div className="form-grid">
                    <label>当前提供商</label>
                    <select
                      value={selectedId}
                      disabled={busy}
                      onChange={(e) => config && fillProvider(config, e.target.value)}
                    >
                      <option value="">＋ 新建提供商</option>
                      {(config?.providers || []).map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>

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
                          disabled={busy || !keychainAvailable || clearKey}
                          onChange={(e) => setApiKey(e.target.value)}
                          placeholder={
                            !keychainAvailable
                              ? '此构建未启用 macOS 钥匙串'
                              : activeProvider?.hasApiKey
                                ? '钥匙串已保存，留空保留原密钥'
                                : '输入后写入系统钥匙串'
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

                    {activeProvider?.hasApiKey && (
                      <>
                        <span />
                        <label className="checkbox-inline">
                          <input
                            type="checkbox"
                            checked={clearKey}
                            disabled={busy}
                            onChange={(e) => setClearKey(e.target.checked)}
                          />
                          <span>清除钥匙串中已保存的密钥</span>
                        </label>
                      </>
                    )}
                  </div>
                </div>

                <div className="settings-card">
                  <div className="remote-toolbar">
                    <select
                      value={pickedRemote}
                      disabled={busy || remoteModels.length === 0}
                      onChange={(e) => setPickedRemote(e.target.value)}
                    >
                      {remoteModels.length === 0 ? (
                        <option value="">点击右侧「拉取模型」获取远端列表…</option>
                      ) : (
                        remoteModels.map((id) => (
                          <option key={id} value={id}>
                            {id}
                          </option>
                        ))
                      )}
                    </select>
                    <button
                      type="button"
                      className="btn-outline"
                      disabled={busy}
                      onClick={() => void probe('provider.models')}
                    >
                      拉取模型
                    </button>
                    <button
                      type="button"
                      className="btn-outline"
                      disabled={busy || !pickedRemote}
                      onClick={() => addModelRow(pickedRemote)}
                    >
                      添加所选
                    </button>
                    <button type="button" className="btn-outline" disabled={busy} onClick={() => addModelRow('')}>
                      + 自定义
                    </button>
                  </div>

                  {models.length === 0 ? (
                    <div className="model-empty">暂未添加模型，请点击「拉取模型」或「+ 自定义」。</div>
                  ) : (
                    <div className="model-list">
                      {models.map((m, idx) => (
                        <div key={idx} className="model-item-card">
                          <div className="model-item-grid">
                            <div>
                              <span className="mini-label">模型 ID</span>
                              <input
                                type="text"
                                value={m.id}
                                placeholder="例如 deepseek-v4.1-flash"
                                onChange={(e) =>
                                  setModels((prev) =>
                                    prev.map((row, i) => (i === idx ? { ...row, id: e.target.value } : row)),
                                  )
                                }
                              />
                            </div>
                            <div>
                              <span className="mini-label">显示名称</span>
                              <input
                                type="text"
                                value={m.name}
                                placeholder="可选"
                                onChange={(e) =>
                                  setModels((prev) =>
                                    prev.map((row, i) => (i === idx ? { ...row, name: e.target.value } : row)),
                                  )
                                }
                              />
                            </div>
                            <div>
                              <span className="mini-label">推理等级</span>
                              <select
                                value={m.reasoningEffort}
                                onChange={(e) =>
                                  setModels((prev) =>
                                    prev.map((row, i) =>
                                      i === idx ? { ...row, reasoningEffort: e.target.value } : row,
                                    ),
                                  )
                                }
                              >
                                {REASONING_TIERS.map((t) => (
                                  <option key={t.value || 'def'} value={t.value}>
                                    {t.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                            <div>
                              <span className="mini-label">上下文窗口</span>
                              <input
                                type="number"
                                min={0}
                                max={10_000_000}
                                value={m.contextWindow || ''}
                                placeholder="例如 128000"
                                onChange={(e) =>
                                  setModels((prev) =>
                                    prev.map((row, i) =>
                                      i === idx ? { ...row, contextWindow: Number(e.target.value) || 0 } : row,
                                    ),
                                  )
                                }
                              />
                            </div>
                          </div>
                          <div className="model-item-foot">
                            <label className="checkbox-inline">
                              <input
                                type="checkbox"
                                checked={m.supportsImage}
                                onChange={(e) =>
                                  setModels((prev) =>
                                    prev.map((row, i) =>
                                      i === idx ? { ...row, supportsImage: e.target.checked } : row,
                                    ),
                                  )
                                }
                              />
                              <span>支持视觉贴图</span>
                            </label>
                            <button
                              type="button"
                              className="icon-btn danger"
                              title="移除该模型"
                              onClick={() => setModels((prev) => prev.filter((_, i) => i !== idx))}
                            >
                              <IconTrash />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="settings-actions-row">
                  <button
                    type="button"
                    className="btn-danger"
                    disabled={busy || !activeProvider}
                    onClick={() => void removeProvider()}
                  >
                    删除提供商
                  </button>
                  <button type="button" className="btn-primary" disabled={busy} onClick={() => void saveProvider()}>
                    保存提供商
                  </button>
                </div>
              </div>
            )}

            {tab === 'search' && (
              <div className="settings-pane">
                <h2>联网搜索</h2>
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
                <div className="settings-actions-row end">
                  <button type="button" className="btn-primary" disabled={busy} onClick={() => void saveSearch()}>
                    保存搜索设置
                  </button>
                </div>
              </div>
            )}

            {tab === 'general' && (
              <div className="settings-pane">
                <h2>常规与外观</h2>
                <p className="settings-sub">调节界面字号与对话阅读宽度，立即生效并自动保存。</p>
                <div className="settings-card">
                  <div className="form-grid">
                    <label>界面字号</label>
                    <div className="segmented-group">
                      {[
                        { label: '紧凑 12px', value: 12 },
                        { label: '标准 13px', value: 13 },
                        { label: '舒适 14px', value: 14 },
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

                    <label>阅读列宽</label>
                    <div className="segmented-group">
                      {[
                        { label: '标准 780px', value: 780 },
                        { label: '宽屏 920px', value: 920 },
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
                  </div>
                </div>
              </div>
            )}
          </div>

          <footer className="settings-footer">
            <span className="settings-status">{statusText}</span>
            <button type="button" className="btn-outline" onClick={onClose}>
              完成
            </button>
          </footer>
        </section>
      </div>
    </div>
  );
}
