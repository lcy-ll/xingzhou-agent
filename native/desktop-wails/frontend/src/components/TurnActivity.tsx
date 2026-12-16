/** 会话里的用时与工具步骤。历史步骤仅在展开时读取。 */

import { useEffect, useId, useState } from 'react';
import { formatElapsedTime } from '../format';
import type { TaskResult, ToolStepRecord } from '../types';
import { IconChevronRight, IconFile, IconSearch, IconTerminal } from './Icons';

const actions: Record<string, string> = {
  list_dir: '列出目录',
  read_file: '读取文件',
  write_file: '写入文件',
  web_search: '搜索网页',
  run_command: '运行命令',
};

const statuses: Record<ToolStepRecord['status'], string> = {
  running: '执行中',
  completed: '完成',
  failed: '失败',
  cancelled: '已停止',
  interrupted: '已中断',
};

interface TurnActivityProps {
  taskId: string;
  durationMs?: number;
  hasSteps: boolean;
  steps?: ToolStepRecord[];
  expandByDefault: boolean;
  loadTaskResult: (taskId: string) => Promise<TaskResult | undefined>;
}

export function TurnActivity({ taskId, durationMs, hasSteps, steps, expandByDefault, loadTaskResult }: TurnActivityProps) {
  const panelId = useId();
  const [open, setOpen] = useState(expandByDefault);
  const [failed, setFailed] = useState(false);
  const elapsed = formatElapsedTime(durationMs);
  const label = elapsed ? `用时 ${elapsed}` : '工具过程';

  useEffect(() => setOpen(expandByDefault), [expandByDefault]);

  useEffect(() => {
    if (!open || !hasSteps || steps !== undefined) return;
    let current = true;
    setFailed(false);
    void loadTaskResult(taskId).then((result) => {
      if (current) setFailed(!result?.toolSteps);
    });
    return () => {
      current = false;
    };
  }, [open, hasSteps, steps, taskId, loadTaskResult]);

  if (!hasSteps) {
    return elapsed ? <div className="turn-activity-label">{label}</div> : null;
  }

  return (
    <section className="turn-activity">
      <button
        type="button"
        className="turn-activity-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        <span>{label}</span>
        <IconChevronRight className={open ? 'is-open' : undefined} aria-hidden="true" />
      </button>
      {open && (
        <ol id={panelId} className="turn-activity-steps">
          {steps?.map((step) => {
            const Icon = step.name === 'run_command' ? IconTerminal : step.name === 'web_search' ? IconSearch : IconFile;
            return (
              <li className="turn-activity-step" key={step.id}>
                <Icon aria-hidden="true" />
                <span className="turn-activity-action">
                  {actions[step.name] || step.name}
                  {step.detail && <span className="turn-activity-detail" title={step.detail}>{step.detail}</span>}
                </span>
                {step.status !== 'completed' && (
                  <span className={`turn-activity-status st-${step.status}`}>{statuses[step.status]}</span>
                )}
              </li>
            );
          })}
          {!steps?.length && (
            <li className="turn-activity-placeholder">{failed ? '工具步骤暂不可用' : '正在载入工具步骤…'}</li>
          )}
        </ol>
      )}
    </section>
  );
}
