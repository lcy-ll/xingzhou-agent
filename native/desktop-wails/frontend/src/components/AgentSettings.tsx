/** 智能体运行设置面板，配置辅助/备用模型、本地 stdio MCP 服务、存储清理与每日定时任务。 */

import { useEffect, useState } from 'react';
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
}

/** 智能体设置页组件。 */
export function AgentSettings() {
  const [config, setConfig] = useState<Config>();
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [status, setStatus] = useState('');
  useEffect(() => {
    engineCall<Config>('agent.get')
      .then((c) => setConfig({ ...c, servers: (c.servers || []).map((s) => ({ ...s, args: s.args || [] })) }))
      .catch((e) => setStatus(String(e)));
    engineCall<ModelInfo[]>('model.list')
      .then(setModels)
      .catch((e) => setStatus(String(e)));
  }, []);
  if (!config) return <p>{status || '正在读取设置…'}</p>;
  // 按索引局部更新指定 MCP 服务配置
  function change(index: number, data: Partial<Server>) {
    setConfig((c) => c && { ...c, servers: c.servers.map((s, i) => (i === index ? { ...s, ...data } : s)) });
    setStatus('');
  }
  return (
    <div className="settings-pane">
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
