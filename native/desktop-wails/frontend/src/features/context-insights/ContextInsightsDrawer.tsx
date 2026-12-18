/** 右侧「上下文洞察」抽屉：上下文统计、Token 构成、耗时、逐轮时间线、上下文浏览器与文件/命令/工具活动。 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { engineCall, handleTitlebarDoubleClick } from '../../bridge';
import { formatCompactTokens } from '../../format';
import type { ContextBreakdown, ContextGroup, ContextStep } from '../../types';
import type { ContextInsightsData, InsightTotals } from './types';
import { IconClose, IconFile, IconRefresh, IconSearch, IconSparkle, IconTerminal } from '../../components/Icons';
import { IconInsights } from './InsightsIcon';
import './context-insights.css';

/** 洞察抽屉标签页与时间线指标类型。 */
type InsightsTab = 'context' | 'files' | 'commands' | 'tools' | 'usage';
type TimelineMetric = 'tokens' | 'time';

/** 上下文分类的显示名称、色标与提示定义。 */
interface CategoryDef {
  key: keyof ContextBreakdown;
  label: string;
  color: string;
  hint: string;
}

const CATEGORIES: CategoryDef[] = [
  { key: 'system', label: '系统提示词', color: 'var(--ci-system)', hint: '角色设定与核心行动规则' },
  { key: 'skills', label: '技能注入', color: 'var(--ci-skills)', hint: '按任务自动挂载的专项规范手册' },
  { key: 'injected', label: '注入内容', color: 'var(--ci-injected)', hint: '工作区环境、项目规则、恢复记录与工作记忆摘要' },
  { key: 'tools', label: '工具定义', color: 'var(--ci-tools)', hint: '工具名称、说明与 JSON 参数定义' },
  { key: 'user', label: '用户消息', color: 'var(--ci-user)', hint: '当前与历史用户输入' },
  { key: 'assistant', label: '助手消息', color: 'var(--ci-assistant)', hint: '历史助手正文' },
  { key: 'reasoning', label: '模型思考', color: 'var(--ci-reasoning)', hint: '回传的思考链' },
  { key: 'toolCalls', label: '工具调用', color: 'var(--ci-calls)', hint: '工具名与参数' },
  { key: 'toolResults', label: '工具结果', color: 'var(--ci-results)', hint: '读取、搜索与命令输出' },
  { key: 'images', label: '图片附件', color: 'var(--ci-images)', hint: '按 768 token/张估算' },
];

const CATEGORY_BY_KEY: Record<string, CategoryDef> = Object.fromEntries(CATEGORIES.map((item) => [item.key, item]));

const PHASE_DEFS: { key: 'waitMs' | 'thinkMs' | 'replyMs' | 'toolMs' | 'otherMs'; label: string; color: string }[] = [
  { key: 'waitMs', label: '模型等待', color: 'var(--ci-phase-wait)' },
  { key: 'thinkMs', label: '模型思考', color: 'var(--ci-phase-think)' },
  { key: 'replyMs', label: '模型回复', color: 'var(--ci-phase-reply)' },
  { key: 'toolMs', label: '工具执行', color: 'var(--ci-phase-tool)' },
  { key: 'otherMs', label: '其他开销', color: 'var(--ci-phase-other)' },
];

const SOURCE_LABELS: Record<string, string> = {
  reported: '服务商实报',
  estimated: '本地估算',
  mixed: '实报与估算混合',
};

// 求和单步上下文结构中各分类的估算 token 数
function breakdownSum(value?: ContextBreakdown): number {
  if (!value) return 0;
  return CATEGORIES.reduce((sum, item) => sum + (Number(value[item.key]) || 0), 0);
}

// 生成单次模型请求步骤的唯一键
function stepKey(step: ContextStep): string {
  return `${step.taskId || ''}:${step.round}:${step.at}`;
}

// 将 ISO 时间戳格式化为 24 小时制时分秒
function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

