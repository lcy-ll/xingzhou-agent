/** 桌面端本地存储清理与定时任务入口说明子组件。 */

import { useEffect, useState } from 'react';
import { engineCall, saveTextFile } from '../bridge';
import { formatBytes } from '../format';
import './routineSettings.css';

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

/** 定时任务入口说明：定时任务已统一由左侧栏「定时任务」页面与引擎内定时调度管理，设置页不再维护第二套每日任务。 */
export function ScheduleSettings() {
  return (
    <div className="settings-card schedule-legacy-note">
      <strong>定时任务</strong>
      <p>
        定时任务已统一到左侧栏「定时任务」页面：可按计划触发 Bot、配置项目与权限、查看运行记录，由引擎后台调度执行。
        设置页不再单独配置每日任务，避免两套调度重复执行。
      </p>
    </div>
  );
}
