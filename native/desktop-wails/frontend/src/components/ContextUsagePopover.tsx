/** 顶栏上下文用量环形按钮与明细浮层。 */

import { useEffect, useRef, useState } from 'react';
import { formatCompactTokens } from '../format';
import type { ContextUsage } from '../types';

const SOURCE_LABELS: Record<string, string> = {
  reported: '服务商实报',
  estimated: '本地估算',
  mixed: '实报与估算混合',
};

interface ContextUsagePopoverProps {
  usage?: ContextUsage;
}

export function ContextUsagePopover({ usage }: ContextUsagePopoverProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onOutside);
    return () => window.removeEventListener('mousedown', onOutside);
  }, [open]);

  if (!usage) return null;

  const win = usage.contextWindow || 0;
  const ratio = win > 0 ? Math.min(1, usage.contextTokens / win) : null;
  const pct = ratio !== null ? Math.min(100, Math.round(ratio * 100)) : null;

  const radius = 7;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = ratio !== null ? circumference * (1 - Math.max(0.04, ratio)) : circumference * 0.72;
  const ringColor =
    ratio !== null && ratio >= 0.85 ? 'var(--red)' : ratio !== null && ratio >= 0.65 ? 'var(--amber)' : 'var(--accent)';

  return (
    <div className="usage-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`usage-trigger ${open ? 'active' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title="查看上下文与任务 token 用量"
      >
        <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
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
        <span>{pct !== null ? `${pct}%` : formatCompactTokens(usage.contextTokens)}</span>
      </button>

      {open && (
        <div className="popover-card usage-popover">
          <div className="usage-pop-head">
            <strong>本轮上下文</strong>
            <span className="usage-source-tag">{SOURCE_LABELS[usage.contextSource] || '未知'}</span>
          </div>
          <div className="usage-pop-num">
            {usage.contextTokens.toLocaleString()}
            {win > 0 ? <small> / {win.toLocaleString()} ({pct}%)</small> : <small>（窗口未知）</small>}
          </div>
          {win > 0 && (
            <div className="usage-bar-track">
              <div className="usage-bar-fill" style={{ width: `${pct}%`, background: ringColor }} />
            </div>
          )}
          <div className="usage-divider" />
          <div className="usage-meta-grid">
            <span>任务累计</span>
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
        </div>
      )}
    </div>
  );
}
