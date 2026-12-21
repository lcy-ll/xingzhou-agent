/** 原生 macOS 双栏设置弹窗：提供商管理、可视化可搜索拉取模型多选列表、图 3 风格独立「编辑模型」弹窗、联网搜索与常规外观。 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ProtocolError, engineCall, pickDirectory } from '../bridge';
import { DEFAULT_UI_PREFS } from '../hooks/useEngine';
import { REASONING_TIERS } from '../types';
import type { EngineConfig, ProviderModelConfig, UiPrefs } from '../types';
import {
  IconBot,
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
  IconTarget,
  IconTrash,
} from './Icons';

import { AgentSettings } from './AgentSettings';
import { SshSettingsPanel } from '../features/ssh/SshSettingsPanel';
import { WorkflowSettingsPanel } from './WorkflowSettingsPanel';

/** 设置弹窗左侧导航标签页类型。 */
type SettingsTab = 'providers' | 'search' | 'general' | 'agent' | 'workflow' | 'ssh';

/** 常用模型提供商快捷预设模板。 */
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

import { createDefaultModel, formatTokenLimit, ModelEditorDialog } from './ModelEditorDialog';

// 规范化模型行：统一字段与顺序，用于保存载荷以及自动保存前的等值比较
function normalizeModelRows(rows: ProviderModelConfig[]) {
  return rows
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
}

/** 设置弹窗属性。 */
interface SettingsModalProps {
  providerSettingsEnabled: boolean;
  engineVersion?: string;
  uiPrefs: UiPrefs;
  onUpdateUiPrefs: (next: UiPrefs) => void;
  onEngineConfigChanged: () => Promise<void>;
  onSshServersChanged?: () => void;
  onRestartEngine?: () => Promise<void>;
  onClose: () => void;
}

