/** 定时任务页面：可视化调度频率、下次触发预览、立即运行、启停、编辑与运行记录。 */

import { useEffect, useMemo, useState } from 'react';
import { engineCall } from '../../bridge';
import { BotAvatarBadge } from './BotAvatarBadge';
import type { BotRecord, RoutineRecord, RoutineRunRecord } from './types';
import {
  buildSchedule,
  defaultScheduleDraft,
  describeSchedule,
  parseSchedule,
  WEEKDAY_OPTIONS,
  type RoutinePreset,
  type ScheduleDraft,
} from './routineSchedule';
import './routines.css';

interface Props {
  routines: RoutineRecord[];
  bots?: BotRecord[];
  onUpsert: (r: Partial<RoutineRecord> & { name: string }) => Promise<RoutineRecord>;
  onDelete: (id: string) => Promise<void>;
  onRun?: (id: string) => Promise<RoutineRecord>;
}

interface NextPreview {
  valid: boolean;
  nextRuns: string[];
  error?: string;
}

const PRESET_OPTIONS: { value: RoutinePreset; label: string }[] = [
  { value: 'daily', label: '每天' },
  { value: 'weekdays', label: '工作日' },
  { value: 'weekly', label: '每周' },
  { value: 'interval', label: '间隔' },
  { value: 'custom', label: '自定义' },
];

function formatDateTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatFullTime(iso?: string): string {
  if (!iso) return '尚未触发';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function runStatusLabel(status?: string): string {
  switch (status) {
    case 'triggered':
    case 'running':
      return '已派发';
    case 'failed':
      return '失败';
    case 'done':
      return '已完成';
    case 'queued':
      return '排队中';
    default:
      return status || '未运行';
  }
}

function runsOf(rt: RoutineRecord): RoutineRunRecord[] {
  const raw = rt.target?.runs;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is RoutineRunRecord => Boolean(item && typeof item === 'object'));
}

