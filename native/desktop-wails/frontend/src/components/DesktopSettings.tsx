/** 桌面端本地存储清理与每日定时任务设置子组件。 */

import { useEffect, useState } from 'react';
import { engineCall, saveTextFile } from '../bridge';
import { formatBytes, formatRelativeTime } from '../format';
import './routineSettings.css';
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

/** Routine 定时任务配置项。 */
interface Job {
  id: string;
  name?: string;
  projectId: string;
  prompt: string;
  time: string;
  enabled: boolean;
  weekdays?: number[];
  last?: string;
  lastAt?: string;
}

const WEEKDAY_LABELS: { value: number; label: string; short: string }[] = [
  { value: 1, label: '周一', short: '一' },
  { value: 2, label: '周二', short: '二' },
  { value: 3, label: '周三', short: '三' },
  { value: 4, label: '周四', short: '四' },
  { value: 5, label: '周五', short: '五' },
  { value: 6, label: '周六', short: '六' },
  { value: 0, label: '周日', short: '日' },
];

// 根据周几数组生成易读的重复规则标签
function weekdaysLabel(days?: number[]): string {
  if (!days || days.length === 0) return '每天';
  const normalized = [...days].sort((a, b) => a - b);
  if (normalized.length === 7) return '每天';
  if (normalized.length === 5 && [1, 2, 3, 4, 5].every((d) => normalized.includes(d))) return '工作日';
  if (normalized.length === 2 && normalized.includes(0) && normalized.includes(6)) return '周末';
  return WEEKDAY_LABELS.filter((w) => normalized.includes(w.value))
    .map((w) => w.label)
    .join('、');
}

// 计算下一次触发时间的中文描述，未启用或时间无效时返回停用提示
function nextRunLabel(job: Job, now = new Date()): string {
  if (!job.enabled) return '已停用';
  const match = /^(\d{1,2}):(\d{2})$/.exec(job.time || '');
  if (!match) return '时间无效';
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const activeDays = job.weekdays && job.weekdays.length > 0 ? job.weekdays : [0, 1, 2, 3, 4, 5, 6];
  for (let offset = 0; offset <= 7; offset += 1) {
    const candidate = new Date(now);
    candidate.setDate(now.getDate() + offset);
    candidate.setHours(hour, minute, 0, 0);
    if (!activeDays.includes(candidate.getDay())) continue;
    if (candidate.getTime() <= now.getTime()) continue;
    const dayText =
      offset === 0 ? '今天' : offset === 1 ? '明天' : WEEKDAY_LABELS.find((w) => w.value === candidate.getDay())?.label;
    return `${dayText} ${job.time}`;
  }
  return `${weekdaysLabel(job.weekdays)} ${job.time}`;
}

