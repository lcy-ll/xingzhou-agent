/** 上下文用量环形按钮与明细浮层（置于输入区右下角，支持真实用量与实时估算双源回退）。 */

import { createContext, useContext } from "react";
import { useEffect, useMemo, useRef, useState } from 'react';
import { OpenInsightsLink } from '../features/context-insights/OpenInsightsLink';
import { formatCompactTokens } from '../format';
import type { ContextUsage, DraftImage, MessageRecord } from '../types';

/** 供上下文估算组件读取当前会话消息列表的 Context。 */
export const MessageContext = createContext<MessageRecord[]>([]);
const SOURCE_LABELS: Record<string, string> = {
  reported: '服务商实报',
  estimated: '本地估算',
  mixed: '实报与估算混合',
  live: '实时估算',
};

// 按字符类别粗略估算文本对应的 token 数
function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 1.1 + other / 3.8);
}

/** 上下文用量环形按钮与浮层属性。 */
interface ContextUsagePopoverProps {
  usage?: ContextUsage;
  contextWindow?: number;
  draftText: string;
  draftImages: DraftImage[];
  placement?: 'up-right' | 'down-right';
  onOpenInsights?: () => void;
}

// 历史消息按对象复用估算，流式增量只重算变化的那一条。
const messageCost = new WeakMap<MessageRecord, number>();

/** 上下文用量环形指示按钮及点击展开的明细浮层。 */
export function ContextUsagePopover({
  usage,
  contextWindow,
  draftText,
  draftImages,
  placement = 'up-right',
  onOpenInsights,
}: ContextUsagePopoverProps) {
  const messages = useContext(MessageContext);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onEsc);
    };
  }, [open]);

  const liveBreakdown = useMemo(() => {
    const systemTokens = 850;
    let historyTokens = 0;
    let imageCount = draftImages.length;
    for (const msg of messages) {
      let cost = messageCost.get(msg);
      if (cost === undefined) {
        cost = estimateTextTokens(msg.text) + 12;
        messageCost.set(msg, cost);
      }
      historyTokens += cost;
      imageCount += msg.images.length;
    }
    const draftTokens = estimateTextTokens(draftText);
    const imageTokens = imageCount * 765;
    return {
      systemTokens,
      historyTokens,
      draftTokens,
      imageTokens,
      total: systemTokens + historyTokens + draftTokens + imageTokens,
    };
  }, [draftImages.length, draftText, messages]);

  const effectiveContextTokens = usage ? usage.contextTokens : liveBreakdown.total;
  const effectiveWindow = usage?.contextWindow || contextWindow || 0;
  const effectiveSource = usage ? usage.contextSource : 'live';
  const ratio = effectiveWindow > 0 ? Math.min(1, effectiveContextTokens / effectiveWindow) : null;
  const pct = ratio !== null ? Math.min(100, Math.round(ratio * 100)) : null;

  const radius = 7.2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = ratio !== null ? circumference * (1 - Math.max(0.05, ratio)) : circumference * 0.85;
  const ringColor =
    ratio !== null && ratio >= 0.85 ? 'var(--red)' : ratio !== null && ratio >= 0.65 ? 'var(--amber)' : 'var(--accent)';

  return (
    <div className="usage-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`usage-ring-btn ${open ? 'active' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title={
          effectiveWindow > 0
            ? `上下文窗口：${effectiveContextTokens.toLocaleString()} / ${effectiveWindow.toLocaleString()} (${pct}%)`
            : `估算上下文：${formatCompactTokens(effectiveContextTokens)} token`
        }
        aria-label="查看上下文用量"
      >
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="10" r={radius} fill="none" stroke="var(--line-strong)" strokeWidth="2.2" />
          <circle
            cx="10"
            cy="10"
            r={radius}
            fill="none"
            stroke={ringColor}
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 10 10)"
          />
        </svg>
      </button>

      {open && (
        <div className={`popover-card usage-popover ${placement}`}>
          <div className="usage-pop-head">
            <strong>上下文使用情况</strong>
            <span className="usage-source-tag">{SOURCE_LABELS[effectiveSource] || '估算'}</span>
          </div>

          <div className="usage-pop-num">
            {effectiveContextTokens.toLocaleString()}
            {effectiveWindow > 0 ? (
              <small>
                {' '}
                / {formatCompactTokens(effectiveWindow)} ({pct}%)
              </small>
            ) : (
              <small> token（未配置窗口上限）</small>
            )}
          </div>

          {effectiveWindow > 0 && (
            <div className="usage-bar-track">
              <div className="usage-bar-fill" style={{ width: `${Math.max(2, pct || 0)}%`, background: ringColor }} />
            </div>
          )}

          <div className="usage-divider" />
          <div className="usage-meta-grid">
            <span>系统与工具</span>
            <span>约 {liveBreakdown.systemTokens.toLocaleString()}</span>
            <span>对话历史</span>
            <span>约 {liveBreakdown.historyTokens.toLocaleString()}</span>
            {liveBreakdown.imageTokens > 0 && (
              <>
                <span>图片附件</span>
                <span>约 {liveBreakdown.imageTokens.toLocaleString()}</span>
              </>
            )}
            {liveBreakdown.draftTokens > 0 && (
              <>
                <span>当前草稿</span>
                <span>约 {liveBreakdown.draftTokens.toLocaleString()}</span>
              </>
            )}
          </div>

          {usage && (
            <>
              <div className="usage-divider" />
              <div className="usage-meta-grid">
                <span>本轮任务累计</span>
                <strong>{usage.totalTokens.toLocaleString()} token</strong>
                <span>输入 / 输出</span>
                <span>
                  {usage.inputTokens.toLocaleString()} / {usage.outputTokens.toLocaleString()}
                </span>
                <span>模型请求</span>
                <span>
                  {usage.rounds} 次 · {SOURCE_LABELS[usage.source] || '未知'}
                </span>
              </div>
            </>
          )}

          {onOpenInsights && (
            <>
              <div className="usage-divider" />
              <OpenInsightsLink
                onOpen={() => {
                  setOpen(false);
                  onOpenInsights();
                }}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
}
