/** 可折叠执行步骤时间线：顶行「已完成 29s ⌄ / 执行中 12s ⌄」，展开后按时间顺序展示深度思考、已读取、编辑（+N -M）与运行命令，每步可点开查看详情。 */

import { memo, useEffect, useId, useState } from 'react';
import { formatElapsedTime } from '../format';
import type { TaskInfo, TaskResult, ToolStepRecord } from '../types';
import {
  IconBot,
  IconChevronRight,
  IconEdit,
  IconEye,
  IconFile,
  IconFolder,
  IconImage,
  IconSearch,
  IconTerminal,
} from './Icons';

const statuses: Record<ToolStepRecord['status'], string> = {
  running: '进行中',
  completed: '完成',
  failed: '失败',
  cancelled: '已停止',
  interrupted: '已中断',
};

// 从文件路径中提取最后一级文件名
function basename(path: string): string {
  const clean = path.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

// 计算运行中任务自开始以来的实时耗时文案
function formatLiveElapsed(startedAt?: string, nowMs = Date.now()): string {
  if (!startedAt) return '';
  const start = Date.parse(startedAt);
  if (Number.isNaN(start)) return '';
  const sec = Math.max(0, Math.floor((nowMs - start) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

/** 单轮任务执行步骤时间线属性。 */
interface TurnActivityProps {
  taskId: string;
  status?: TaskInfo['status'];
  startedAt?: string;
  durationMs?: number;
  hasSteps: boolean;
  steps?: ToolStepRecord[];
  expandByDefault: boolean;
  loadTaskResult: (taskId: string) => Promise<TaskResult | undefined>;
  onOpenReviewFile?: (taskId: string, filePath: string) => void;
  onOpenProjectFile?: (taskId: string, filePath: string) => void;
}

/** 渲染单轮任务的耗时摘要与可展开的工具/思考步骤列表。 */
export const TurnActivity = memo(function TurnActivity({
  taskId,
  status,
  startedAt,
  durationMs,
  hasSteps,
  steps,
  expandByDefault,
  loadTaskResult,
  onOpenReviewFile,
  onOpenProjectFile,
}: TurnActivityProps) {
  const panelId = useId();
  const running = status === 'queued' || status === 'running';
  const [open, setOpen] = useState(expandByDefault);
  const [expandedStepIds, setExpandedStepIds] = useState<Record<string, boolean>>({});
  const [failed, setFailed] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => setOpen(expandByDefault), [expandByDefault]);

  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running]);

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

  const elapsed = running ? formatLiveElapsed(startedAt, nowMs) : formatElapsedTime(durationMs);

  let prefix = '已完成';
  if (running) prefix = '执行中';
  else if (status === 'failed') prefix = '失败';
  else if (status === 'cancelled') prefix = '已停止';
  else if (status === 'interrupted') prefix = '已中断';

  const headerLabel = elapsed ? `${prefix} ${elapsed}` : hasSteps ? '执行过程' : prefix;
  const canExpand = hasSteps || running;

  if (!canExpand) {
    return elapsed ? <div className="turn-activity-label">{headerLabel}</div> : null;
  }

  // 切换单条步骤详情输出的展开/收起状态
  const toggleStep = (id: string) => {
    setExpandedStepIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <section className="turn-activity">
      <button
        type="button"
        className={`turn-activity-toggle ${running ? 'is-running' : ''}`}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        {running && <span className="turn-live-dot" aria-hidden="true" />}
        <span>{headerLabel}</span>
        <IconChevronRight className={`turn-chevron ${open ? 'is-open' : ''}`} aria-hidden="true" />
      </button>

      {open && (
        <ol id={panelId} className="turn-activity-steps">
          {steps?.map((step) => {
            const stepOpen = Boolean(expandedStepIds[step.id]);
            const hasOutput = Boolean(step.output && step.output.trim());

            // 深度思考独立极简行，可点击展开思考过程原文
            if (step.name === 'thinking') {
              return (
                <li className="turn-step-block" key={step.id}>
                  <button
                    type="button"
                    className={`turn-step-row thinking-row ${hasOutput ? 'clickable' : ''}`}
                    onClick={() => hasOutput && toggleStep(step.id)}
                    disabled={!hasOutput}
                  >
                    <span className="turn-thinking-label">深度思考</span>
                    {step.status === 'running' ? (
                      <span className="turn-activity-status st-running">思考中…</span>
                    ) : step.detail ? (
                      <span className="turn-step-muted">{step.detail}</span>
                    ) : null}
                    {hasOutput && (
                      <IconChevronRight className={`turn-step-chevron ${stepOpen ? 'is-open' : ''}`} />
                    )}
                  </button>
                  {stepOpen && hasOutput && <pre className="turn-step-output thinking">{step.output}</pre>}
                </li>
              );
            }

            // 读取文件行：👁 已读取 Sidebar.tsx
            if (step.name === 'read_file') {
              const filePath = step.detail || '';
              return (
                <li className="turn-step-block" key={step.id}>
                  <div className="turn-step-row">
                    <IconEye className="ico sm turn-step-ico" />
                    <span className="turn-step-verb">已读取</span>
                    {filePath && (
                      <button
                        type="button"
                        className="turn-file-link"
                        title={filePath}
                        onClick={() => {
                          if (hasOutput) toggleStep(step.id);
                          else onOpenProjectFile?.(taskId, filePath);
                        }}
                      >
                        {basename(filePath)}
                      </button>
                    )}
                    {step.status !== 'completed' && (
                      <span className={`turn-activity-status st-${step.status}`}>{statuses[step.status]}</span>
                    )}
                    {hasOutput && (
                      <button
                        type="button"
                        className="turn-expand-btn"
                        aria-label="展开读取摘要"
                        onClick={() => toggleStep(step.id)}
                      >
                        <IconChevronRight className={`turn-step-chevron ${stepOpen ? 'is-open' : ''}`} />
                      </button>
                    )}
                  </div>
                  {stepOpen && hasOutput && <pre className="turn-step-output">{step.output}</pre>}
                </li>
              );
            }

            // 编辑/写入文件行：✎ 编辑 Sidebar.tsx +0 −1
            if (step.name === 'write_file' || step.name === 'edit_file' || step.name === 'apply_patch') {
              const filePath = step.detail || '';
              const showStat = (step.added || 0) > 0 || (step.removed || 0) > 0;
              const isPatch = step.name === 'apply_patch';
              return (
                <li className="turn-step-block" key={step.id}>
                  <div className="turn-step-row">
                    <IconEdit className="ico sm turn-step-ico" />
                    <span className="turn-step-verb">{isPatch ? '批量补丁' : '编辑'}</span>
                    {filePath &&
                      (isPatch ? (
                        <button
                          type="button"
                          className="turn-step-caption"
                          title={filePath}
                          onClick={() => hasOutput && toggleStep(step.id)}
                        >
                          {filePath}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="turn-file-link"
                          title={`查看 ${filePath} 差异`}
                          onClick={() => onOpenReviewFile?.(taskId, filePath)}
                        >
                          {basename(filePath)}
                        </button>
                      ))}
                    {showStat && (
                      <span className="turn-diff-stat">
                        <em className="add">+{step.added || 0}</em>{' '}
                        <em className="del">−{step.removed || 0}</em>
                      </span>
                    )}
                    {step.status !== 'completed' && (
                      <span className={`turn-activity-status st-${step.status}`}>{statuses[step.status]}</span>
                    )}
                    {hasOutput && (
                      <button
                        type="button"
                        className="turn-expand-btn"
                        aria-label="展开差异预览"
                        onClick={() => toggleStep(step.id)}
                      >
                        <IconChevronRight className={`turn-step-chevron ${stepOpen ? 'is-open' : ''}`} />
                      </button>
                    )}
                  </div>
                  {stepOpen && hasOutput && <pre className="turn-step-output">{step.output}</pre>}
                </li>
              );
            }

            // 运行命令 / 列出目录 / 搜索代码 / 查找文件 / 查看图片 / 网页截图 / Git 查询 / 探索子 Agent / 联网搜索
            const isBot = step.name === 'delegate_bot' || step.name === 'computer_use';
            const isCmd = step.name === 'run_command' || step.name === 'git_status' || step.name === 'git_diff' || step.name === 'desktop_action' || step.name === 'browser_control';
            const isSearch =
              step.name === 'web_search' || step.name === 'grep_search' || step.name === 'explore_codebase' || step.name === 'desktop_inspect';
            const isFind = step.name === 'find_files';
            const isImg = step.name === 'read_image' || step.name === 'preview_screenshot' || step.name === 'desktop_screenshot';
            const Icon = isBot
              ? IconBot
              : isCmd
                ? IconTerminal
                : isSearch
                  ? IconSearch
                  : isFind
                    ? IconFile
                    : isImg
                      ? IconImage
                      : IconFolder;
            const verb =
              step.name === 'delegate_bot' ? '委派 Bot' :
              step.name === 'computer_use' ? '委托电脑操控' :
              step.name === 'desktop_inspect' ? '检查桌面界面' :
              step.name === 'desktop_screenshot' ? '截取桌面画面' :
              step.name === 'desktop_action' ? '操控桌面' :
              step.name === 'browser_control' ? '操控浏览器' :
              step.name === 'ask_user' ? '询问用户' :
              step.name.startsWith('mcp_') ? '外部工具 · ' + step.name.slice(4) :
              step.name === 'code_intelligence' ? '代码分析' :
              step.name === 'run_command'
                ? ''
                : step.name === 'explore_codebase'
                  ? '探索代码库'
                  : step.name === 'git_status'
                    ? '查看 Git 状态'
                    : step.name === 'git_diff'
                      ? '查看代码差异'
                      : step.name === 'preview_screenshot'
                        ? '页面截图验收'
                        : step.name === 'grep_search'
                          ? '搜索代码'
                          : step.name === 'web_search'
                            ? '搜索网页'
                            : isFind
                              ? '查找文件'
                              : isImg
                                ? '查看图片'
                                : '列出目录';
            let labelText = step.detail || step.name;
            if (step.name === 'run_command' && step.detail?.includes(' · ')) {
              // 优先显示简洁中文用途（如“查找计数徽标样式”），点击展开后可看完整命令与输出
              const parts = step.detail.split(' · ');
              labelText = parts[1] || parts[0];
            }

            return (
              <li className="turn-step-block" key={step.id}>
                <button
                  type="button"
                  className={`turn-step-row ${hasOutput ? 'clickable' : ''}`}
                  title={step.detail || step.name}
                  onClick={() => hasOutput && toggleStep(step.id)}
                  disabled={!hasOutput}
                >
                  <Icon className="ico sm turn-step-ico" />
                  {verb && <span className="turn-step-verb">{verb}</span>}
                  <span className={`turn-step-caption ${stepOpen ? 'is-active' : ''}`}>{labelText}</span>
                  {step.status !== 'completed' && (
                    <span className={`turn-activity-status st-${step.status}`}>{statuses[step.status]}</span>
                  )}
                  {hasOutput && (
                    <IconChevronRight className={`turn-step-chevron ${stepOpen ? 'is-open' : ''}`} />
                  )}
                </button>
                {stepOpen && hasOutput && <pre className="turn-step-output">{step.output}</pre>}
              </li>
            );
          })}
          {!steps?.length && (
            <li className="turn-activity-placeholder">
              {running ? '正在准备下一步操作…' : failed ? '工具步骤暂不可用' : '正在载入执行步骤…'}
            </li>
          )}
        </ol>
      )}
    </section>
  );
});
