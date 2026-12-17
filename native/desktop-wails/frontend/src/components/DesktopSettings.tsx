/** 桌面端本地存储清理与每日定时任务设置子组件。 */

import { useEffect, useState } from 'react';
import { engineCall, saveTextFile } from '../bridge';
import { formatBytes } from '../format';
import type { ProjectRecord } from '../types';

/** 本地存储占用与清理统计信息。 */
interface StorageInfo {
  bytes: number;
  workspaces: number;
  logs: number;
  cache: number;
  expired: number;
  removed: number;
}

/** 本地存储占用展示、过期数据清理与诊断导出卡片。 */
export function StorageSettings({
  autoClean,
  onToggle,
}: {
  autoClean: boolean;
  onToggle: (value: boolean) => void;
}) {
  const [info, setInfo] = useState<StorageInfo>();
  const [error, setError] = useState('');
  // 查询存储统计或执行一次过期数据清理
  const load = (clean: boolean) =>
    engineCall<StorageInfo>(clean ? 'storage.clean' : 'storage.info')
      .then(setInfo)
      .catch((e) => setError(String(e)));
  useEffect(() => {
    void load(false);
  }, []);
  return (
    <div className="settings-card">
      <strong>本地存储</strong>
      {info && (
        <>
          <p>
            工作区 {formatBytes(info.workspaces)} · 命令日志 {formatBytes(info.logs)} · 缓存{' '}
            {formatBytes(info.cache)}
          </p>
          <label className="mac-check">
            <input type="checkbox" checked={autoClean} onChange={(e) => onToggle(e.target.checked)} />
            启动时清理 30 天前的命令日志、缓存和空工作区
          </label>
          <div className="approval-actions">
            <button className="btn-outline sm" onClick={() => load(true)}>
              清理过期数据 · {formatBytes(info.expired)}
            </button>
            <button
              className="btn-ghost sm"
              onClick={() =>
                saveTextFile('行舟诊断.json', JSON.stringify(info, null, 2)).catch((e) => setError(String(e)))
              }
            >
              导出脱敏诊断
            </button>
          </div>
          {!!info.removed && <small>已清理 {formatBytes(info.removed)}</small>}
        </>
      )}
      <small>{error}</small>
    </div>
  );
}

/** 每日定时任务配置项。 */
interface Job {
  id: string;
  projectId: string;
  prompt: string;
  time: string;
  enabled: boolean;
  last?: string;
}

/** 每日定时任务增删改查配置区块。 */
export function ScheduleSettings() {
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [status, setStatus] = useState('');
  useEffect(() => {
    engineCall<Job[]>('schedule.list')
      .then(setJobs)
      .catch((e) => setStatus(String(e)));
    engineCall<ProjectRecord[]>('project.list')
      .then(setProjects)
      .catch((e) => setStatus(String(e)));
  }, []);
  // 按任务 ID 局部更新单条定时任务字段
  function update(id: string, patch: Partial<Job>) {
    setJobs((list) => list.map((j) => (j.id === id ? { ...j, ...patch } : j)));
    setStatus('');
  }
  return (
    <>
      <strong>每日任务</strong>
      <small>行舟运行期间按本机时间新开聊天，错过不补跑。需要审批时请打开对应聊天。⌘⌥K 可唤起快问。</small>
      {jobs.map((j) => (
        <div className="settings-card" key={j.id}>
          <label className="mac-check">
            <input
              type="checkbox"
              checked={j.enabled}
              onChange={(e) => update(j.id, { enabled: e.target.checked })}
            />
            每天
            <input type="time" value={j.time} onChange={(e) => update(j.id, { time: e.target.value })} />
          </label>
          <label className="field-block">
            项目
            <select value={j.projectId} onChange={(e) => update(j.id, { projectId: e.target.value })}>
              <option value="">本地工作区</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field-block">
            任务内容
            <textarea rows={3} value={j.prompt} onChange={(e) => update(j.id, { prompt: e.target.value })} />
          </label>
          <button
            className="btn-ghost sm"
            onClick={() => {
              setJobs(jobs.filter((job) => job !== j));
              setStatus('');
            }}
          >
            移除
          </button>
        </div>
      ))}
      <div className="approval-actions">
        <button
          className="btn-outline"
          onClick={() => {
            setJobs([
              ...jobs,
              { id: crypto.randomUUID(), projectId: '', time: '09:00', prompt: '', enabled: true },
            ]);
            setStatus('');
          }}
        >
          添加任务
        </button>
        <button
          className="btn-primary"
          onClick={() =>
            engineCall('schedule.save', { jobs })
              .then(() => setStatus('已保存每日任务'))
              .catch((e) => setStatus(String(e)))
          }
        >
          保存每日任务
        </button>
      </div>
      <small>{status}</small>
    </>
  );
}