export function RoutinesPage({ routines, bots = [], onUpsert, onDelete, onRun }: Props) {
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [botId, setBotId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [keepRuns, setKeepRuns] = useState('10');
  const [draft, setDraft] = useState<ScheduleDraft>(defaultScheduleDraft());
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [pageError, setPageError] = useState('');
  const [search, setSearch] = useState('');
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [previews, setPreviews] = useState<Record<string, NextPreview>>({});
  const [editorPreview, setEditorPreview] = useState<NextPreview | null>(null);

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const schedule = useMemo(() => buildSchedule(draft), [draft]);

  // 为卡片批量读取下次触发时间。
  useEffect(() => {
    let alive = true;
    if (routines.length === 0) {
      setPreviews({});
      return;
    }
    void Promise.all(
      routines.map(async (rt) => {
        try {
          const res = await engineCall<NextPreview>('routines.next', { schedule: rt.schedule });
          return [rt.id, res || { valid: false, nextRuns: [], error: '无法解析调度' }] as const;
        } catch (err) {
          return [rt.id, { valid: false, nextRuns: [], error: err instanceof Error ? err.message : '无法解析调度' }] as const;
        }
      }),
    ).then((entries) => {
      if (alive) setPreviews(Object.fromEntries(entries));
    });
    return () => {
      alive = false;
    };
  }, [routines]);

  // 编辑器里的调度表达式实时校验并预览接下来三次触发时间。
  useEffect(() => {
    if (!editorOpen) return;
    let alive = true;
    const timer = window.setTimeout(() => {
      void engineCall<NextPreview>('routines.next', { schedule })
        .then((res) => {
          if (alive) setEditorPreview(res || { valid: false, nextRuns: [], error: '无法解析调度' });
        })
        .catch((err) => {
          if (alive) setEditorPreview({ valid: false, nextRuns: [], error: err instanceof Error ? err.message : '无法解析调度' });
        });
    }, 150);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [editorOpen, schedule]);

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setBotId('');
    setPrompt('');
    setEnabled(true);
    setKeepRuns('10');
    setDraft(defaultScheduleDraft());
    setFormError('');
    setEditorPreview(null);
  };

  const openCreate = () => {
    resetForm();
    setEditorOpen(true);
  };

  const openEdit = (rt: RoutineRecord) => {
    setEditingId(rt.id);
    setName(rt.name);
    setBotId(rt.target?.kind === 'bot' ? rt.target.botId || rt.target.id || '' : '');
    setPrompt(rt.prompt);
    setEnabled(rt.enabled);
    setKeepRuns(String(rt.target?.keepRuns || 10));
    setDraft(parseSchedule(rt.schedule));
    setFormError('');
    setEditorOpen(true);
  };

  const closeEditor = () => {
    setEditorOpen(false);
    resetForm();
  };

  const handleSave = async () => {
    const text = prompt.trim();
    if (!text) {
      setFormError('请填写触发指令');
      return;
    }
    if (editorPreview && !editorPreview.valid) {
      setFormError(editorPreview.error || '调度表达式不合法');
      return;
    }
    const derivedName = text.split('\n')[0].trim().slice(0, 30) || '定时任务';
    const finalName = name.trim() || derivedName;
    const existing = editingId ? routines.find((r) => r.id === editingId) : undefined;
    const target: RoutineRecord['target'] = {
      ...(existing?.target || {}),
      kind: botId ? 'bot' : '',
      keepRuns: Math.min(50, Math.max(1, Number(keepRuns) || 10)),
    };
    if (botId) target.botId = botId;
    else delete target.botId;
    setSaving(true);
    setFormError('');
    try {
      await onUpsert({
        ...(existing || {}),
        ...(editingId ? { id: editingId } : {}),
        name: finalName,
        schedule,
        target,
        prompt: text,
        enabled,
      });
      closeEditor();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (rt: RoutineRecord) => {
    setPageError('');
    try {
      await onUpsert({ ...rt, enabled: !rt.enabled });
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '切换失败');
    }
  };

  const handleDelete = async (rt: RoutineRecord) => {
    if (deleteConfirmId !== rt.id) {
      setDeleteConfirmId(rt.id);
      return;
    }
    setPageError('');
    try {
      await onDelete(rt.id);
      setDeleteConfirmId(null);
      if (expandedId === rt.id) setExpandedId(null);
      if (editingId === rt.id) closeEditor();
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleRun = async (rt: RoutineRecord) => {
    if (!onRun || runningId) return;
    setRunningId(rt.id);
    setPageError('');
    try {
      await onRun(rt.id);
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '运行失败');
    } finally {
      setRunningId(null);
    }
  };

  const selectedBot = botId ? botById.get(botId) : undefined;
  const filtered = useMemo(() => {
    const kw = search.trim().toLowerCase();
    if (!kw) return routines;
    return routines.filter((rt) => {
      const b = rt.target?.kind === 'bot' ? botById.get(rt.target.botId || rt.target.id || '') : undefined;
      return [rt.name, rt.prompt, rt.schedule, b?.name || ''].some((s) => s.toLowerCase().includes(kw));
    });
  }, [routines, search, botById]);

  const toggleWeekday = (day: number) => {
    setDraft((prev) => {
      const has = prev.weekdays.includes(day);
      const next = has ? prev.weekdays.filter((d) => d !== day) : [...prev.weekdays, day];
      return { ...prev, weekdays: next.length > 0 ? next : [day] };
    });
  };

  return (
    <div className="wb-page">
      <div className="wb-page-inner">
        <header className="wb-page-head">
          <div>
            <h1>定时任务</h1>
            <p>管理定时运行的巡检、日报与自动化提醒任务，可指定由某个 Bot 自动执行；支持立即运行并保留触发记录。</p>
          </div>
          <button
            type="button"
            className="wb-btn-ink"
            onClick={() => (editorOpen ? closeEditor() : openCreate())}
          >
            {editorOpen ? '收起' : '＋ 新建定时任务'}
          </button>
        </header>

        {pageError && (
          <div className="wb-error" role="alert">
            {pageError}
          </div>
        )}

        {editorOpen && (
          <section className="wb-section rt-editor">
            <div className="rt-editor-head">
              <h2 className="wb-section-title">{editingId ? '编辑定时任务' : '新建定时任务'}</h2>
              {selectedBot && (
                <span className="rt-inherit-note">
                  默认继承「{selectedBot.name}」的智能体、模型、授权与护栏；每次触发原样发送指令，并自动附带 ROLE.md 与记忆。
                </span>
              )}
            </div>

            <div className="wb-row-2">
              <div className="wb-field">
                <label htmlFor="rt-name">任务名称</label>
                <input
                  id="rt-name"
                  type="text"
                  className="wb-input"
                  placeholder="每日 Issue 巡检（可选，留空自动取首行）"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="wb-field">
                <label htmlFor="rt-bot">执行 Bot</label>
                <select
                  id="rt-bot"
                  className="wb-select"
                  value={botId}
                  onChange={(e) => setBotId(e.target.value)}
                >
                  <option value="">不指定 Bot（仅记录，不派发）</option>
                  {bots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}（@{b.handle}）
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="wb-field">
              <label htmlFor="rt-prompt">触发指令</label>
              <textarea
                id="rt-prompt"
                className="wb-textarea"
                style={{ minHeight: 96 }}
                placeholder={
                  selectedBot
                    ? `每次定时触发时，让 ${selectedBot.name} 执行什么指令？`
                    : '检查昨日变更并给出简短摘要…'
                }
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
              />
              <small className="wb-footnote">每次触发原样发送；指定 Bot 时会自动附带其 ROLE.md 与长期记忆。</small>
            </div>

            <div className="rt-schedule-builder">
              <div className="rt-schedule-head">
                <label>调度频率</label>
                <span className={`rt-schedule-preview ${editorPreview && !editorPreview.valid ? 'err' : ''}`}>
                  {editorPreview && !editorPreview.valid
                    ? editorPreview.error || '调度表达式不合法'
                    : `表达式 ${schedule || '—'}${editorPreview?.nextRuns?.length ? ` · 接下来：${editorPreview.nextRuns.map(formatDateTime).join('、')}` : ''}`}
                </span>
              </div>
              <div className="rt-preset-tabs" role="tablist" aria-label="调度频率">
                {PRESET_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`rt-preset-btn ${draft.preset === opt.value ? 'active' : ''}`}
                    onClick={() => setDraft((prev) => ({ ...prev, preset: opt.value }))}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <div className="rt-schedule-controls">
                {draft.preset === 'daily' && (
                  <label className="rt-inline-field">
                    <span>每天</span>
                    <input
                      type="time"
                      className="wb-input rt-time-input"
                      aria-label="每天触发时间"
                      value={draft.time}
                      onChange={(e) => setDraft({ ...draft, time: e.target.value })}
                    />
                  </label>
                )}
                {draft.preset === 'weekdays' && (
                  <label className="rt-inline-field">
                    <span>周一至周五</span>
                    <input
                      type="time"
                      className="wb-input rt-time-input"
                      aria-label="工作日触发时间"
                      value={draft.time}
                      onChange={(e) => setDraft({ ...draft, time: e.target.value })}
                    />
                  </label>
                )}
                {draft.preset === 'weekly' && (
                  <>
                    <div className="rt-weekday-picker" role="group" aria-label="选择星期">
                      {WEEKDAY_OPTIONS.map((day) => (
                        <button
                          key={day.value}
                          type="button"
                          className={`rt-weekday-btn ${draft.weekdays.includes(day.value) ? 'active' : ''}`}
                          aria-pressed={draft.weekdays.includes(day.value)}
                          onClick={() => toggleWeekday(day.value)}
                        >
                          {day.label}
                        </button>
                      ))}
                    </div>
                    <label className="rt-inline-field">
                      <span>时间</span>
                      <input
                        type="time"
                        className="wb-input rt-time-input"
                        aria-label="每周触发时间"
                        value={draft.time}
                        onChange={(e) => setDraft({ ...draft, time: e.target.value })}
                      />
                    </label>
                  </>
                )}
                {draft.preset === 'interval' && (
                  <div className="rt-inline-field">
                    <span>每</span>
                    <input
                      type="number"
                      min={1}
                      className="wb-input rt-interval-input"
                      aria-label="间隔数值"
                      value={draft.intervalValue}
                      onChange={(e) => setDraft({ ...draft, intervalValue: e.target.value })}
                    />
                    <select
                      className="wb-select rt-unit-select"
                      aria-label="间隔单位"
                      value={draft.intervalUnit}
                      onChange={(e) => setDraft({ ...draft, intervalUnit: e.target.value as ScheduleDraft['intervalUnit'] })}
                    >
                      <option value="minutes">分钟</option>
                      <option value="hours">小时</option>
                    </select>
                  </div>
                )}
                {draft.preset === 'custom' && (
                  <input
                    type="text"
                    className="wb-input"
                    aria-label="自定义调度表达式"
                    placeholder="0 9 * * 1-5 或 @hourly / daily 09:00 / @every 30m"
                    value={draft.custom}
                    onChange={(e) => setDraft({ ...draft, custom: e.target.value })}
                  />
                )}
              </div>
            </div>

            <div className="rt-editor-foot">
              <div className="rt-editor-options">
                <label className="rt-check">
                  <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
                  <span>保存后启用</span>
                </label>
                <label className="rt-inline-field">
                  <span>保留运行记录</span>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    className="wb-input rt-interval-input"
                    value={keepRuns}
                    onChange={(e) => setKeepRuns(e.target.value)}
                  />
                  <span>条</span>
                </label>
              </div>
              {formError && (
                <div className="wb-error" role="alert">
                  {formError}
                </div>
              )}
              <div className="rt-editor-actions">
                <button type="button" className="wb-btn-ghost" onClick={closeEditor}>
                  取消
                </button>
                <button
                  type="button"
                  className="wb-btn-ink"
                  disabled={saving}
                  onClick={() => void handleSave()}
                >
                  {saving ? '保存中…' : editingId ? '保存修改' : '创建定时任务'}
                </button>
              </div>
            </div>
          </section>
        )}

        <section className="wb-section">
          <div className="wb-section-head">
            <h2 className="wb-section-title">已配置定时任务（{routines.length}）</h2>
            {routines.length > 2 && (
              <label className="rt-search">
                <input
                  type="text"
                  className="wb-input"
                  placeholder="搜索任务、指令或 Bot…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </label>
            )}
          </div>

          {routines.length === 0 ? (
            <div className="wb-empty rt-empty">
              <strong>暂无定时任务</strong>
              点击右上角「新建定时任务」添加一个定时巡检、日报或提醒任务。
            </div>
          ) : filtered.length === 0 ? (
            <div className="wb-empty">没有匹配的定时任务。</div>
          ) : (
            <div className="rt-list">
              {filtered.map((rt) => {
                const targetBot = rt.target?.kind === 'bot'
                  ? botById.get(rt.target.botId || rt.target.id || '')
                  : undefined;
                const runs = runsOf(rt);
                const preview = previews[rt.id];
                const lastStatus = rt.target?.lastStatus;
                const expanded = expandedId === rt.id;
                return (
                  <article key={rt.id} className={`rt-card ${rt.enabled ? '' : 'paused'}`}>
                    <div className="rt-card-head">
                      <div className="rt-card-identity">
                        {targetBot ? (
                          <BotAvatarBadge avatar={targetBot.avatar} name={targetBot.name} size={30} />
                        ) : (
                          <span className="rt-card-avatar-fallback">⏰</span>
                        )}
                        <div className="rt-card-title-wrap">
                          <strong>{rt.name}</strong>
                          <div className="rt-card-sub">
                            {targetBot ? (
                              <span>@{targetBot.handle} · {targetBot.name}</span>
                            ) : (
                              <span>未指定 Bot（仅记录）</span>
                            )}
                            <span className={`rt-status-badge ${lastStatus === 'failed' ? 'failed' : lastStatus === 'triggered' ? 'ok' : ''}`}>
                              {runStatusLabel(lastStatus)}
                            </span>
                          </div>
                        </div>
                      </div>
                      <div className="rt-card-head-actions">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={rt.enabled}
                          aria-label={rt.enabled ? `暂停 ${rt.name}` : `启用 ${rt.name}`}
                          className={`mac-switch rt-switch ${rt.enabled ? 'on' : ''}`}
                          onClick={() => void handleToggle(rt)}
                        >
                          <span />
                        </button>
                      </div>
                    </div>

                    <p className="rt-card-prompt">{rt.prompt}</p>

                    <div className="rt-card-meta">
                      <span className="rt-meta-pill">🗓 {describeSchedule(rt.schedule)}</span>
                      <span className="rt-meta-pill">
                        {rt.enabled ? `下次运行 ${preview?.valid && preview.nextRuns[0] ? formatDateTime(preview.nextRuns[0]) : preview?.error ? '无法解析' : '计算中…'}` : '已暂停'}
                      </span>
                      <span className="rt-meta-pill">最近触发 {formatFullTime(rt.target?.lastTriggeredAt)}</span>
                      {rt.target?.lastError && <span className="rt-meta-pill err">最近失败：{rt.target.lastError}</span>}
                    </div>

                    <div className="rt-card-actions">
                      <button
                        type="button"
                        className="wb-btn-accent"
                        disabled={!onRun || runningId === rt.id}
                        onClick={() => void handleRun(rt)}
                      >
                        {runningId === rt.id ? '运行中…' : '立即运行'}
                      </button>
                      <button type="button" className="wb-btn-ghost" onClick={() => openEdit(rt)}>
                        编辑
                      </button>
                      <button
                        type="button"
                        className="wb-btn-ghost"
                        onClick={() => setExpandedId(expanded ? null : rt.id)}
                      >
                        {expanded ? '收起记录' : `运行记录（${runs.length}）`}
                      </button>
                      <button
                        type="button"
                        className={deleteConfirmId === rt.id ? 'wb-btn-accent' : 'wb-btn-ghost'}
                        onClick={() => void handleDelete(rt)}
                        onBlur={() => setDeleteConfirmId((cur) => (cur === rt.id ? null : cur))}
                      >
                        {deleteConfirmId === rt.id ? '确认删除' : '删除'}
                      </button>
                    </div>

                    {expanded && (
                      <div className="rt-history">
                        {runs.length === 0 ? (
                          <div className="rt-history-empty">还没有运行记录。</div>
                        ) : (
                          runs.map((run) => (
                            <div key={run.id} className={`rt-history-row ${run.status === 'failed' ? 'failed' : ''}`}>
                              <span className={`rt-run-dot ${run.status === 'failed' ? 'failed' : 'ok'}`} />
                              <span className="rt-run-trigger">{run.trigger === 'manual' ? '手动' : '定时'}</span>
                              <span className="rt-run-status">{runStatusLabel(run.status)}</span>
                              <span className="rt-run-time">{formatFullTime(run.startedAt)}</span>
                              <span className="rt-run-summary">{run.error || run.summary || '—'}</span>
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
