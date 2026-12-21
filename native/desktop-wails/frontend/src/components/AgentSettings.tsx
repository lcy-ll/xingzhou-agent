/** 智能体运行设置面板，配置电脑操控授权与护栏、辅助/备用模型、本地 stdio MCP 服务、存储清理与每日定时任务。 */

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { engineCall } from '../bridge';
import { ScheduleSettings, StorageSettings } from './DesktopSettings';
import './agentSettings.css';
import type { ModelInfo } from '../types';

/** 单个本地 stdio MCP 服务配置。 */
interface Server {
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
}
/** 智能体全局设置结构。 */
interface Config {
  autoClean: boolean;
  helper: string;
  fallback: string;
  servers: Server[];
  computerUseEnabled?: boolean;
  computerWriteEnabled?: boolean;
  browserUseEnabled?: boolean;
  browserEvalEnabled?: boolean;
  blockedApps?: string[];
}
/** macOS 桌面操控系统权限状态。 */
interface ComputerPermissions {
  supported: boolean;
  accessibility: boolean;
  screenRecording: boolean;
  hint?: string;
}

/** AgentSettings 属性。 */
interface AgentSettingsProps {
  /** 重启本地引擎以刷新 macOS 权限判定并重新连接（会重新拉起引擎进程）。 */
  onRestartEngine?: () => Promise<void>;
  /** 未保存改动状态变化通知（供设置弹窗在关闭前保存）。 */
  onDirtyChange?: (dirty: boolean) => void;
  /** 设置弹窗持有，注册“保存当前草稿”的方法，点击「完成」或关闭前调用。 */
  saveRef?: MutableRefObject<(() => Promise<boolean>) | null>;
  /** 当前标签页是否可见；隐藏时暂停窗口聚焦自动重检，避免后台重复请求权限。 */
  active?: boolean;
}