// 格式化整数数值为千分位文本
function formatNumber(n: number): string {
  return Number.isFinite(n) ? Math.round(n).toLocaleString() : '0';
}

// 计算占比百分比文本
function percentText(part: number, total: number): string {
  if (total <= 0) return '—';
  return `${((part / total) * 100).toFixed(1)}%`;
}

// 将毫秒耗时格式化为 ms / s / m s
function formatDuration(ms?: number): string {
  if (!ms || ms <= 0) return '0ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  return `${minutes}m ${seconds}s`;
}

/** 环形图单个分段数据。 */
interface DonutSegment {
  key: string;
  label: string;
  value: number;
  color: string;
}

// 轻量 SVG 环形占比图组件，用于展示 Token 构成与耗时分布
function Donut({ segments, centerTop, centerBottom, size = 92, thickness = 13 }: {
  segments: DonutSegment[];
  centerTop: string;
  centerBottom: string;
  size?: number;
  thickness?: number;
}) {
  const total = segments.reduce((sum, item) => sum + item.value, 0);
  const radius = (size - thickness) / 2;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="insights-donut" aria-hidden="true">
      <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--line)" strokeWidth={thickness} />
      {total > 0 &&
        segments
          .filter((item) => item.value > 0)
          .map((item) => {
            const length = (item.value / total) * circumference;
            const visible = Math.max(length - 1.2, 0.5);
            const dash = `${visible} ${Math.max(circumference - visible, 0)}`;
            const node = (
              <circle
                key={item.key}
                cx={size / 2}
                cy={size / 2}
                r={radius}
                fill="none"
                stroke={item.color}
                strokeWidth={thickness}
                strokeDasharray={dash}
                strokeDashoffset={-offset}
                transform={`rotate(-90 ${size / 2} ${size / 2})`}
              >
                <title>{`${item.label} ${formatNumber(item.value)}（${percentText(item.value, total)}）`}</title>
              </circle>
            );
            offset += length;
            return node;
          })}
      <text x="50%" y="45%" textAnchor="middle" className="insights-donut-value">{centerTop}</text>
      <text x="50%" y="61%" textAnchor="middle" className="insights-donut-label">{centerBottom}</text>
    </svg>
  );
}

// 提取单次请求步骤的总耗时（毫秒）
function stepDuration(step: ContextStep): number {
  return Math.max(0, Number(step.durationMs) || 0);
}

// 提取单次请求在等待/思考/回复/其他各阶段的毫秒耗时
function stepPhase(step: ContextStep, key: 'waitMs' | 'thinkMs' | 'replyMs' | 'otherMs'): number {
  const duration = stepDuration(step);
  const wait = Math.max(0, Number(step.waitMs) || 0);
  const think = Math.max(0, Number(step.thinkMs) || 0);
  const reply = Math.max(0, Number(step.replyMs) || 0);
  if (key === 'waitMs') return wait;
  if (key === 'thinkMs') return think;
  if (key === 'replyMs') return reply;
  return Math.max(0, duration - wait - think - reply);
}