/** Routine 定时任务配置：支持命名、按周几/每日重复、立即运行与上次/下次执行提示。 */
export function ScheduleSettings({
  onRun,
}: {
  onRun?: (prompt: string, projectId: string) => Promise<boolean>;
}) {
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [status, setStatus] = useState('');
  const [runningId, setRunningId] = useState<string | null>(null);

  useEffect(() => {
    engineCall<Job[]>('schedule.list')
      .then((list) => setJobs(Array.isArray(list) ? list : []))
      .catch((e) => setStatus(String(e)));
    engineCall<ProjectRecord[]>('project.list')
      .then((list) => setProjects(Array.isArray(list) ? list : []))
      .catch((e) => setStatus(String(e)));
  }, []);

  // 按任务 ID 局部更新单条 Routine 字段
  const update = (id: string, patch: Partial<Job>) => {
    setJobs((list) => list.map((j) => (j.id === id ? { ...j, ...patch } : j)));
    setStatus('');
  };

  // 切换某一天的选中状态：从「每天」开始点击时关闭该天，全选时归一为每天
  const toggleWeekday = (job: Job, day: number) => {
    const current = job.weekdays && job.weekdays.length > 0 ? job.weekdays : [0, 1, 2, 3, 4, 5, 6];
    const next = current.includes(day) ? current.filter((d) => d !== day) : [...current, day];
    if (next.length === 0) {
      update(job.id, { weekdays: [day] });
      return;
    }
    update(job.id, { weekdays: next.length === 7 ? undefined : next });
  };

  // 保存当前任务列表并返回是否成功，供立即运行前同步配置
  const saveJobs = async (silent = false): Promise<boolean> => {
    try {
      await engineCall('schedule.save', { jobs });
      if (!silent) setStatus('已保存 Routines');
      return true;
    } catch (e) {
      setStatus(String(e));
      return false;
    }
  };

  // 保存配置后立即在项目下新建会话执行该 Routine
  const runNow = async (job: Job) => {
    if (!onRun || runningId) return;
    if (!job.prompt.trim()) {
      setStatus('请先填写 Routine 的任务内容。');
      return;
    }
    setRunningId(job.id);
    try {
      if (await saveJobs(true)) {
        const ok = await onRun(job.prompt, job.projectId);
        setStatus(ok ? '已立即启动 Routine。' : '启动失败，请检查模型设置。');
      }
    } catch (e) {
      setStatus(String(e));
    } finally {
      setRunningId(null);
    }
  };

  return (
    <div className="routine-section">
      <div className="routine-head">
        <div>
          <strong>Routines · 定时任务</strong>
          <small>按本机时间自动新开聊天执行；错过不补跑。需要审批时请打开对应聊天，⌘⌥K 可唤起快问。</small>
        </div>
        <button
          type="button"
          className="btn-outline sm"
          onClick={() => {
            setJobs([
              ...jobs,
              {
                id: crypto.randomUUID(),
                name: '',
                projectId: '',
                time: '09:00',
                prompt: '',
                enabled: true,
              },
            ]);
            setStatus('');
          }}
        >
          ＋ 添加 Routine
        </button>
      </div>

      {jobs.length === 0 && (
        <div className="routine-empty">还没有定时任务。添加一条 Routine，让行舟在指定时间自动检查项目、汇总进度或执行例行任务。</div>
      )}

      {jobs.map((j) => {
        const activeDays = j.weekdays && j.weekdays.length > 0 ? j.weekdays : [0, 1, 2, 3, 4, 5, 6];
        const displayName = j.name?.trim() || '未命名 Routine';
        return (
          <div className={`settings-card routine-card ${j.enabled ? '' : 'is-paused'}`} key={j.id}>
            <div className="routine-card-top">
              <label className="routine-switch" title={j.enabled ? '点击停用' : '点击启用'}>
                <input
                  type="checkbox"
                  checked={j.enabled}
                  onChange={(e) => update(j.id, { enabled: e.target.checked })}
                />
                <span className="routine-switch-track" />
              </label>
              <input
                className="routine-name-input"
                value={j.name || ''}
                placeholder="Routine 名称（可选）"
                onChange={(e) => update(j.id, { name: e.target.value })}
              />
              <span className="routine-next" title="下一次计划运行时间">
                {nextRunLabel(j)}
              </span>
              <button
                type="button"
                className="btn-ghost sm routine-remove"
                title="移除该 Routine"
                onClick={() => {
                  setJobs(jobs.filter((job) => job.id !== j.id));
                  setStatus('');
                }}
              >
                移除
              </button>
            </div>

            <div className="routine-schedule-row">
              <label className="routine-time">
                <span>时间</span>
                <input type="time" value={j.time} onChange={(e) => update(j.id, { time: e.target.value })} />
              </label>
              <div className="routine-weekdays" role="group" aria-label="重复星期">
                <button
                  type="button"
                  className={`routine-day-btn ${!j.weekdays || j.weekdays.length === 0 ? 'active' : ''}`}
                  title="每天"
                  onClick={() => update(j.id, { weekdays: undefined })}
                >
                  每天
                </button>
                {WEEKDAY_LABELS.map((w) => (
                  <button
                    key={w.value}
                    type="button"
                    title={w.label}
                    className={`routine-day-btn ${activeDays.includes(w.value) ? 'active' : ''}`}
                    onClick={() => toggleWeekday(j, w.value)}
                  >
                    {w.short}
                  </button>
                ))}
              </div>
              <label className="routine-project">
                <span>项目</span>
                <select value={j.projectId} onChange={(e) => update(j.id, { projectId: e.target.value })}>
                  <option value="">本地工作区</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className="routine-prompt">
              <span>任务内容</span>
              <textarea
                rows={3}
                value={j.prompt}
                placeholder={`例如：检查项目未提交改动，汇总潜在风险并给出优先修复建议`}
                onChange={(e) => update(j.id, { prompt: e.target.value })}
              />
            </label>

            <div className="routine-card-foot">
              <span className="routine-last">
                规则：{weekdaysLabel(j.weekdays)} {j.time}
                {' · '}
                {j.lastAt ? `上次运行 ${formatRelativeTime(j.lastAt)}` : j.last ? `上次运行 ${j.last}` : '尚未运行'}
              </span>
              {onRun && (
                <button
                  type="button"
                  className="btn-outline sm"
                  disabled={runningId === j.id || !j.prompt.trim()}
                  title={`立即为 ${displayName} 新建会话并运行`}
                  onClick={() => void runNow(j)}
                >
                  {runningId === j.id ? '启动中…' : '立即运行'}
                </button>
              )}
            </div>
          </div>
        );
      })}

      {jobs.length > 0 && (
        <div className="approval-actions routine-save-row">
          <button type="button" className="btn-primary" onClick={() => void saveJobs()}>
            保存 Routines
          </button>
          <small>{status}</small>
        </div>
      )}
      {jobs.length === 0 && status && <small>{status}</small>}
    </div>
  );
}