/** 智能体设置页组件。 */
export function AgentSettings({ onRestartEngine, onDirtyChange, saveRef, active = true }: AgentSettingsProps = {}) {
  const [config, setConfig] = useState<Config>();
  const configRef = useRef<Config | null>(null);
  const savedSnapshotRef = useRef('');
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [perms, setPerms] = useState<ComputerPermissions | null>(null);
  const [defaultBlocked, setDefaultBlocked] = useState<string[]>([]);
  const [checkingPerms, setCheckingPerms] = useState(false);
  const [restartingEngine, setRestartingEngine] = useState(false);
  const [status, setStatus] = useState('');
  const [appPickerOpen, setAppPickerOpen] = useState(false);
  const [appList, setAppList] = useState<string[]>([]);
  const [appFilter, setAppFilter] = useState('');
  const [appsLoading, setAppsLoading] = useState(false);
  const [appsError, setAppsError] = useState('');

  // 保存完整 Agent 配置：成功时更新已保存快照并返回是否成功。
  const persistConfig = useCallback(async (next: Config, message?: string): Promise<boolean> => {
    configRef.current = next;
    try {
      await engineCall('agent.set', { ...next });
      savedSnapshotRef.current = JSON.stringify(next);
      setStatus(message || '已保存，下次任务生效。');
      return true;
    } catch (e) {
      setStatus(String(e));
      return false;
    }
  }, []);

  // 保持草稿 ref 与 state 同步，供连续切换开关与关闭前保存时读取最新值。
  useEffect(() => {
    if (config) configRef.current = config;
  }, [config]);

  // 通知设置弹窗是否有未保存改动（用于「完成」前自动保存）。
  useEffect(() => {
    if (!config) return;
    onDirtyChange?.(JSON.stringify(config) !== savedSnapshotRef.current);
  }, [config, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  // 注册“立即保存当前草稿”的方法；无改动时直接返回成功。
  useEffect(() => {
    if (!saveRef) return;
    saveRef.current = async () => {
      const next = configRef.current;
      if (!next || JSON.stringify(next) === savedSnapshotRef.current) return true;
      return persistConfig(next);
    };
    return () => {
      saveRef.current = null;
    };
  }, [saveRef, persistConfig]);

  const refreshPermissions = useCallback(async (prompt = false) => {
    setCheckingPerms(true);
    try {
      const res = await engineCall<{ permissions: ComputerPermissions; defaultBlockedApps?: string[] }>(
        'computer.permissions',
        { prompt },
      );
      if (res?.permissions) setPerms(res.permissions);
      if (res?.defaultBlockedApps) setDefaultBlocked(res.defaultBlockedApps);
    } catch {
      // 模拟模式或非支持环境下静默跳过
    } finally {
      setCheckingPerms(false);
    }
  }, []);

  // 从系统设置勾选授权返回行舟时自动重新检测，避免面板停留在旧状态；隐藏时暂停监听。
  useEffect(() => {
    if (!active) return;
    const refreshOnReturn = () => {
      void refreshPermissions(false);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refreshOnReturn();
    };
    window.addEventListener('focus', refreshOnReturn);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', refreshOnReturn);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active, refreshPermissions]);

  // 重启引擎以刷新 macOS 对子进程的权限缓存，然后重新读取授权状态。
  async function restartEngineForPermissions() {
    if (!onRestartEngine || restartingEngine) return;
    setRestartingEngine(true);
    setStatus('正在重启本地引擎以应用系统授权…');
    try {
      await onRestartEngine();
      await refreshPermissions(false);
      setStatus('本地引擎已重启，已重新检测系统授权。');
    } catch (e) {
      setStatus(String(e));
    } finally {
      setRestartingEngine(false);
    }
  }

  useEffect(() => {
    engineCall<Config>('agent.get')
      .then((c) => {
        if (!c || typeof c !== 'object') throw new Error('引擎未返回智能体设置');
        const loaded: Config = {
          ...c,
          servers: (c.servers || []).map((s) => ({ ...s, args: s.args || [] })),
          blockedApps: c.blockedApps || [],
        };
        configRef.current = loaded;
        savedSnapshotRef.current = JSON.stringify(loaded);
        setConfig(loaded);
      })
      .catch((e) => setStatus(e instanceof Error ? e.message : '读取智能体设置失败'));
    engineCall<ModelInfo[]>('model.list')
      .then((list) => setModels(Array.isArray(list) ? list : []))
      .catch((e) => setStatus(e instanceof Error ? e.message : '读取模型列表失败'));
    void refreshPermissions(false);
  }, [refreshPermissions]);

  if (!config) return <p>{status || '正在读取设置…'}</p>;

  // 立即更新本地草稿并保存：用于电脑操控开关、模型选择、禁止应用等离散设置，避免改了忘记点底部保存而丢失。
  function applyAndSave(patch: Partial<Config>, message?: string) {
    const base = configRef.current || config;
    if (!base) return;
    const next = { ...base, ...patch };
    configRef.current = next;
    setConfig(next);
    setStatus('');
    void persistConfig(next, message || '已保存，下次任务生效。');
  }

  const computerEnabled = config.computerUseEnabled !== false;
  const desktopActionEnabled = config.computerWriteEnabled === true;
  const browserEnabled = config.browserUseEnabled === true;
  const browserEvalEnabled = browserEnabled && config.browserEvalEnabled === true;

  // 按索引局部更新指定 MCP 服务配置
  function change(index: number, data: Partial<Server>) {
    setConfig((c) => c && { ...c, servers: c.servers.map((s, i) => (i === index ? { ...s, ...data } : s)) });
    setStatus('');
  }

  // 一键打开 macOS 隐私与安全性对应授权页
  async function openPrivacy(kind: 'accessibility' | 'screen') {
    try {
      await engineCall('computer.openSettings', { kind });
      setStatus('已打开 macOS 系统设置，勾选「行舟」后回到本窗口会自动重新检测，也可手动点「重新检测权限」。');
    } catch (e) {
      setStatus(String(e));
    }
  }

  // 加载本机应用列表供「禁止操控应用」选择器使用
  async function loadApps(force = false) {
    if (!force && appList.length > 0) return;
    setAppsLoading(true);
    setAppsError('');
    try {
      const res = await engineCall<{ apps: string[] }>('computer.apps', {});
      setAppList(res?.apps || []);
    } catch (e) {
      setAppsError(String(e));
    } finally {
      setAppsLoading(false);
    }
  }

  // 展开/收起「添加应用」选择器，首次展开时扫描本机应用列表
  function toggleAppPicker() {
    const next = !appPickerOpen;
    setAppPickerOpen(next);
    setAppFilter('');
    if (next) void loadApps(false);
  }

  // 将应用加入禁止操控名单（按应用名去重）
  function addBlockedApp(raw: string) {
    if (!config) return;
    const name = raw.trim();
    if (!name) return;
    const existing = config.blockedApps || [];
    if (existing.some((item) => item.toLowerCase() === name.toLowerCase())) {
      setStatus('该应用已在禁止操控列表中。');
      return;
    }
    applyAndSave({ blockedApps: [...existing, name] }, `已保存，已添加禁止操作应用：${name}`);
    setAppFilter('');
  }

  // 从禁止操控名单移除应用
  function removeBlockedApp(name: string) {
    if (!config) return;
    applyAndSave({ blockedApps: (config.blockedApps || []).filter((item) => item !== name) });
  }

  const blockedApps = config.blockedApps || [];
  const normalizedFilter = appFilter.trim().toLowerCase();
  const selectableApps = appList
    .filter((name) => !blockedApps.some((item) => item.toLowerCase() === name.toLowerCase()))
    .filter((name) => !normalizedFilter || name.toLowerCase().includes(normalizedFilter))
    .slice(0, 80);
  const canAddCustom =
    normalizedFilter.length > 0 &&
    !appList.some((name) => name.toLowerCase() === normalizedFilter) &&
    !blockedApps.some((item) => item.toLowerCase() === normalizedFilter);

  return (
    <div className="settings-pane">
      <strong>电脑操控（Computer Use）</strong>
      <div className="settings-card">
        <label className="mac-check">
          <input
            type="checkbox"
            checked={computerEnabled}
            onChange={(e) => applyAndSave({ computerUseEnabled: e.target.checked })}
          />
          启用电脑操控：允许行舟在我确认后查看界面并操作本机应用
        </label>
        <small style={{ color: 'var(--dim)', lineHeight: 1.5 }}>
          操作过程中可能截屏或读取窗口内容并发送给当前模型服务；右下角会显示实时画面，可随时点击停止或按{' '}
          <strong>⌘⇧Esc</strong> 全局急停，相关系统权限可在 macOS 系统设置中收回。
        </small>
        {computerEnabled && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
            <small style={{ color: 'var(--dim)', lineHeight: 1.5 }}>
              当前状态：只读巡检已开启 · 桌面键鼠{desktopActionEnabled ? '已开启' : '未开启'} · 浏览器{browserEnabled ? '已开启' : '未开启'}。多步任务优先交给电脑操控子 Agent 自动完成；首次操作需你确认，可选择「本任务内允许」减少重复弹窗。以下开关勾选后立即保存并在下次任务生效。
            </small>
            <label className="mac-check">
              <input
                type="checkbox"
                checked={desktopActionEnabled}
                onChange={(e) => applyAndSave({ computerWriteEnabled: e.target.checked })}
              />
              允许桌面键鼠操控（点击、输入、拖拽、快捷键）
            </label>
            <label className="mac-check">
              <input
                type="checkbox"
                checked={browserEnabled}
                onChange={(e) =>
                  applyAndSave({
                    browserUseEnabled: e.target.checked,
                    browserEvalEnabled: e.target.checked ? config.browserEvalEnabled : false,
                  })
                }
              />
              允许浏览器操控（Chrome 页面快照、点击、填写）
            </label>
            <label className="mac-check">
              <input
                type="checkbox"
                checked={browserEvalEnabled}
                disabled={!browserEnabled}
                onChange={(e) => applyAndSave({ browserEvalEnabled: e.target.checked })}
              />
              允许在浏览器执行自定义脚本（高风险，建议保持关闭）
            </label>
          </div>
        )}
        {perms?.supported && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontSize: 12 }}>
                辅助功能（读取控件与键鼠操控）：
                <strong style={{ color: perms.accessibility ? '#3fb950' : '#d29922' }}>
                  {perms.accessibility ? '✓ 已授权' : '未授权'}
                </strong>
              </span>
              {!perms.accessibility && (
                <button type="button" className="btn-outline sm" onClick={() => void openPrivacy('accessibility')}>
                  前往授权
                </button>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontSize: 12 }}>
                屏幕录制（视觉截屏与标号框）：
                <strong style={{ color: perms.screenRecording ? '#3fb950' : '#d29922' }}>
                  {perms.screenRecording ? '✓ 已授权' : '未授权'}
                </strong>
              </span>
              {!perms.screenRecording && (
                <button type="button" className="btn-outline sm" onClick={() => void openPrivacy('screen')}>
                  前往授权
                </button>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <button
                type="button"
                className="btn-ghost sm"
                disabled={checkingPerms}
                onClick={() => void refreshPermissions(false)}
              >
                {checkingPerms ? '检测中…' : '重新检测权限'}
              </button>
              {(!perms.accessibility || !perms.screenRecording) && (
                <button
                  type="button"
                  className="btn-ghost sm"
                  disabled={checkingPerms}
                  onClick={() => void refreshPermissions(true)}
                >
                  请求系统弹窗授权
                </button>
              )}
              {onRestartEngine && (!perms.accessibility || !perms.screenRecording) && (
                <button
                  type="button"
                  className="btn-ghost sm"
                  disabled={restartingEngine}
                  title="重新拉起本地引擎以刷新 macOS 权限缓存，正在运行的任务可能中断"
                  onClick={() => void restartEngineForPermissions()}
                >
                  {restartingEngine ? '重启中…' : '重启引擎使授权生效'}
                </button>
              )}
            </div>
            {(!perms.accessibility || !perms.screenRecording) && (
              <small style={{ color: 'var(--dim)', lineHeight: 1.5 }}>
                若系统设置里开关已打开仍显示未授权：请点该条目后的「−」移除旧记录（或关闭开关再重新打开），回到这里点「请求系统弹窗授权」重新勾选；屏幕录制授权后需点「重启引擎使授权生效」或重新打开行舟。
              </small>
            )}
          </div>
        )}
        <div className="blocked-apps-section">
          <div className="blocked-apps-head">
            <strong>禁止行舟操作的应用</strong>
            <button type="button" className="btn-outline sm" onClick={() => void toggleAppPicker()}>
              {appPickerOpen ? '收起' : '添加应用'}
            </button>
          </div>
          <small>
            选择应用后，行舟将无法通过电脑操控操作这些应用；正在运行的任务将在当前任务结束后应用更改。
          </small>
          <div className="blocked-app-chips">
            {blockedApps.length === 0 ? (
              <span className="blocked-apps-empty">尚未添加应用</span>
            ) : (
              blockedApps.map((app) => (
                <span className="blocked-app-chip" key={app}>
                  {app}
                  <button
                    type="button"
                    title={`移除 ${app}`}
                    aria-label={`移除 ${app}`}
                    onClick={() => removeBlockedApp(app)}
                  >
                    ×
                  </button>
                </span>
              ))
            )}
          </div>
          {appPickerOpen && (
            <div className="blocked-app-picker">
              <input
                autoFocus
                value={appFilter}
                placeholder="搜索应用，或输入名称后添加…"
                onChange={(e) => setAppFilter(e.target.value)}
              />
              <div className="blocked-app-options">
                {appsLoading && <span className="blocked-apps-empty">正在加载本机应用…</span>}
                {appsError && (
                  <div className="blocked-apps-error">
                    <span>应用列表加载失败：{appsError}</span>
                    <button type="button" className="btn-ghost sm" onClick={() => void loadApps(true)}>
                      重试
                    </button>
                  </div>
                )}
                {!appsLoading &&
                  !appsError &&
                  selectableApps.map((app) => (
                    <button type="button" key={app} className="blocked-app-option" onClick={() => addBlockedApp(app)}>
                      {app}
                    </button>
                  ))}
                {!appsLoading && !appsError && canAddCustom && (
                  <button type="button" className="blocked-app-option is-custom" onClick={() => addBlockedApp(appFilter)}>
                    添加自定义应用「{appFilter.trim()}」
                  </button>
                )}
                {!appsLoading && !appsError && selectableApps.length === 0 && !canAddCustom && (
                  <span className="blocked-apps-empty">没有匹配的应用</span>
                )}
              </div>
            </div>
          )}
          <small className="blocked-apps-default">
            默认始终保护：{defaultBlocked.join('、') || '钥匙串访问、1Password 等密码管理器'}（自定义列表只追加，不替换默认保护）
          </small>
        </div>
      </div>

      <div className="settings-card">
        {(['helper', 'fallback'] as const).map((key) => (
          <label className="field-block" key={key}>
            {key === 'helper' ? '辅助模型 · 代码探索、标题、历史摘要' : '备用模型 · 主模型限流或服务错误时接续'}
            <select
              value={config[key]}
              onChange={(e) => applyAndSave({ [key]: e.target.value })}
            >
              <option value="">未启用</option>
              {models.map((m) => (
                <option value={m.id} key={m.id}>
                  {m.name} · {m.id}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      <strong>本地 MCP 服务 · stdio</strong>
      {config.servers.map((s, i) => (
        <div key={i} className="settings-card">
          <label className="mac-check">
            <input
              type="checkbox"
              checked={s.enabled}
              onChange={(e) => change(i, { enabled: e.target.checked })}
            />
            任务开始时启动
          </label>
          <label className="field-block">
            服务名
            <input value={s.name} onChange={(e) => change(i, { name: e.target.value })} />
          </label>
          <label className="field-block">
            可执行文件
            <input value={s.command} onChange={(e) => change(i, { command: e.target.value })} />
          </label>
          <label className="field-block">
            参数（每行一个）
            <textarea
              rows={3}
              value={s.args.join('\n')}
              onChange={(e) => change(i, { args: e.target.value ? e.target.value.split('\n') : [] })}
            />
          </label>
          <button
            className="btn-ghost sm"
            onClick={() => setConfig({ ...config, servers: config.servers.filter((_, j) => j !== i) })}
          >
            移除
          </button>
        </div>
      ))}
      <StorageSettings
        autoClean={config.autoClean}
        onToggle={(autoClean) => {
          setConfig({ ...config, autoClean });
          setStatus('');
        }}
      />
      <div className="approval-actions">
        <button
          className="btn-outline"
          onClick={() =>
            setConfig({
              ...config,
              servers: [...config.servers, { name: '', command: '', enabled: false, args: [] }],
            })
          }
        >
          添加服务
        </button>
        <button
          className="btn-primary"
          onClick={() => void persistConfig(configRef.current || config)}
        >
          保存设置
        </button>
      </div>
      <small>{status}</small>
      <ScheduleSettings />
    </div>
  );
}
