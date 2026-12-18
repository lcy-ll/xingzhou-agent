/** 智能体运行设置面板，配置电脑操控授权与护栏、辅助/备用模型、本地 stdio MCP 服务、存储清理与每日定时任务。 */

import { useCallback, useEffect, useState } from 'react';
import { engineCall } from '../bridge';
import { ScheduleSettings, StorageSettings } from './DesktopSettings';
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
  blockedApps?: string[];
}
/** macOS 桌面操控系统权限状态。 */
interface ComputerPermissions {
  supported: boolean;
  accessibility: boolean;
  screenRecording: boolean;
  hint?: string;
}

/** 智能体设置页组件。 */
export function AgentSettings() {
  const [config, setConfig] = useState<Config>();
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [perms, setPerms] = useState<ComputerPermissions | null>(null);
  const [defaultBlocked, setDefaultBlocked] = useState<string[]>([]);
  const [blockedText, setBlockedText] = useState('');
  const [checkingPerms, setCheckingPerms] = useState(false);
  const [status, setStatus] = useState('');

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

  useEffect(() => {
    engineCall<Config>('agent.get')
      .then((c) => {
        setConfig({ ...c, servers: (c.servers || []).map((s) => ({ ...s, args: s.args || [] })) });
        setBlockedText((c.blockedApps || []).join(', '));
      })
      .catch((e) => setStatus(String(e)));
    engineCall<ModelInfo[]>('model.list')
      .then(setModels)
      .catch((e) => setStatus(String(e)));
    void refreshPermissions(false);
  }, [refreshPermissions]);

  if (!config) return <p>{status || '正在读取设置…'}</p>;
  const computerEnabled = config.computerUseEnabled !== false;

  // 按索引局部更新指定 MCP 服务配置
  function change(index: number, data: Partial<Server>) {
    setConfig((c) => c && { ...c, servers: c.servers.map((s, i) => (i === index ? { ...s, ...data } : s)) });
    setStatus('');
  }

  // 一键打开 macOS 隐私与安全性对应授权页
  async function openPrivacy(kind: 'accessibility' | 'screen') {
    try {
      await engineCall('computer.openSettings', { kind });
      setStatus('已打开 macOS 系统设置，勾选「行舟」后点击「重新检测」。');
    } catch (e) {
      setStatus(String(e));
    }
  }

  return (
    <div className="settings-pane">
      <strong>电脑操控（Computer Use）</strong>
      <div className="settings-card">
        <label className="mac-check">
          <input
            type="checkbox"
            checked={computerEnabled}
            onChange={(e) => {
              setConfig({ ...config, computerUseEnabled: e.target.checked });
              setStatus('');
            }}
          />
          启用 macOS 原生桌面与浏览器操控（AX 控件树 + Set-of-Mark 标注截屏 + Chrome CDP）
        </label>
        <small style={{ color: 'var(--dim)', lineHeight: 1.5 }}>
          全局紧急刹车快捷键：<strong>⌘⇧Esc</strong>（任意应用前台按下均可一毫秒中止所有键鼠操控）。
        </small>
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
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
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
            </div>
          </div>
        )}
        <label className="field-block" style={{ marginTop: 4 }}>
          受保护应用黑名单（逗号分隔；留空默认拦截：{defaultBlocked.join('、') || '钥匙串访问、1Password 等密码管理器'}）
          <input
            value={blockedText}
            placeholder="例如：1Password, 钥匙串访问, 微信支付"
            onChange={(e) => {
              setBlockedText(e.target.value);
              const parsed = e.target.value
                .split(/[,，]/)
                .map((s) => s.trim())
                .filter(Boolean);
              setConfig({ ...config, blockedApps: parsed });
              setStatus('');
            }}
          />
        </label>
      </div>

      <div className="settings-card">
        {(['helper', 'fallback'] as const).map((key) => (
          <label className="field-block" key={key}>
            {key === 'helper' ? '辅助模型 · 代码探索、标题、历史摘要' : '备用模型 · 主模型限流或服务错误时接续'}
            <select
              value={config[key]}
              onChange={(e) => {
                setConfig({ ...config, [key]: e.target.value });
                setStatus('');
              }}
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
          onClick={() =>
            engineCall('agent.set', { ...config })
              .then(() => setStatus('已保存，下次任务生效。'))
              .catch((e) => setStatus(String(e)))
          }
        >
          保存设置
        </button>
      </div>
      <small>{status}</small>
      <ScheduleSettings />
    </div>
  );
}
