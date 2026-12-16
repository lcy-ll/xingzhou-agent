/** 右侧「上下文洞察」抽屉：上下文构成、逐轮时间线、文件/命令/工具活动。 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { engineCall, handleTitlebarDoubleClick } from '../../bridge';
import { formatCompactTokens } from '../../format';
import type { ContextBreakdown, ContextStep } from '../../types';
import type { ContextInsightsData } from './types';
import { IconClose, IconFile, IconRefresh, IconSearch, IconTerminal } from '../../components/Icons';
import { IconInsights } from './InsightsIcon';
import './context-insights.css';

type InsightsTab = 'context' | 'files' | 'commands' | 'tools';

const CATEGORIES: { key: keyof ContextBreakdown; label: string; color: string; hint: string }[] = [
  { key: 'system', label: '系统提示词', color: 'var(--ci-system)', hint: '角色、规则、项目说明与技能注入' },
  { key: 'tools', label: '工具定义', color: 'var(--ci-tools)', hint: '工具名称、说明与 JSON 参数定义' },
  { key: 'user', label: '用户消息', color: 'var(--ci-user)', hint: '当前与历史用户输入' },
  { key: 'assistant', label: '助手回复', color: 'var(--ci-assistant)', hint: '历史助手正文' },
  { key: 'reasoning', label: '推理内容', color: 'var(--ci-reasoning)', hint: '回传的思考链' },
  { key: 'toolCalls', label: '工具调用', color: 'var(--ci-calls)', hint: '工具名与参数' },
  { key: 'toolResults', label: '工具结果', color: 'var(--ci-results)', hint: '读取、搜索与命令输出' },
  { key: 'images', label: '图片附件', color: 'var(--ci-images)', hint: '按 768 token/张估算' },
];

const SOURCE_LABELS: Record<string, string> = {
  reported: '服务商实报',
  estimated: '本地估算',
  mixed: '实报与估算混合',
};

function breakdownSum(value?: ContextBreakdown): number {
  if (!value) return 0;
  return CATEGORIES.reduce((sum, item) => sum + (value[item.key] || 0), 0);
}

function stepKey(step: ContextStep): string {
  return `${step.taskId || ''}:${step.round}:${step.at}`;
}

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatNumber(n: number): string {
  return Number.isFinite(n) ? Math.round(n).toLocaleString() : '0';
}

function percentText(part: number, total: number): string {
  if (total <= 0) return '—';
  return `${((part / total) * 100).toFixed(1)}%`;
}

interface ContextInsightsDrawerProps {
  chatId: string | null;
  isRunning: boolean;
  revisionKey: string;
  onClose: () => void;
}

export function ContextInsightsDrawer({ chatId, isRunning, revisionKey, onClose }: ContextInsightsDrawerProps) {
  const [tab, setTab] = useState<InsightsTab>('context');
  const [data, setData] = useState<ContextInsightsData | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const requestRef = useRef(0);

  const load = useCallback(
    async (showLoading = false) => {
      if (!chatId) {
        setData(null);
        setError('');
        return;
      }
      const gen = ++requestRef.current;
      if (showLoading) setLoading(true);
      try {
        const next = await engineCall<ContextInsightsData>('context.insights', { chatId });
        if (gen !== requestRef.current) return;
        setData(next);
        setError('');
      } catch (err) {
        if (gen !== requestRef.current) return;
        setError(err instanceof Error ? err.message : '读取上下文洞察失败');
      } finally {
        if (gen === requestRef.current) setLoading(false);
      }
    },
    [chatId],
  );

  useEffect(() => {
    setData(null);
    setSelectedKey(null);
    void load(true);
  }, [chatId, load]);

  useEffect(() => {
    void load(false);
  }, [revisionKey, load]);

  useEffect(() => {
    if (!isRunning) return;
    const timer = window.setInterval(() => void load(false), 2500);
    return () => window.clearInterval(timer);
  }, [isRunning, load]);

  const steps = data?.steps || [];
  const selectedStep = useMemo(() => {
    if (steps.length === 0) return null;
    if (selectedKey) {
      const found = steps.find((step) => stepKey(step) === selectedKey);
      if (found) return found;
    }
    return steps[steps.length - 1];
  }, [steps, selectedKey]);

  const totals = data?.totals;
  const windowSize = selectedStep?.contextWindow || totals?.contextWindow || 0;
  const breakdown = selectedStep?.breakdown;
  const rawSum = breakdownSum(breakdown);
  const scaledTokens = breakdown && rawSum > 0 ? selectedStep?.inputTokens || rawSum : 0;
  const totalContext = selectedStep?.inputTokens || totals?.latestContextTokens || 0;
  const occupancy = windowSize > 0 ? Math.min(100, (totalContext / windowSize) * 100) : null;

  const recentSteps = steps.length > 36 ? steps.slice(steps.length - 36) : steps;
  const maxInput = recentSteps.reduce((max, step) => Math.max(max, step.inputTokens), 1);
  const selectedTokens = selectedStep?.inputTokens || 0;

  const composition = useMemo(() => {
    if (!breakdown) return [];
    return CATEGORIES.map((category) => {
      const raw = breakdown[category.key] || 0;
      const tokens = rawSum > 0 ? (raw / rawSum) * scaledTokens : 0;
      return { ...category, raw, tokens, percent: scaledTokens > 0 ? (tokens / scaledTokens) * 100 : 0 };
    }).filter((item) => item.raw > 0);
  }, [breakdown, rawSum, scaledTokens]);

  const hasAnyData = Boolean(steps.length > 0 || totals?.requests || totals?.totalTokens);

  const tabButton = (id: InsightsTab, label: string, badge?: number, Icon = IconFile) => (
    <button type="button" className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>
      <Icon className="ico sm" />
      <span>{label}</span>
      {badge !== undefined && badge > 0 && <em className="tab-badge">{badge}</em>}
    </button>
  );

  return (
    <aside className="review-drawer insights-drawer">
      <div className="review-head wails-drag" onDoubleClick={handleTitlebarDoubleClick}>
        <div className="insights-head-title">
          <IconInsights className="ico sm" />
          <strong>上下文洞察</strong>
          {data?.title && <span className="insights-chat-title" title={data.title}>{data.title}</span>}
        </div>
        <div className="review-head-actions wails-no-drag">
          <button type="button" className="icon-btn" onClick={() => void load(true)} title="刷新上下文洞察">
            <IconRefresh />
          </button>
          <button type="button" className="icon-btn" onClick={onClose} title="关闭上下文洞察">
            <IconClose />
          </button>
        </div>
      </div>

      <div className="review-tabs insights-tabs">
        {tabButton('context', '上下文', steps.length || undefined, IconInsights)}
        {tabButton('files', '文件', data?.files.length, IconFile)}
        {tabButton('commands', '命令', data?.commands.length, IconTerminal)}
        {tabButton('tools', '工具', data?.tools.length, IconSearch)}
      </div>

      <div className="review-body insights-body">
        {error && <div className="insights-error">{error}</div>}
        {!chatId && <div className="review-empty">先创建或选择一个聊天。</div>}
        {chatId && loading && !data && <div className="review-empty">正在读取上下文洞察…</div>}
        {chatId && !loading && data && !hasAnyData && (
          <div className="review-empty">当前对话还没有模型用量记录。发送一条消息后，这里会显示上下文构成与逐轮时间线。</div>
        )}

        {chatId && data && hasAnyData && tab === 'context' && (
          <>
            {totals && (
              <div className="insights-kpis">
                <div className="insights-kpi">
                  <span>累计 Token</span>
                  <strong>{formatCompactTokens(totals.totalTokens)}</strong>
                  <small>
                    输入 {formatCompactTokens(totals.inputTokens)} · 输出 {formatCompactTokens(totals.outputTokens)}
                  </small>
                </div>
                <div className="insights-kpi">
                  <span>模型请求</span>
                  <strong>{formatNumber(totals.requests)}</strong>
                  <small>{totals.tasks} 个任务{totals.changedFiles > 0 ? ` · 改动 ${totals.changedFiles} 个文件` : ''}</small>
                </div>
                <div className="insights-kpi">
                  <span>峰值上下文</span>
                  <strong>{formatCompactTokens(totals.peakContextTokens)}</strong>
                  <small>
                    {totals.contextWindow ? `窗口占用 ${percentText(totals.peakContextTokens, totals.contextWindow)}` : '未配置上下文窗口'}
                  </small>
                </div>
                <div className="insights-kpi">
                  <span>工具调用</span>
                  <strong>{formatNumber(totals.toolCalls)}</strong>
                  <small>
                    命令 {formatNumber(totals.commands)}
                    {totals.failedToolCalls > 0 ? ` · 失败步骤 ${totals.failedToolCalls}` : ''}
                  </small>
                </div>
              </div>
            )}

            {selectedStep && breakdown && rawSum > 0 ? (
              <section className="insights-card">
                <div className="insights-card-head">
                  <div>
                    <strong>上下文构成</strong>
                    <span>
                      第 {selectedStep.round} 次请求 · {formatClock(selectedStep.at)}
                    </span>
                  </div>
                  <span className="usage-source-tag">{SOURCE_LABELS[selectedStep.source] || selectedStep.source || '估算'}</span>
                </div>
                <div className="insights-composition-total">
                  <strong>{formatNumber(selectedStep.inputTokens)}</strong>
                  <small>
                    token
                    {windowSize > 0 && ` / ${formatCompactTokens(windowSize)}（${occupancy?.toFixed(1)}%）`}
                    {' · '}输出 {formatNumber(selectedStep.outputTokens)}
                  </small>
                </div>
                <div className="insights-stack-bar" aria-label="上下文构成占比">
                  {composition.map((item) => (
                    <span
                      key={item.key}
                      style={{ width: `${item.percent}%`, background: item.color }}
                      title={`${item.label} ${formatNumber(item.tokens)} token（${item.percent.toFixed(1)}%）`}
                    />
                  ))}
                </div>
                <div className="insights-legend">
                  {composition.map((item) => (
                    <div key={item.key} className="insights-legend-row" title={item.hint}>
                      <i style={{ background: item.color }} />
                      <span>{item.label}</span>
                      <strong>{formatNumber(item.tokens)}</strong>
                      <small>{item.percent.toFixed(1)}%</small>
                    </div>
                  ))}
                </div>
                <p className="insights-note">分类 token 按提示词结构估算，并以服务商实报的上下文总量归一分摊；用于观察占比变化。</p>
              </section>
            ) : (
              !steps.length && (
                <div className="insights-note-box">
                  历史记录只保存了总用量，没有逐轮分类明细；从本次版本开始的新请求会自动记录上下文构成与时间线。
                </div>
              )
            )}

            {steps.length > 0 && (
              <section className="insights-card">
                <div className="insights-card-head">
                  <div>
                    <strong>上下文时间线</strong>
                    <span>
                      共 {steps.length} 次请求{steps.length > recentSteps.length ? `，显示最近 ${recentSteps.length} 次` : ''}
                    </span>
                  </div>
                  <span className="insights-timeline-scale">峰值 {formatCompactTokens(maxInput)} token</span>
                </div>
                <div className="insights-timeline" role="list" aria-label="每次模型请求的上下文组成">
                  {recentSteps.map((step) => {
                    const b = step.breakdown;
                    const sum = breakdownSum(b);
                    const height = Math.max(5, (step.inputTokens / maxInput) * 116);
                    const key = stepKey(step);
                    const active = selectedStep ? stepKey(selectedStep) === key : false;
                    const prevIndex = steps.indexOf(step) - 1;
                    const prev = prevIndex >= 0 ? steps[prevIndex] : null;
                    const dropped = prev && prev.inputTokens > 0 && step.inputTokens < prev.inputTokens * 0.82;
                    return (
                      <button
                        key={key}
                        type="button"
                        role="listitem"
                        className={`insights-bar-col ${active ? 'active' : ''}`}
                        onClick={() => setSelectedKey(key)}
                        title={`第 ${step.round} 次请求 · ${formatClock(step.at)}\n上下文 ${formatNumber(step.inputTokens)} token · 输出 ${formatNumber(step.outputTokens)} token${dropped ? '\n上下文较上次明显下降（压缩/裁剪）' : ''}`}
                      >
                        {dropped && <span className="insights-drop-mark">↓</span>}
                        <span className="insights-bar-stack" style={{ height: `${height}px` }}>
                          {sum > 0 ? (
                            CATEGORIES.filter((c) => (b[c.key] || 0) > 0).map((c) => (
                              <i
                                key={c.key}
                                style={{ height: `${((b[c.key] || 0) / sum) * 100}%`, background: c.color }}
                              />
                            ))
                          ) : (
                            <i style={{ height: '100%', background: 'var(--line-strong)' }} />
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <div className="insights-timeline-foot">
                  <span>点击柱子查看该次请求构成</span>
                  <span>当前选中 {selectedStep ? `#${selectedStep.round} · ${formatNumber(selectedTokens)} token` : '—'}</span>
                </div>
              </section>
            )}
          </>
        )}

        {chatId && data && hasAnyData && tab === 'files' && (
          <section className="insights-card">
            <div className="insights-card-head">
              <div>
                <strong>文件活动</strong>
                <span>{data.files.length} 个改动文件</span>
              </div>
            </div>
            {data.files.length === 0 ? (
              <div className="insights-empty">当前对话还没有写入或编辑文件。</div>
            ) : (
              <div className="insights-list">
                {data.files.map((file) => (
                  <div key={file.path} className="insights-file-row">
                    <div className="insights-file-main">
                      <IconFile className="ico sm" />
                      <span title={file.path}>{file.path}</span>
                    </div>
                    <div className="insights-file-meta">
                      {file.change && <em className="insights-chip">{file.change}</em>}
                      {file.added > 0 && <span className="insights-add">+{file.added}</span>}
                      {file.removed > 0 && <span className="insights-del">-{file.removed}</span>}
                      <small>{file.operations} 次</small>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {chatId && data && hasAnyData && tab === 'commands' && (
          <section className="insights-card">
            <div className="insights-card-head">
              <div>
                <strong>命令执行</strong>
                <span>
                  共 {data.commands.length} 条记录{totals && totals.failedCommands > 0 ? ` · 失败/取消 ${totals.failedCommands}` : ''}
                </span>
              </div>
            </div>
            {data.commands.length === 0 ? (
              <div className="insights-empty">当前对话还没有运行本地命令。</div>
            ) : (
              <div className="insights-list">
                {[...data.commands].reverse().map((command, index) => {
                  const failed = command.exitCode !== 0 || command.timedOut || command.cancelled;
                  return (
                    <div key={`${command.taskId}-${index}`} className="insights-command-row">
                      <span className={`insights-status-dot ${failed ? 'fail' : 'ok'}`} />
                      <div className="insights-command-main">
                        <div className="insights-command-top">
                          {command.program && <em className="insights-chip">{command.program}</em>}
                          <span className={`insights-exit ${failed ? 'fail' : 'ok'}`}>
                            {command.timedOut ? '超时' : command.cancelled ? '已停止' : `退出码 ${command.exitCode}`}
                          </span>
                          {command.durationMs !== undefined && (
                            <small>{command.durationMs >= 1000 ? `${(command.durationMs / 1000).toFixed(1)}s` : `${command.durationMs}ms`}</small>
                          )}
                        </div>
                        <code title={command.command}>{command.command || '（空命令）'}</code>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {chatId && data && hasAnyData && tab === 'tools' && (
          <section className="insights-card">
            <div className="insights-card-head">
              <div>
                <strong>工具调用</strong>
                <span>
                  共 {formatNumber(totals?.toolCalls || 0)} 次{totals && totals.failedToolCalls > 0 ? ` · 失败 ${totals.failedToolCalls}` : ''}
                </span>
              </div>
            </div>
            {data.tools.length === 0 ? (
              <div className="insights-empty">当前对话还没有工具调用记录。</div>
            ) : (
              <div className="insights-tool-list">
                {data.tools.map((tool) => {
                  const maxCount = data.tools[0]?.count || 1;
                  return (
                    <div key={tool.name} className="insights-tool-row">
                      <div className="insights-tool-label">
                        <code>{tool.name}</code>
                        <span>
                          {tool.count} 次{tool.failed > 0 ? ` · 失败 ${tool.failed}` : ''}
                        </span>
                      </div>
                      <div className="insights-tool-track">
                        <span style={{ width: `${Math.max(4, (tool.count / maxCount) * 100)}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>
    </aside>
  );
}