/** 应用全局设置弹窗，涵盖模型提供商、联网搜索、常规外观、智能体工具与 SSH 服务器配置。 */
export function SettingsModal({
  providerSettingsEnabled,
  engineVersion,
  uiPrefs,
  onUpdateUiPrefs,
  onEngineConfigChanged,
  onSshServersChanged,
  onRestartEngine,
  onClose,
}: SettingsModalProps) {
  const [tab, setTab] = useState<SettingsTab>(providerSettingsEnabled ? 'providers' : 'general');
  const [agentDirty, setAgentDirty] = useState(false);
  const [workflowDirty, setWorkflowDirty] = useState(false);
  const agentSaveRef = useRef<(() => Promise<boolean>) | null>(null);
  const workflowSaveRef = useRef<(() => Promise<boolean>) | null>(null);
  const providerSaveRef = useRef<(() => Promise<boolean>) | null>(null);
  const closingRef = useRef(false);
  const [closing, setClosing] = useState(false);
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

  // 更新底栏状态提示等级与文案
  const setStatus = (level: 'info' | 'ok' | 'err', text: string) => {
    setStatusLevel(level);
    setStatusText(text);
  };

  // 将指定提供商配置回填到右侧表单，未命中时重置为新建状态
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

  // 同步引擎配置到本地表单，并尽量保持当前选中的提供商不变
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

  // 关闭设置前保存智能体与工作流页未保存的改动，任一保存失败则保持弹窗并显示错误。
  const closeSettings = useCallback(async () => {
    if (closingRef.current) return;
    const pendingSaves: (() => Promise<boolean>)[] = [];
    if (agentDirty && agentSaveRef.current) pendingSaves.push(agentSaveRef.current);
    if (workflowDirty && workflowSaveRef.current) pendingSaves.push(workflowSaveRef.current);
    if (providerSaveRef.current) pendingSaves.push(providerSaveRef.current);
    if (pendingSaves.length === 0) {
      onClose();
      return;
    }
    closingRef.current = true;
    setClosing(true);
    try {
      for (const save of pendingSaves) {
        const ok = await save();
        if (!ok) return;
      }
      setAgentDirty(false);
      setWorkflowDirty(false);
    } finally {
      closingRef.current = false;
      setClosing(false);
    }
    onClose();
  }, [agentDirty, workflowDirty, onClose]);

  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (editingModel) setEditingModel(null);
      else void closeSettings();
    };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [editingModel, closeSettings]);

  const activeProvider = config?.providers.find((p) => p.id === selectedId) || null;
  const configuredIds = useMemo(() => new Set(models.map((m) => m.id)), [models]);

  // 当前表单对应的已保存提供商（新建时为 null）
  const savedProvider = useMemo(
    () => config?.providers.find((p) => p.id === draftId) || null,
    [config, draftId],
  );

  // 提供商连接表单是否存在未保存改动（名称 / Base URL / API Key / 清除密钥 / 新建表单内容）。
  const defaultBaseUrl = 'https://api.openai.com/v1';
  const providerDirty = useMemo(() => {
    if (!providerSettingsEnabled) return false;
    if (savedProvider) {
      return (
        name.trim() !== savedProvider.name ||
        baseUrl.trim() !== (savedProvider.baseUrl || defaultBaseUrl) ||
        apiKey.trim() !== '' ||
        clearKey
      );
    }
    return (
      name.trim() !== '' ||
      apiKey.trim() !== '' ||
      models.length > 0 ||
      (baseUrl.trim() !== '' && baseUrl.trim() !== defaultBaseUrl)
    );
  }, [providerSettingsEnabled, savedProvider, name, baseUrl, apiKey, clearKey, models]);
  const autoSaveTimer = useRef<number | undefined>(undefined);
  const autoSaveQueue = useRef<Promise<void>>(Promise.resolve());
  const onConfigChangedRef = useRef(onEngineConfigChanged);

  useEffect(() => {
    onConfigChangedRef.current = onEngineConfigChanged;
  }, [onEngineConfigChanged]);

  // 模型列表增删改后自动保存到当前已保存的提供商（连接信息未改动时），
  // 避免忘记点「保存提供商」时因关闭设置或重启应用导致模型配置丢失。
  useEffect(() => {
    if (!providerSettingsEnabled || busy || !savedProvider) return;
    if (name.trim() !== savedProvider.name || baseUrl.trim() !== savedProvider.baseUrl || apiKey.trim() !== '' || clearKey) return;
    const snapshot = normalizeModelRows(models);
    if (JSON.stringify(snapshot) === JSON.stringify(normalizeModelRows(savedProvider.models))) return;
    window.clearTimeout(autoSaveTimer.current);
    autoSaveTimer.current = window.setTimeout(() => {
      autoSaveQueue.current = autoSaveQueue.current.then(async () => {
        try {
          const updated = await engineCall<EngineConfig>('provider.save', {
            id: savedProvider.id,
            name: savedProvider.name,
            baseUrl: savedProvider.baseUrl,
            models: snapshot,
            clearApiKey: false,
          });
          setConfig(updated);
          await onConfigChangedRef.current();
          setStatus('ok', `已自动保存「${savedProvider.name}」的模型列表（共 ${snapshot.length} 个模型）。`);
        } catch (err) {
          setStatus('err', err instanceof Error ? err.message : '模型列表自动保存失败');
        }
      });
    }, 350);
    return () => window.clearTimeout(autoSaveTimer.current);
  }, [models, name, baseUrl, apiKey, clearKey, busy, savedProvider, providerSettingsEnabled]);

  const filteredRemoteModels = useMemo(() => {
    const kw = remoteSearch.trim().toLowerCase();
    if (!kw) return remoteModels;
    return remoteModels.filter((id) => id.toLowerCase().includes(kw));
  }, [remoteModels, remoteSearch]);

  // 套用常用提供商模板以快速填写新建表单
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

  // 调用引擎测试提供商连通性或拉取远端模型清单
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

  // 在当前提供商的已选模型列表中切换指定远端模型 ID
  const toggleRemoteModel = (id: string) => {
    setModels((prev) => {
      if (prev.some((m) => m.id === id)) {
        return prev.filter((m) => m.id !== id);
      }
      return [...prev, createDefaultModel(id)];
    });
  };

  // 将当前搜索过滤后的全部远端模型一键加入已选列表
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

  // 校验表单并将提供商及模型列表持久化到引擎配置；返回是否保存成功。
  const persistProvider = async (): Promise<boolean> => {
    const trimmedName = name.trim();
    const trimmedUrl = baseUrl.trim();
    if (!trimmedName) {
      setStatus('err', '请先填写提供商显示名称。');
      return false;
    }
    if (!trimmedUrl) {
      setStatus('err', '请先填写 Base URL。');
      return false;
    }
    const cleanModels = normalizeModelRows(models);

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
      return true;
    } catch (err) {
      setStatus('err', err instanceof Error ? err.message : '保存失败');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveProvider = async () => {
    await persistProvider();
  };

  // 供关闭设置前调用：仅在连接字段有改动且表单可保存时写入；新建表单不完整时直接放行关闭。
  providerSaveRef.current = async () => {
    if (!providerDirty) return true;
    if (!name.trim() || !baseUrl.trim()) return true;
    return persistProvider();
  };

  // 切换提供商或新建前保存当前可保存的草稿，避免修改静默丢失。
  const switchProvider = async (targetId: string) => {
    if (!config) return;
    if (providerDirty && name.trim() && baseUrl.trim()) {
      const ok = await persistProvider();
      if (!ok) return;
    }
    fillProvider(config, targetId);
  };

  // 删除当前选中的模型提供商并刷新配置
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

  // 保存联网搜索开关与搜索服务提供商配置
  const saveSearch = async () => {
    setBusy(true);
    try {
      const updated = await engineCall<EngineConfig>('search.settings.set', {
        enabled: searchEnabled,
        provider: searchProvider,
      });
      // 仅刷新搜索配置，避免覆盖提供商页正在编辑的名称/Base URL/API Key 草稿。
      setConfig(updated);
      setSearchEnabled(Boolean(updated.search?.enabled));
      setSearchProvider(updated.search?.provider || 'bing');
      await onEngineConfigChanged();
      setStatus('ok', '搜索设置已保存。');
    } catch (err) {
      setStatus('err', err instanceof Error ? err.message : '保存搜索设置失败');
    } finally {
      setBusy(false);
    }
  };

  // 通过系统目录选择器设置无项目对话的默认保存根目录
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

  // 清除自定义根目录，恢复为应用内置默认工作区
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

  const tabTitle = tab === 'agent' ? '智能体与工具' : tab === 'workflow' ? '工作流' : tab === 'ssh' ? 'SSH 服务器' : tab === 'providers' ? '模型提供商' : tab === 'search' ? '联网搜索' : '常规与外观';

  return (
    <div className="modal-backdrop" onMouseDown={() => void closeSettings()}>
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
          <button
            type="button"
            className={`settings-nav-item ${tab === 'agent' ? 'active' : ''}`}
            onClick={() => setTab('agent')}
          >
            <IconBot />
            <span>智能体与工具</span>
          </button>
          <button
            type="button"
            className={`settings-nav-item ${tab === 'workflow' ? 'active' : ''}`}
            onClick={() => setTab('workflow')}
          >
            <IconTarget />
            <span>工作流</span>
          </button>
          <button
            type="button"
            className={`settings-nav-item ${tab === 'ssh' ? 'active' : ''}`}
            onClick={() => setTab('ssh')}
          >
            <IconGlobe />
            <span>SSH 服务器</span>
          </button>
        </aside>

        <section className="settings-content">
          {/* 独立固定顶栏，彻底避免关闭按钮遮挡滚动正文 */}
          <header className="settings-header">
            <h2>{tabTitle}</h2>
            <button type="button" className="icon-btn" onClick={() => void closeSettings()} title="关闭设置">
              <IconClose />
            </button>
          </header>

          <div className="settings-scroll">
            {/* 智能体设置保持挂载：切换标签时保留 MCP/护栏草稿，关闭弹窗前统一保存。 */}
            <div hidden={tab !== 'agent'}>
              <AgentSettings
                active={tab === 'agent'}
                onRestartEngine={onRestartEngine}
                onDirtyChange={setAgentDirty}
                saveRef={agentSaveRef}
              />
            </div>
            {/* 工作流设置同样保持挂载：切换标签保留草稿，关闭弹窗前统一保存。 */}
            <div hidden={tab !== 'workflow'}>
              <WorkflowSettingsPanel onDirtyChange={setWorkflowDirty} saveRef={workflowSaveRef} />
            </div>
            {tab === 'ssh' && <SshSettingsPanel onServersChanged={onSshServersChanged} />}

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
                      onClick={() => void switchProvider(p.id)}
                    >
                      <span>{p.name}</span>
                      <small>{p.models.length}</small>
                    </button>
                  ))}
                  <button
                    type="button"
                    className={`provider-pill new-pill ${selectedId === '' ? 'active' : ''}`}
                    disabled={busy}
                    onClick={() => void switchProvider('')}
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
                      {savedProvider && <em className="model-autosave-hint">模型改动自动保存</em>}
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
                <p className="settings-sub">调节外观主题、界面与代码字号、阅读宽度、发送快捷键及工具过程默认展开状态，立即生效并自动保存。</p>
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
                    <label>外观主题</label>
                    <div className="segmented-group">
                      {[
                        { label: '跟随系统', value: 'system' as const },
                        { label: '浅色', value: 'light' as const },
                        { label: '深色', value: 'dark' as const },
                      ].map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          className={uiPrefs.theme === opt.value ? 'active' : ''}
                          onClick={() => onUpdateUiPrefs({ ...uiPrefs, theme: opt.value })}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>

                    <label>界面字号</label>
                    <div className="segmented-group">
                      {[
                        { label: '12px', value: 12 },
                        { label: '13px', value: 13 },
                        { label: '14px', value: 14 },
                        { label: '15px', value: 15 },
                        { label: '16px', value: 16 },
                        { label: '17px', value: 17 },
                        { label: '18px', value: 18 },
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
                        { label: '15px', value: 15 },
                        { label: '16px', value: 16 },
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

                    <label>系统通知</label>
                    <label className="checkbox-inline">
                      <input
                        type="checkbox"
                        checked={uiPrefs.notifications !== false}
                        onChange={(e) => onUpdateUiPrefs({ ...uiPrefs, notifications: e.target.checked })}
                      />
                      <span>任务完成、等待审批或模型提问时发送系统通知与 Dock 角标</span>
                    </label>
                  </div>
                </div>
                <div className="settings-card">
                  <div className="models-card-head">
                    <div className="models-card-title">
                      <strong>关于行舟</strong>
                      <span>公开测试版</span>
                    </div>
                    <span className="beta-chip">Beta</span>
                  </div>
                  <div className="about-meta">
                    <span>当前版本</span>
                    <code>{engineVersion ? `v${engineVersion}` : '连接引擎后显示'}</code>
                  </div>
                  <p className="about-note">当前为测试版，功能与数据格式仍可能调整；重要项目请保留 Git 备份。</p>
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
              <button type="button" className="btn-outline" disabled={closing} onClick={() => void closeSettings()}>
                {closing ? '保存中…' : '完成'}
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
            const autoSaved =
              Boolean(savedProvider) &&
              name.trim() === savedProvider!.name &&
              baseUrl.trim() === (savedProvider!.baseUrl || defaultBaseUrl) &&
              apiKey.trim() === '' &&
              !clearKey;
            setStatus(
              'info',
              autoSaved
                ? `已更新模型「${saved.name || saved.id}」，正在自动保存…`
                : `已更新模型「${saved.name || saved.id}」，请点击右下角「保存提供商」生效。`,
            );
          }}
        />
      )}
    </div>
  );
}
