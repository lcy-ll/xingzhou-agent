import { useEffect, useMemo, useRef, useState } from 'react';
import type { TaskEvent, TaskRecord, TranscriptEvent } from '@xingzhou/protocol';
import { contextBudgetPresets, type ContextBaseline, type ContextBudgetPreset } from '../shared/desktop';

const encoder = new TextEncoder();
const maxToolResultChars = 12_000;
const lowWaterRatio = 0.6;

export const fallbackChatBaseline: ContextBaseline = {
  mode: 'chat',
  systemPromptBytes: 490,
  projectRulesBytes: 0,
  projectRulesFile: null,
  toolSchemasBytes: 450,
  toolCount: 1,
  planOnly: false,
};

export const fallbackProjectBaseline: ContextBaseline = {
  mode: 'project',
  systemPromptBytes: 1_650,
  projectRulesBytes: 0,
  projectRulesFile: null,
  toolSchemasBytes: 3_200,
  toolCount: 8,
  planOnly: false,
};

function utf8Bytes(value: unknown): number {
  try {
    return encoder.encode(JSON.stringify(value)).length;
  } catch {
    return encoder.encode(String(value)).length;
  }
}

function formatKB(bytes: number): string {
  const kb = bytes / 1024;
  return kb >= 100 ? `${kb.toFixed(0)} KB` : `${kb.toFixed(1)} KB`;
}

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(count);
}

export interface ContextSegment {
  id: string;
  label: string;
  bytes: number;
  pct: number;
  color: string;
  detail?: string;
}

export interface ContextUsageSummary {
  usedBytes: number;
  budgetBytes: number;
  percent: number;
  compacted: boolean;
  segments: ContextSegment[];
  lastInputTokens?: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  modelSteps: number;
  toolCallCount: number;
}