// 安全读取汇总统计对象中的数值字段
function totalsNumber(totals: InsightTotals | undefined, key: keyof InsightTotals): number {
  if (!totals) return 0;
  const value = totals[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** 本地保存的模型单价配置（单位：元 / 百万 token），仅用于面板内费用估算。 */
interface UsagePricing {
  input: number;
  output: number;
}

const PRICING_KEY = 'xingzhou.ui.usagePricing';

// 读取已保存的单价配置，异常或缺失时回退为 0（只显示 token，不虚构费用）
function readPricing(): UsagePricing {
  try {
    const raw = window.localStorage.getItem(PRICING_KEY);
    if (!raw) return { input: 0, output: 0 };
    const parsed = JSON.parse(raw) as Partial<UsagePricing>;
    return {
      input: Number.isFinite(Number(parsed.input)) && Number(parsed.input) >= 0 ? Number(parsed.input) : 0,
      output: Number.isFinite(Number(parsed.output)) && Number(parsed.output) >= 0 ? Number(parsed.output) : 0,
    };
  } catch {
    return { input: 0, output: 0 };
  }
}

// 按输入/输出 token 与单价估算费用（元）
function estimateCost(input: number, output: number, pricing: UsagePricing): number {
  return (input * pricing.input + output * pricing.output) / 1_000_000;
}

// 格式化估算费用，小额保留四位小数
function formatCost(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '—';
  if (value < 0.01) return `¥${value.toFixed(4)}`;
  if (value < 1) return `¥${value.toFixed(3)}`;
  return `¥${value.toFixed(2)}`;
}

/** 上下文洞察抽屉属性。 */
interface ContextInsightsDrawerProps {
  chatId: string | null;
  isRunning: boolean;
  revisionKey: string;
  onClose: () => void;
}

/** 右侧上下文洞察抽屉主组件，轮询并展示会话级上下文构成、耗时、时间线与活动清单。 */
export function ContextInsightsDrawer({ chatId, isRunning, revisionKey, onClose }: ContextInsightsDrawerProps) {
  const [tab, setTab] = useState<InsightsTab>('context');
  const [data, setData] = useState<ContextInsightsData | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [timelineMetric, setTimelineMetric] = useState<TimelineMetric>('tokens');
  const [timelineDelta, setTimelineDelta] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [pricing, setPricing] = useState<UsagePricing>(readPricing);
  const requestRef = useRef(0);

  useEffect(() => {
    try {
      window.localStorage.setItem(PRICING_KEY, JSON.stringify(pricing));
    } catch {
      // 忽略受限存储错误
    }
  }, [pricing]);

  // 向引擎拉取当前会话的上下文洞察数据，并通过自增代数丢弃过期响应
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
    setExpandedGroups({});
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
  const cache = steps.reduce((acc, step) => {
    if (step.cachedTokens != null) {
      acc.known += step.inputTokens;
      acc.hit += step.cachedTokens;
    }
    return acc;
  }, {known: 0, hit: 0});
  const scaledTokens = breakdown && rawSum > 0 ? selectedStep?.inputTokens || rawSum : 0;
  const totalContext = selectedStep?.inputTokens || totals?.latestContextTokens || 0;
  const occupancy = windowSize > 0 ? Math.min(100, (totalContext / windowSize) * 100) : null;

  const recentSteps = steps.length > 36 ? steps.slice(steps.length - 36) : steps;
  const selectedTokens = selectedStep?.inputTokens || 0;

  const composition = useMemo(() => {
    if (!breakdown) return [];
    return CATEGORIES.map((category) => {
      const raw = Number(breakdown[category.key]) || 0;
      const tokens = rawSum > 0 ? (raw / rawSum) * scaledTokens : 0;
      return { ...category, raw, tokens, percent: scaledTokens > 0 ? (tokens / scaledTokens) * 100 : 0 };
    }).filter((item) => item.raw > 0);
  }, [breakdown, rawSum, scaledTokens]);

  const cumulativeTokens = useMemo(() => {
    const sums: Record<string, number> = {};
    let total = 0;
    for (const step of steps) {
      const b = step.breakdown;
      const raw = breakdownSum(b);
      if (!b || raw <= 0) continue;
      const scale = step.inputTokens > 0 ? step.inputTokens / raw : 0;
      total += step.inputTokens;
      for (const category of CATEGORIES) {
        sums[category.key] = (sums[category.key] || 0) + (Number(b[category.key]) || 0) * scale;
      }
    }
    const rows = CATEGORIES.map((category) => {
      const tokens = sums[category.key] || 0;
      return { ...category, tokens, percent: total > 0 ? (tokens / total) * 100 : 0 };
    }).filter((item) => item.tokens > 0.5);
    return { rows, total };
  }, [steps]);

  const taskUsage = useMemo(() => {
    const map = new Map<string, { taskId: string; rounds: number; input: number; output: number; durationMs: number }>();
    for (const step of steps) {
      const key = step.taskId || 'unknown';
      const entry = map.get(key) || { taskId: key, rounds: 0, input: 0, output: 0, durationMs: 0 };
      entry.rounds += 1;
      entry.input += Number(step.inputTokens) || 0;
      entry.output += Number(step.outputTokens) || 0;
      entry.durationMs += stepDuration(step);
      map.set(key, entry);
    }
    return [...map.values()].reverse();
  }, [steps]);
  const totalInput = totals?.inputTokens || taskUsage.reduce((sum, item) => sum + item.input, 0);
  const totalOutput = totals?.outputTokens || taskUsage.reduce((sum, item) => sum + item.output, 0);
  const totalCost = estimateCost(totalInput, totalOutput, pricing);

  const timingSegments = useMemo(() => {
    if (!totals) return [] as (DonutSegment & { ms: number })[];
    return PHASE_DEFS.map((phase) => ({
      key: phase.key,
      label: phase.label,
      color: phase.color,
      value: totalsNumber(totals, phase.key),
      ms: totalsNumber(totals, phase.key),
    })).filter((item) => item.value > 0);
  }, [totals]);
  const activeMs = timingSegments.reduce((sum, item) => sum + item.ms, 0);

  const timelineValues = useMemo(
    () =>
      recentSteps.map((step) => {
        const value = timelineMetric === 'time' ? stepDuration(step) : step.inputTokens;
        if (!timelineDelta) return value;
        const index = steps.findIndex((item) => stepKey(item) === stepKey(step));
        const prev = index > 0 ? steps[index - 1] : null;
        const prevValue = prev ? (timelineMetric === 'time' ? stepDuration(prev) : prev.inputTokens) : 0;
        return Math.max(0, value - prevValue);
      }),
    [recentSteps, steps, timelineMetric, timelineDelta],
  );
  const maxTimelineValue = Math.max(...timelineValues, 1);

  const browserGroups: ContextGroup[] = selectedStep?.groups || [];
  const browserScale = rawSum > 0 && selectedStep ? selectedStep.inputTokens / rawSum : 1;

  const hasAnyData = Boolean(steps.length > 0 || totals?.requests || totals?.totalTokens);

  // 切换上下文浏览器中指定分类分组的展开/收起状态
  const toggleGroup = (key: string) => {
    setExpandedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  // 渲染洞察抽屉顶部标签切换按钮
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
        {tabButton('usage', '用量', undefined, IconSparkle)}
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
              <section className="insights-card insights-summary-card">
                <div className="insights-summary-grid">
                  <div className="insights-summary-item">
                    <span>轮次</span>
                    <strong>{formatNumber(totals.requests)}</strong>
                  </div>
                  <div className="insights-summary-item">
                    <span>步数</span>
                    <strong>{formatNumber(totalsNumber(totals, 'steps') || totals.toolCalls)}</strong>
                  </div>
                  <div className="insights-summary-item">
                    <span>技能注入</span>
                    <strong>{formatNumber(totalsNumber(totals, 'skillLoads'))}</strong>
                  </div>
                  <div className="insights-summary-item">
                    <span>模型回复</span>
                    <strong>{formatNumber(totalsNumber(totals, 'modelReplies'))}</strong>
                  </div>
                </div>
                <div className="insights-events-line">
                  <span>上下文事件</span>
                  <em className="insights-event-chip inject">注入 {formatNumber(totalsNumber(totals, 'injections'))}</em>
                  <em className="insights-event-chip compact">压缩 {formatNumber(totalsNumber(totals, 'compactions'))}</em>
                  <em className="insights-event-chip prune">剪枝 {formatNumber(totalsNumber(totals, 'prunes'))}</em>
                </div>
              </section>
            )}

            {totals && (
              <section className="insights-card">
                <div className="insights-activity-grid">
                  <div className="insights-activity-item">
                    <span>输入输出</span>
                    <strong>用户 {formatNumber(totalsNumber(totals, 'userMessages'))}</strong>
                    <small>
                      读取 {formatNumber(totalsNumber(totals, 'fileReads'))} · 写入 {formatNumber(totalsNumber(totals, 'fileWrites'))}
                    </small>
                  </div>
                  <div className="insights-activity-item">
                    <span>工具调用</span>
                    <strong>{formatNumber(totals.toolCalls)}</strong>
                    <small>{totals.failedToolCalls > 0 ? `失败 ${formatNumber(totals.failedToolCalls)}` : '全部成功'}</small>
                  </div>
                  <div className="insights-activity-item">
                    <span>命令执行</span>
                    <strong>{formatNumber(totals.commands)}</strong>
                    <small>{totals.failedCommands > 0 ? `失败/停止 ${formatNumber(totals.failedCommands)}` : '无失败'}</small>
                  </div>
                </div>
              </section>
            )}

            {selectedStep && breakdown && rawSum > 0 ? (
              <section className="insights-card">
                <div className="insights-card-head">
                  <div>
                    <strong>当前上下文</strong>
                    <span>
                      第 {selectedStep.round} 次请求 · {formatClock(selectedStep.at)}
                    </span>
                  </div>
                  <span className="usage-source-tag">{SOURCE_LABELS[selectedStep.source] || selectedStep.source || '估算'}</span>
                </div>
                <div className="insights-current-head">
                  <strong>{formatCompactTokens(totalContext)}</strong>
                  <small>
                    {windowSize > 0 ? ` / ${formatCompactTokens(windowSize)} tokens` : ' tokens'}
                    {occupancy !== null && ` · ${occupancy.toFixed(1)}% 上下文已用`}
                    {' · '}输出 {formatNumber(selectedStep.outputTokens)}
                  </small>
                </div>
                <div className="insights-progress" title={windowSize > 0 ? `${percentText(totalContext, windowSize)} 已用` : '未配置上下文窗口'}>
                  <span style={{ width: `${occupancy ?? 0}%` }} />
                </div>
                <div className="insights-cat-grid">
                  {composition.map((item) => (
                    <div key={item.key} className="insights-cat-item" title={item.hint}>
                      <i style={{ background: item.color }} />
                      <span>{item.label}</span>
                      <strong>≈{formatCompactTokens(item.tokens)}</strong>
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

            {cumulativeTokens.total > 0 && (
              <section className="insights-card">
                <div className="insights-card-head">
                  <div>
                    <strong>Token 统计</strong>
                    {cache.known > 0 && <span>缓存命中 {(100 * cache.hit / cache.known).toFixed(1)}% · 复用 {formatNumber(cache.hit)} token</span>}
                    <span>累计输入 {formatCompactTokens(cumulativeTokens.total)} token</span>
                  </div>
                  <span className="usage-source-tag">共 {steps.length} 次请求</span>
                </div>
                <div className="insights-donut-wrap">
                  <Donut
                    segments={cumulativeTokens.rows.map((item) => ({ key: item.key, label: item.label, value: item.tokens, color: item.color }))}
                    centerTop={formatCompactTokens(cumulativeTokens.total)}
                    centerBottom="Token 用量"
                  />
                  <div className="insights-donut-legend">
                    {cumulativeTokens.rows.map((item) => (
                      <div key={item.key} className="insights-donut-row" title={item.hint}>
                        <i style={{ background: item.color }} />
                        <span>{item.label}</span>
                        <strong>≈{formatCompactTokens(item.tokens)}</strong>
                        <small>{item.percent.toFixed(1)}%</small>
                      </div>
                    ))}
                  </div>
                </div>
              </section>
            )}

            {totals && activeMs > 0 && (
              <section className="insights-card">
                <div className="insights-card-head">
                  <div>
                    <strong>耗时统计</strong>
                    <span>活跃时长 {formatDuration(activeMs)}</span>
                  </div>
                  <span className="usage-source-tag">共 {formatNumber(totals.requests)} 次请求</span>
                </div>
                <div className="insights-donut-wrap">
                  <Donut
                    segments={timingSegments}
                    centerTop={formatDuration(activeMs)}
                    centerBottom="活跃时长"
                  />
                  <div className="insights-donut-legend single">
                    {timingSegments.map((item) => (
                      <div key={item.key} className="insights-donut-row phase">
                        <i style={{ background: item.color }} />
                        <span>{item.label}</span>
                        <strong>{formatDuration(item.ms)}</strong>
                        <small>{percentText(item.ms, activeMs)}</small>
                      </div>
                    ))}
                  </div>
                </div>
                <div className="insights-seg-bar" aria-label="耗时构成">
                  {timingSegments.map((item) => (
                    <span
                      key={item.key}
                      style={{ width: `${(item.ms / activeMs) * 100}%`, background: item.color }}
                      title={`${item.label} ${formatDuration(item.ms)}（${percentText(item.ms, activeMs)}）`}
                    />
                  ))}
                </div>
              </section>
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
                  <div className="insights-timeline-controls">
                    <button
                      type="button"
                      className={timelineMetric === 'tokens' ? 'active' : ''}
                      onClick={() => setTimelineMetric('tokens')}
                    >
                      Token
                    </button>
                    <button
                      type="button"
                      className={timelineMetric === 'time' ? 'active' : ''}
                      onClick={() => setTimelineMetric('time')}
                    >
                      耗时
                    </button>
                    <button
                      type="button"
                      className={timelineDelta ? 'active' : ''}
                      onClick={() => setTimelineDelta((v) => !v)}
                    >
                      {timelineDelta ? '增量' : '全量'}
                    </button>
                  </div>
                </div>
                <div className="insights-timeline" role="list" aria-label="每次模型请求的上下文组成">
                  {recentSteps.map((step, index) => {
                    const b = step.breakdown;
                    const sum = breakdownSum(b);
                    const value = timelineValues[index];
                    const height = Math.max(5, (value / maxTimelineValue) * 116);
                    const key = stepKey(step);
                    const active = selectedStep ? stepKey(selectedStep) === key : false;
                    const prevIndex = steps.findIndex((item) => stepKey(item) === key) - 1;
                    const prev = prevIndex >= 0 ? steps[prevIndex] : null;
                    const dropped = !timelineDelta && prev && prev.inputTokens > 0 && step.inputTokens < prev.inputTokens * 0.82;
                    const duration = stepDuration(step);
                    const other = stepPhase(step, 'otherMs');
                    const titleParts = [
                      `第 ${step.round} 次请求 · ${formatClock(step.at)}`,
                      `上下文 ${formatNumber(step.inputTokens)} token · 输出 ${formatNumber(step.outputTokens)} token`,
                    ];
                    if (duration > 0) {
                      titleParts.push(`耗时 ${formatDuration(duration)}（等待 ${formatDuration(step.waitMs)} · 思考 ${formatDuration(step.thinkMs)} · 回复 ${formatDuration(step.replyMs)}）`);
                    }
                    if (timelineDelta) titleParts.push('当前为增量视图（较上一次请求的增量）');
                    if (dropped) titleParts.push('上下文较上次明显下降（压缩/裁剪）');
                    return (
                      <button
                        key={key}
                        type="button"
                        role="listitem"
                        className={`insights-bar-col ${active ? 'active' : ''}`}
                        onClick={() => setSelectedKey(key)}
                        title={titleParts.join('\n')}
                      >
                        {dropped && <span className="insights-drop-mark">↓</span>}
                        <span className="insights-bar-stack" style={{ height: `${height}px` }}>
                          {timelineMetric === 'tokens' ? (
                            sum > 0 ? (
                              CATEGORIES.filter((c) => (Number(b[c.key]) || 0) > 0).map((c) => (
                                <i
                                  key={c.key}
                                  style={{ height: `${((Number(b[c.key]) || 0) / sum) * 100}%`, background: c.color }}
                                />
                              ))
                            ) : (
                              <i style={{ height: '100%', background: 'var(--line-strong)' }} />
                            )
                          ) : duration > 0 ? (
                            <>
                              {stepPhase(step, 'waitMs') > 0 && (
                                <i style={{ height: `${(stepPhase(step, 'waitMs') / duration) * 100}%`, background: 'var(--ci-phase-wait)' }} />
                              )}
                              {stepPhase(step, 'thinkMs') > 0 && (
                                <i style={{ height: `${(stepPhase(step, 'thinkMs') / duration) * 100}%`, background: 'var(--ci-phase-think)' }} />
                              )}
                              {stepPhase(step, 'replyMs') > 0 && (
                                <i style={{ height: `${(stepPhase(step, 'replyMs') / duration) * 100}%`, background: 'var(--ci-phase-reply)' }} />
                              )}
                              {other > 0 && (
                                <i style={{ height: `${(other / duration) * 100}%`, background: 'var(--ci-phase-other)' }} />
                              )}
                            </>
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
                  <span>
                    当前选中 {selectedStep ? `#${selectedStep.round} · ${formatNumber(selectedTokens)} token` : '—'}
                    {timelineMetric === 'time' && selectedStep ? ` · ${formatDuration(stepDuration(selectedStep))}` : ''}
                  </span>
                </div>
              </section>
            )}

            {selectedStep && (
              <section className="insights-card">
                <div className="insights-card-head">
                  <div>
                    <strong>上下文浏览器</strong>
                    <span>
                      第 {selectedStep.round} 次请求 · 估算合计 ≈{formatCompactTokens(scaledTokens)} · 实际 {formatCompactTokens(selectedStep.inputTokens)}
                    </span>
                  </div>
                </div>
                {browserGroups.length === 0 ? (
                  <div className="insights-empty">该次请求没有记录分组明细；新产生的请求会自动记录每类上下文的条目与预览。</div>
                ) : (
                  <div className="insights-browser">
                    {browserGroups.map((group) => {
                      const meta = CATEGORY_BY_KEY[group.category] || {
                        key: group.category,
                        label: group.category,
                        color: 'var(--line-strong)',
                        hint: '',
                      };
                      const tokens = group.tokens * browserScale;
                      const percent = selectedStep.inputTokens > 0 ? (tokens / selectedStep.inputTokens) * 100 : 0;
                      const expandKey = `${stepKey(selectedStep)}:${group.category}`;
                      const expanded = Boolean(expandedGroups[expandKey]);
                      const items = group.items || [];
                      return (
                        <div key={group.category} className={`insights-browser-group ${expanded ? 'expanded' : ''}`}>
                          <button
                            type="button"
                            className="insights-browser-head"
                            onClick={() => toggleGroup(expandKey)}
                            aria-expanded={expanded}
                          >
                            <span className="insights-browser-caret">{expanded ? '▾' : '▸'}</span>
                            <i style={{ background: meta.color }} />
                            <span className="insights-browser-label">{meta.label}</span>
                            <small>{group.count} 项</small>
                            <strong>≈{formatCompactTokens(tokens)}</strong>
                            <em>{percent.toFixed(0)}%</em>
                          </button>
                          {expanded && (
                            <div className="insights-browser-items">
                              {items.map((item, index) => (
                                <div key={`${item.label}-${index}`} className="insights-browser-item">
                                  <div className="insights-browser-item-main">
                                    <span className="insights-browser-item-label" title={item.label}>{item.label}</span>
                                    {item.preview && (
                                      <span className="insights-browser-item-preview" title={item.preview}>{item.preview}</span>
                                    )}
                                  </div>
                                  <small>≈{formatNumber(item.tokens * browserScale)}</small>
                                </div>
                              ))}
                              {items.length === 0 && <div className="insights-browser-empty">该分类没有条目明细。</div>}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            )}
          </>
        )}

        {chatId && data && hasAnyData && tab === 'usage' && (
          <>
            <section className="insights-card">
              <div className="insights-card-head">
                <div>
                  <strong>用量与费用估算</strong>
                  <span>共 {formatNumber(totals?.requests || steps.length)} 次请求 · 输入 {formatCompactTokens(totalInput)} · 输出 {formatCompactTokens(totalOutput)}</span>
                </div>
                <span className="usage-source-tag">{pricing.input > 0 || pricing.output > 0 ? `估算 ${formatCost(totalCost)}` : '未配置单价'}</span>
              </div>
              <div className="usage-cost-grid">
                <div className="insights-summary-item">
                  <span>输入 Token</span>
                  <strong>{formatNumber(totalInput)}</strong>
                </div>
                <div className="insights-summary-item">
                  <span>输出 Token</span>
                  <strong>{formatNumber(totalOutput)}</strong>
                </div>
                <div className="insights-summary-item">
                  <span>累计 Token</span>
                  <strong>{formatNumber(totals?.totalTokens || totalInput + totalOutput)}</strong>
                </div>
                <div className="insights-summary-item">
                  <span>估算费用</span>
                  <strong>{formatCost(totalCost)}</strong>
                </div>
              </div>
              <div className="usage-price-row">
                <label>
                  输入单价（元 / 百万 token）
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={pricing.input || ''}
                    placeholder="例如 2"
                    onChange={(e) => setPricing((prev) => ({ ...prev, input: Math.max(0, Number(e.target.value) || 0) }))}
                  />
                </label>
                <label>
                  输出单价（元 / 百万 token）
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={pricing.output || ''}
                    placeholder="例如 8"
                    onChange={(e) => setPricing((prev) => ({ ...prev, output: Math.max(0, Number(e.target.value) || 0) }))}
                  />
                </label>
              </div>
              <p className="insights-note">单价仅保存在本机，用于按当前模型价格粗略估算费用；实际账单以模型服务商为准。</p>
            </section>

            <section className="insights-card">
              <div className="insights-card-head">
                <div>
                  <strong>按任务与轮次</strong>
                  <span>逐任务汇总请求轮次、输入输出 Token 与耗时</span>
                </div>
              </div>
              {taskUsage.length === 0 ? (
                <div className="insights-empty">尚无逐轮请求记录；新产生的请求会自动按任务汇总。</div>
              ) : (
                <div className="usage-task-list">
                  {taskUsage.map((item) => (
                    <div key={item.taskId} className="usage-task-row">
                      <div className="usage-task-main">
                        <strong>{item.taskId === 'unknown' ? '历史请求' : item.taskId}</strong>
                        <small>
                          {item.rounds} 轮 · {formatCompactTokens(item.input)} 输入 · {formatCompactTokens(item.output)} 输出
                          {item.durationMs > 0 ? ` · ${formatDuration(item.durationMs)}` : ''}
                        </small>
                      </div>
                      <span className="usage-task-cost">{formatCost(estimateCost(item.input, item.output, pricing))}</span>
                    </div>
                  ))}
                </div>
              )}
              <p className="insights-note">每次模型请求算一轮；同一任务下的多轮工具调用会归到同一个 taskId。</p>
            </section>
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
                          {tool.count} 次{tool.durationMs ? ` · ${formatDuration(tool.durationMs)}` : ''}
                          {tool.failed > 0 ? ` · 失败 ${tool.failed}` : ''}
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