export function computeContextUsage({
  baseline,
  budgetBytes,
  task,
  events,
  transcript,
  legacySummary,
  draftPrompt,
}: {
  baseline: ContextBaseline;
  budgetBytes: number;
  task?: TaskRecord;
  events: TaskEvent[];
  transcript: TranscriptEvent[];
  legacySummary?: { role: 'user' | 'assistant'; content: string }[];
  draftPrompt: string;
}): ContextUsageSummary {
  const turns: { role: 'user' | 'assistant'; content: string }[] = [];
  if (task) {
    if (legacySummary?.length) {
      for (const item of legacySummary) turns.push(item);
    } else if (task.prompt.trim()) {
      turns.push({ role: 'user', content: task.prompt });
    }
    const source: (TaskEvent | TranscriptEvent)[] = transcript.length ? transcript : events;
    let assistantText = '';
    const flushAssistant = () => {
      if (assistantText.trim()) {
        turns.push({ role: 'assistant', content: assistantText });
      }
      assistantText = '';
    };
    for (const event of source) {
      if (event.type === 'user_message') {
        flushAssistant();
        turns.push({ role: 'user', content: event.data.text });
      } else if (event.type === 'text_delta') {
        assistantText += event.data.text;
      }
    }
    flushAssistant();
  }
  const trimmedDraft = draftPrompt.trim();
  if (trimmedDraft) {
    turns.push({ role: 'user', content: trimmedDraft });
  }

  let conversationBytes = turns.length ? utf8Bytes(turns) : 0;
  // 项目模式下 priorMessages 上限为 maxContextBytes 的 45%（当前正在输入/执行的这一轮不裁剪）。
  if (baseline.mode === 'project' && turns.length > 1) {
    const prior = turns.slice(0, -1);
    const latest = turns[turns.length - 1];
    const priorCap = Math.floor(budgetBytes * 0.45);
    const priorBytes = Math.min(utf8Bytes(prior), priorCap);
    conversationBytes = priorBytes + utf8Bytes([latest]);
  }

  // 只统计最近一轮用户消息之后的模型工具调用与输出（与引擎 ContextHistory 一致）。
  let lastUserIndex = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'user_message') {
      lastUserIndex = i;
      break;
    }
  }
  const activeEvents = lastUserIndex >= 0 ? events.slice(lastUserIndex + 1) : events;
  let rawToolBytes = 0;
  let toolCallCount = 0;
  if (baseline.mode === 'project') {
    for (const event of activeEvents) {
      if (event.type === 'tool_started') {
        toolCallCount += 1;
        rawToolBytes += utf8Bytes({ name: event.data.tool, arguments: event.data.input ?? {} }) + 32;
      } else if (event.type === 'tool_result') {
        const payload = event.data.error
          ? { ok: false, error: event.data.error }
          : { ok: true, result: event.data.output };
        const serialized = (() => {
          try {
            return JSON.stringify(payload);
          } catch {
            return String(payload);
          }
        })();
        const clipped = serialized.length > maxToolResultChars
          ? serialized.slice(0, maxToolResultChars)
          : serialized;
        rawToolBytes += encoder.encode(clipped).length + 48;
      }
    }
  }

  let lastInputTokens: number | undefined;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let modelSteps = 0;
  for (const event of events) {
    if (event.type !== 'usage') continue;
    modelSteps += 1;
    const input = event.data.inputTokens;
    const output = event.data.outputTokens;
    if (typeof input === 'number' && Number.isFinite(input) && input >= 0) {
      lastInputTokens = input;
      totalInputTokens += input;
    }
    if (typeof output === 'number' && Number.isFinite(output) && output >= 0) {
      totalOutputTokens += output;
    }
  }

  const fixedBytes = baseline.systemPromptBytes + baseline.projectRulesBytes + baseline.toolSchemasBytes + conversationBytes;
  let activeToolBytes = rawToolBytes;
  let compacted = false;
  if (baseline.mode === 'project' && fixedBytes + rawToolBytes > budgetBytes && rawToolBytes > 0) {
    compacted = true;
    const lowWaterTarget = Math.floor(budgetBytes * lowWaterRatio);
    activeToolBytes = Math.min(rawToolBytes, Math.max(1024, lowWaterTarget - fixedBytes));
  }

  const usedBytes = Math.min(budgetBytes, fixedBytes + activeToolBytes);
  const pctOf = (bytes: number) => budgetBytes > 0 ? Math.min(100, (bytes / budgetBytes) * 100) : 0;

  const segments: ContextSegment[] = [
    {
      id: 'system',
      label: '系统提示词',
      bytes: baseline.systemPromptBytes,
      pct: pctOf(baseline.systemPromptBytes),
      color: '#6366f1',
    },
  ];
  if (baseline.mode === 'project') {
    segments.push({
      id: 'tools',
      label: `内置工具定义（${baseline.toolCount} 个${baseline.planOnly ? '只读' : ''}）`,
      bytes: baseline.toolSchemasBytes,
      pct: pctOf(baseline.toolSchemasBytes),
      color: '#10b981',
    });
  }
  segments.push({
    id: 'conversation',
    label: '对话消息',
    bytes: conversationBytes,
    pct: pctOf(conversationBytes),
    color: '#f59e0b',
  });
  if (baseline.mode === 'project') {
    segments.push({
      id: 'rules',
      label: baseline.projectRulesFile ? `项目约定（${baseline.projectRulesFile}）` : '项目约定',
      bytes: baseline.projectRulesBytes,
      pct: pctOf(baseline.projectRulesBytes),
      color: '#a855f7',
      detail: baseline.projectRulesFile ? undefined : '未检测到',
    });
    segments.push({
      id: 'tool-io',
      label: compacted ? '工具输出（已压缩）' : '工具调用与输出',
      bytes: activeToolBytes,
      pct: pctOf(activeToolBytes),
      color: '#ec4899',
    });
  }

  return {
    usedBytes,
    budgetBytes,
    percent: pctOf(usedBytes),
    compacted,
    segments,
    lastInputTokens,
    totalInputTokens,
    totalOutputTokens,
    modelSteps,
    toolCallCount,
  };
}

export function ContextUsagePopover({
  baseline,
  preset,
  onPresetChange,
  task,
  events,
  transcript,
  legacySummary,
  draftPrompt,
  modelContextWindow,
  disabled,
}: {
  baseline: ContextBaseline;
  preset: ContextBudgetPreset;
  onPresetChange: (preset: ContextBudgetPreset) => void;
  task?: TaskRecord;
  events: TaskEvent[];
  transcript: TranscriptEvent[];
  legacySummary?: { role: 'user' | 'assistant'; content: string }[];
  draftPrompt: string;
  modelContextWindow?: number | null;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const activePreset = contextBudgetPresets.find(item => item.id === preset) ?? contextBudgetPresets[1];
  const activeIndex = Math.max(0, contextBudgetPresets.findIndex(item => item.id === activePreset.id));

  const summary = useMemo(() => computeContextUsage({
    baseline,
    budgetBytes: activePreset.bytes,
    task,
    events,
    transcript,
    legacySummary,
    draftPrompt,
  }), [baseline, activePreset.bytes, task, events, transcript, legacySummary, draftPrompt]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const radius = 8.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - Math.min(1, Math.max(0.02, summary.percent / 100)));
  const toneClass = summary.percent >= 90 ? 'high' : summary.percent >= 70 ? 'warn' : 'normal';

  return <div className="context-usage" ref={rootRef}>
    <button
      type="button"
      className={`context-usage-trigger ${toneClass}`}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={`上下文用量 ${summary.percent.toFixed(1)}%`}
      title={`上下文用量 ${summary.percent.toFixed(1)}%（${formatKB(summary.usedBytes)} / ${formatKB(summary.budgetBytes)}）`}
      disabled={disabled}
      onClick={() => setOpen(value => !value)}
    >
      <svg viewBox="0 0 22 22" width="18" height="18" aria-hidden="true">
        <circle className="context-ring-track" cx="11" cy="11" r={radius} />
        <circle
          className="context-ring-fill"
          cx="11"
          cy="11"
          r={radius}
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
        />
      </svg>
    </button>

    {open && <div className="context-usage-popover" role="dialog" aria-label="上下文用量">
      <div className="context-usage-head">
        <span>上下文用量</span>
        <button type="button" className="context-usage-close" aria-label="关闭上下文用量" onClick={() => setOpen(false)}>×</button>
      </div>

      <div className="context-usage-metric">
        <strong>{summary.percent.toFixed(1)}%</strong>
        <span>已使用 {formatKB(summary.usedBytes)} / {formatKB(summary.budgetBytes)}</span>
      </div>

      <div className="context-usage-bar" aria-hidden="true">
        {summary.segments.map(segment => segment.pct > 0 && (
          <i key={segment.id} style={{ width: `${Math.max(segment.pct, 0.8)}%`, background: segment.color }} />
        ))}
      </div>

      <ul className="context-usage-list">
        {summary.segments.map(segment => (
          <li key={segment.id} title={`${segment.label}：${formatKB(segment.bytes)}`}>
            <span className="context-usage-name">
              <i style={{ background: segment.color }} aria-hidden="true" />
              {segment.label}
            </span>
            <span className="context-usage-value">
              {segment.detail ?? `${segment.pct.toFixed(1)}%`}
            </span>
          </li>
        ))}
      </ul>

      {(summary.modelSteps > 0 || summary.compacted || (typeof modelContextWindow === 'number' && modelContextWindow > 0)) && (
        <div className="context-usage-stats">
          {typeof modelContextWindow === 'number' && modelContextWindow > 0 && (
            <div>
              <span>模型上下文窗口</span>
              <strong>
                {summary.lastInputTokens !== undefined
                  ? `${formatTokens(summary.lastInputTokens)} / ${formatTokens(modelContextWindow)} (${((summary.lastInputTokens / modelContextWindow) * 100).toFixed(1)}%)`
                  : `${formatTokens(modelContextWindow)} tokens`}
              </strong>
            </div>
          )}
          {summary.lastInputTokens !== undefined && !(typeof modelContextWindow === 'number' && modelContextWindow > 0) && (
            <div>
              <span>最近单轮输入</span>
              <strong>{formatTokens(summary.lastInputTokens)} tokens</strong>
            </div>
          )}
          {summary.modelSteps > 0 && (
            <div>
              <span>本会话累计（{summary.modelSteps} 步）</span>
              <strong>输入 {formatTokens(summary.totalInputTokens)} · 输出 {formatTokens(summary.totalOutputTokens)}</strong>
            </div>
          )}
          {summary.compacted && (
            <p className="context-usage-note">旧工具轮次已按高低水位自动归档压缩至 60%。</p>
          )}
        </div>
      )}

      <div className="context-usage-preset">
        <div className="context-usage-preset-title">{activePreset.label}</div>
        <div className="context-preset-track" data-step={activeIndex} role="radiogroup" aria-label="上下文上限档位">
          <span className="context-preset-thumb" aria-hidden="true" />
          {contextBudgetPresets.map(option => (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={option.id === activePreset.id}
              aria-label={option.label}
              title={option.label}
              className={option.id === activePreset.id ? 'chosen' : ''}
              onClick={() => onPresetChange(option.id)}
            >
              <i aria-hidden="true" />
            </button>
          ))}
        </div>
        <p className="context-usage-preset-note">{activePreset.note}（下一轮生效）</p>
      </div>
    </div>}
  </div>;
}
