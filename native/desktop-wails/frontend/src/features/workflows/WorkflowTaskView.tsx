/** 工作流任务详情页：进度总览、待处理横幅、流程图、轮次时间线、人工处理（input/review/collab）与自动刷新的 Markdown 步骤会话线程。 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MarkdownView } from '../../components/MarkdownView';
import type { SessionDetail, ThreadEntry } from '../bots/types';
import { cancelWorkflowTask, getSessionThread, getWorkflowTask, respondWorkflowTask, resumeWorkflowTask } from './api';
import { WorkflowDiagram } from './WorkflowDiagram';
import type { WorkflowRound, WorkflowTaskDetail, WorkflowTaskRecord } from './types';
import { ROUND_STATUS_LABEL, STEP_MODE_LABEL, TASK_STATUS_LABEL } from './types';

interface Props {
  taskId: string;
  onBack: () => void;
  onTaskUpdated?: (task: WorkflowTaskRecord) => void;
  onRerun?: (workflowId: string) => void;
}

function taskChipClass(status: string): string {
  switch (status) {
    case 'running':
      return 'wf-chip running';
    case 'needs_you':
      return 'wf-chip needs';
    case 'done':
      return 'wf-chip done';
    case 'failed':
    case 'cancelled':
      return 'wf-chip error';
    case 'paused':
      return 'wf-chip accent';
    default:
      return 'wf-chip';
  }
}

function roundChipClass(status: string): string {
  switch (status) {
    case 'running':
      return 'wf-chip running';
    case 'needs_you':
      return 'wf-chip needs';
    case 'done':
      return 'wf-chip done';
    case 'error':
    case 'cancelled':
      return 'wf-chip error';
    default:
      return 'wf-chip';
  }
}

function entryText(entry: ThreadEntry): string {
  const p = entry.payload || {};
  const pick = (key: string) => (typeof p[key] === 'string' ? (p[key] as string) : '');
  return pick('text') || pick('output') || pick('summary') || pick('error') || '';
}

function entryTitle(entry: ThreadEntry): string {
  switch (entry.kind) {
    case 'user':
      return '任务指令';
    case 'assistant':
      return '智能体输出';
    case 'tool':
      return `工具调用 · ${String((entry.payload?.name as string) || 'tool')}`;
    case 'system':
      return '系统消息';
    case 'work_result':
      return '步骤交付';
    default:
      return entry.kind;
  }
}

function formatDuration(startIso: string, endIso?: string): string {
  const start = Date.parse(startIso);
  if (Number.isNaN(start)) return '';
  const end = endIso ? Date.parse(endIso) : Date.now();
  const sec = Math.max(0, Math.floor((end - start) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec > 0 ? `${min} 分 ${remSec} 秒` : `${min} 分钟`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr} 小时 ${remMin} 分` : `${hr} 小时`;
}

function pickDefaultRound(detail: WorkflowTaskDetail): string | null {
  const rounds = detail.state?.rounds || [];
  if (rounds.length === 0) return null;
  for (let i = rounds.length - 1; i >= 0; i--) {
    if (rounds[i].status === 'needs_you') return rounds[i].id;
  }
  for (let i = rounds.length - 1; i >= 0; i--) {
    if (rounds[i].status === 'running') return rounds[i].id;
  }
  return rounds[rounds.length - 1].id;
}

export function WorkflowTaskView({ taskId, onBack, onTaskUpdated, onRerun }: Props) {
  const [detail, setDetail] = useState<WorkflowTaskDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedRoundId, setSelectedRoundId] = useState<string | null>(null);
  const [thread, setThread] = useState<SessionDetail | null>(null);
  const [threadError, setThreadError] = useState('');
  const [threadLoading, setThreadLoading] = useState(false);
  const [gateNote, setGateNote] = useState('');
  const [gateComment, setGateComment] = useState('');
  const [acting, setActing] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [actionError, setActionError] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);
  const firstLoadRef = useRef(true);
  const inspectorRef = useRef<HTMLElement | null>(null);
  // 父级传入的回调通常是内联箭头函数；用 ref 持有避免 refresh 身份变化触发重复重置。
  const onTaskUpdatedRef = useRef(onTaskUpdated);
  onTaskUpdatedRef.current = onTaskUpdated;

  const refresh = useCallback(async () => {
    try {
      const next = await getWorkflowTask(taskId);
      setDetail(next);
      setError('');
      onTaskUpdatedRef.current?.(next.task);
      setSelectedRoundId((prev) => {
        if (firstLoadRef.current || !prev || !next.state.rounds.some((r) => r.id === prev)) {
          firstLoadRef.current = false;
          return pickDefaultRound(next);
        }
        return prev;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载任务详情失败');
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    firstLoadRef.current = true;
    setDetail(null);
    setThread(null);
    setSelectedRoundId(null);
    setLoading(true);
    setError('');
    setActionError('');
    void refresh();
  }, [taskId, refresh]);

  // 运行中或等待人工处理时每 2 秒刷新一次状态与时间线。
  const taskStatus = detail?.state.status;
  useEffect(() => {
    if (taskStatus !== 'running' && taskStatus !== 'needs_you') return;
    const timer = window.setInterval(() => void refresh(), 2000);
    return () => window.clearInterval(timer);
  }, [taskStatus, refresh]);

  useEffect(() => {
    setGateNote('');
    setGateComment('');
    setActionError('');
  }, [selectedRoundId]);

  const selectedRound = useMemo<WorkflowRound | null>(() => {
    if (!detail || !selectedRoundId) return null;
    return detail.state.rounds.find((r) => r.id === selectedRoundId) || null;
  }, [detail, selectedRoundId]);

  const selectedStep = useMemo(() => {
    if (!detail || !selectedRound) return null;
    return detail.definition.steps.find((s) => s.id === selectedRound.stepId) || null;
  }, [detail, selectedRound]);

  const pendingGateRound = useMemo(() => {
    if (!detail) return null;
    for (let i = detail.state.rounds.length - 1; i >= 0; i--) {
      if (detail.state.rounds[i].status === 'needs_you') return detail.state.rounds[i];
    }
    return null;
  }, [detail]);

  const gateMode = useMemo(() => {
    if (!selectedRound || !selectedStep) return '';
    if (selectedRound.status === 'needs_you' && (selectedStep.mode === 'input' || selectedStep.mode === 'review')) {
      return selectedStep.mode;
    }
    if (selectedRound.status === 'running' && selectedStep.mode === 'collab') {
      return 'collab';
    }
    return '';
  }, [selectedRound, selectedStep]);

  const loadThread = useCallback(async (sessionId: string, silent = false) => {
    if (!silent) setThreadLoading(true);
    setThreadError('');
    try {
      setThread(await getSessionThread(sessionId));
    } catch (err) {
      if (!silent) {
        setThreadError(err instanceof Error ? err.message : '加载会话线程失败');
        setThread(null);
      }
    } finally {
      if (!silent) setThreadLoading(false);
    }
  }, []);

  // 选中轮次带有 sessionId 时自动加载步骤会话线程；若该轮次正在运行，每 2.5 秒自动刷新。
  const selectedSessionId = selectedRound?.sessionId || '';
  const selectedRoundRunning = selectedRound?.status === 'running';

  useEffect(() => {
    if (!selectedSessionId) {
      setThread(null);
      setThreadError('');
      return;
    }
    void loadThread(selectedSessionId, false);
  }, [selectedSessionId, loadThread]);

  useEffect(() => {
    if (!selectedSessionId || !selectedRoundRunning) return;
    const timer = window.setInterval(() => void loadThread(selectedSessionId, true), 2500);
    return () => window.clearInterval(timer);
  }, [selectedSessionId, selectedRoundRunning, loadThread]);

  const submitGate = async (outcome: string) => {
    if (!selectedRound) return;
    if (gateMode === 'input' && selectedStep?.input?.required && !gateNote.trim()) {
      setActionError('该步骤要求填写输入内容');
      return;
    }
    setActing(true);
    setActionError('');
    try {
      await respondWorkflowTask({
        taskId,
        roundId: selectedRound.id,
        outcome,
        note: gateNote.trim(),
        comment: gateComment.trim(),
      });
      setGateNote('');
      setGateComment('');
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '提交失败');
    } finally {
      setActing(false);
    }
  };

  const handleResume = async () => {
    setResuming(true);
    setActionError('');
    try {
      await resumeWorkflowTask(taskId, 20, 60);
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '恢复任务失败');
    } finally {
      setResuming(false);
    }
  };

  const handleCancel = async () => {
    if (!confirmCancel) {
      setConfirmCancel(true);
      return;
    }
    setActing(true);
    setActionError('');
    try {
      await cancelWorkflowTask(taskId);
      setConfirmCancel(false);
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '取消任务失败');
    } finally {
      setActing(false);
    }
  };

  const jumpToPendingGate = () => {
    if (!pendingGateRound) return;
    setSelectedRoundId(pendingGateRound.id);
    inspectorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  if (loading) {
    return (
      <div className="wb-page">
        <div className="wb-page-inner">
          <div className="wb-empty">正在加载任务详情…</div>
        </div>
      </div>
    );
  }
  if (error || !detail) {
    return (
      <div className="wb-page">
        <div className="wb-page-inner">
          <div className="wf-toolbar" style={{ marginBottom: 12 }}>
            <button type="button" className="wb-btn-ghost" onClick={onBack}>
              ← 返回
            </button>
          </div>
          <div className="wb-error">{error || '未找到任务详情'}</div>
        </div>
      </div>
    );
  }

  const { task, definition, state } = detail;
  const isClosed = ['done', 'failed', 'cancelled'].includes(state.status);
  const totalSteps = Math.max(1, definition.steps.length);
  const doneStepIds = new Set(state.rounds.filter((r) => r.status === 'done').map((r) => r.stepId));
  const progressPct = state.status === 'done' ? 100 : Math.min(100, Math.round((doneStepIds.size / totalSteps) * 100));
  const durationLabel = formatDuration(state.startedAt, state.endedAt);
  const pendingGateStep = pendingGateRound ? definition.steps.find((s) => s.id === pendingGateRound.stepId) : null;

  return (
    <div className="wb-page">
      <div className="wb-page-inner">
        <div className="wf-task-head" style={{ marginBottom: 12 }}>
          <button type="button" className="wb-btn-ghost" onClick={onBack}>
            ← 返回任务列表
          </button>
          <strong className="wf-task-title">{task.title || definition.name}</strong>
          <span className={taskChipClass(state.status)}>{TASK_STATUS_LABEL[state.status] || state.status}</span>
          <span className="wf-badge">工作流 · {definition.name}</span>
          {task.projectPath && <span className="wf-badge wf-mono">{task.projectPath}</span>}
          <button type="button" className="wb-btn-ghost" onClick={() => void refresh()}>
            刷新
          </button>
          {isClosed && onRerun && task.workflowId && (
            <button type="button" className="wb-btn-accent" onClick={() => onRerun(task.workflowId)}>
              再次运行
            </button>
          )}
          {!isClosed && (
            <button
              type="button"
              className={confirmCancel ? 'wb-btn-accent' : 'wb-btn-ghost'}
              disabled={acting}
              onClick={() => void handleCancel()}
              onBlur={() => setConfirmCancel(false)}
            >
              {confirmCancel ? '确认取消任务' : '取消任务'}
            </button>
          )}
        </div>

        {/* 顶部待我处理高亮横幅 */}
        {state.status === 'needs_you' && pendingGateRound && (
          <div className="wf-needs-banner" style={{ marginBottom: 12 }}>
            <div className="wf-needs-banner-body">
              <span className="wf-needs-dot" aria-hidden="true" />
              <div>
                <strong>
                  步骤「{pendingGateStep?.name || pendingGateRound.stepId}」正在等待你
                  {pendingGateStep?.mode === 'review' ? '审阅确认' : '提供输入'}
                </strong>
                <span className="wf-needs-banner-sub">
                  处理完成后工作流将自动继续推进下一步
                </span>
              </div>
            </div>
            {selectedRoundId !== pendingGateRound.id && (
              <button type="button" className="wb-btn-accent" onClick={jumpToPendingGate}>
                立即处理 →
              </button>
            )}
          </div>
        )}

        {state.pauseReason && (
          <div className="wf-warn" style={{ marginBottom: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span style={{ flex: 1, minWidth: 0 }}>
                任务已暂停（
                {state.pauseReason === 'max_rounds'
                  ? '达到最大轮次'
                  : state.pauseReason === 'max_duration'
                    ? '超过最长运行时长'
                    : state.pauseReason}
                ）。
                {state.notes.length > 0 && <span style={{ marginLeft: 4 }}>{state.notes[state.notes.length - 1].text}</span>}
              </span>
              <button type="button" className="wb-btn-accent" disabled={resuming} onClick={() => void handleResume()}>
                {resuming ? '正在恢复…' : '延长 20 轮 / 60 分钟并继续'}
              </button>
            </div>
          </div>
        )}
        {actionError && <div className="wb-error" style={{ marginBottom: 10 }}>{actionError}</div>}

        {/* 进度条与执行摘要 */}
        <div className="wf-progress-card" style={{ marginBottom: 12 }}>
          <div className="wf-progress-meta">
            <span>
              步骤进度 <strong>{doneStepIds.size} / {totalSteps}</strong> · 共 {state.totalRounds} 轮
            </span>
            <span>
              开始于 {state.startedAt.slice(0, 16).replace('T', ' ')}
              {durationLabel ? ` · 耗时 ${durationLabel}` : ''}
              {state.waiting.length > 0
                ? ` · 排队中：${state.waiting.map((w) => w.stepId).join('、')}`
                : ''}
            </span>
          </div>
          <div className="wf-progress-track" aria-hidden="true">
            <div
              className={`wf-progress-fill status-${state.status}`}
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>

        <div className="wf-layout">
          <div className="wf-stack">
            <section className="wb-section" style={{ margin: 0 }}>
              <div className="wb-section-head">
                <h2 className="wb-section-title">步骤流程</h2>
                <span className="wb-section-sub">点击节点切换对应轮次与对话</span>
              </div>
              <WorkflowDiagram
                definition={definition}
                state={state}
                selectedRoundId={selectedRoundId || undefined}
                onSelectRound={(r) => {
                  if (r) setSelectedRoundId(r.id);
                }}
              />
            </section>

            <section className="wb-section" style={{ margin: 0 }}>
              <div className="wb-section-head">
                <h2 className="wb-section-title">执行时间线</h2>
                <span className="wb-section-sub">{state.rounds.length} 条轮次</span>
              </div>
              {state.rounds.length === 0 ? (
                <div className="wb-empty">尚无轮次记录。</div>
              ) : (
                <div className="wf-timeline">
                  {state.rounds.map((r) => {
                    const step = definition.steps.find((s) => s.id === r.stepId);
                    return (
                      <button
                        key={r.id}
                        type="button"
                        className={`wf-round${selectedRoundId === r.id ? ' selected' : ''}`}
                        onClick={() => setSelectedRoundId(r.id)}
                      >
                        <span className="wf-round-head">
                          <strong>{step?.name || r.stepId}</strong>
                          <span className="wf-step-id">第 {r.attempt} 次</span>
                          <span className={roundChipClass(r.status)}>{ROUND_STATUS_LABEL[r.status] || r.status}</span>
                          {r.outcome && <span className="wf-badge">结果 · {r.outcome}</span>}
                        </span>
                        <span className="wf-round-meta">
                          {r.startedAt.slice(0, 16).replace('T', ' ')}
                          {r.endedAt ? ` → ${r.endedAt.slice(11, 16)}（${formatDuration(r.startedAt, r.endedAt)}）` : ''}
                        </span>
                        {r.note && <span className="wf-round-meta">{r.note.length > 100 ? `${r.note.slice(0, 100)}…` : r.note}</span>}
                        {r.comment && <span className="wf-round-meta">人工意见：{r.comment}</span>}
                        {r.error && <span className="wf-round-meta">错误：{r.error}</span>}
                      </button>
                    );
                  })}
                </div>
              )}
            </section>

            {state.notes.length > 0 && (
              <section className="wb-section" style={{ margin: 0 }}>
                <div className="wb-section-head">
                  <h2 className="wb-section-title">任务日志</h2>
                </div>
                <div className="wf-timeline">
                  {state.notes.map((n, idx) => (
                    <div key={`${n.at}-${idx}`} className="wf-note">
                      {n.at.slice(0, 16).replace('T', ' ')} · {n.text}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>

          <aside ref={inspectorRef} className="wf-inspector">
            <section className="wb-section" style={{ margin: 0 }}>
              <div className="wb-section-head">
                <h2 className="wb-section-title">
                  {selectedStep ? `${selectedStep.name || selectedStep.id} · 详情` : '步骤检查器'}
                </h2>
                {selectedRound && (
                  <span className={roundChipClass(selectedRound.status)}>
                    {ROUND_STATUS_LABEL[selectedRound.status] || selectedRound.status}
                  </span>
                )}
              </div>
              {!selectedRound ? (
                <div className="wb-empty">选择左侧步骤或时间线中的轮次查看详情与执行输出。</div>
              ) : (
                <div className="wf-stack">
                  {/* 人工处理卡片置顶，确保待处理时第一时间可操作 */}
                  {gateMode && !isClosed && selectedStep && (
                    <div className="wf-gate">
                      <strong style={{ fontSize: 13 }}>
                        {gateMode === 'review' ? '等待你审查' : gateMode === 'input' ? '等待你提供输入' : '人机协作中'}
                      </strong>
                      <p className="wb-footnote" style={{ margin: 0 }}>
                        {gateMode === 'review'
                          ? '确认结果是否满意；选择打回会退回上一步并带上你的修改意见。'
                          : gateMode === 'input'
                            ? '填写输入内容后点击按钮，工作流会立即推进下一步。'
                            : '确认本步骤完成后选择对应结果继续流程。'}
                      </p>
                      <div className="wb-field">
                        <label htmlFor="wf-gate-note">
                          说明 / 输入{gateMode === 'input' && selectedStep.input?.required ? '（必填）' : ''}
                        </label>
                        {gateMode === 'input' && (selectedStep.input?.choices?.length || 0) > 0 && (
                          <div className="wf-gate-choices">
                            {(selectedStep.input?.choices || []).map((choice) => (
                              <button
                                key={choice}
                                type="button"
                                className={`wf-opt-chip ${gateNote === choice ? 'active' : ''}`}
                                onClick={() => setGateNote(choice)}
                              >
                                {choice}
                              </button>
                            ))}
                          </div>
                        )}
                        <textarea
                          id="wf-gate-note"
                          className="wb-textarea"
                          style={{ minHeight: 72 }}
                          value={gateNote}
                          onChange={(e) => setGateNote(e.target.value)}
                          placeholder={
                            gateMode === 'input'
                              ? selectedStep.input?.placeholder || '提供给步骤的输入内容'
                              : '完成说明（可选）'
                          }
                        />
                      </div>
                      {gateMode === 'review' && (
                        <div className="wb-field">
                          <label htmlFor="wf-gate-comment">打回意见 / 审查备注</label>
                          <textarea
                            id="wf-gate-comment"
                            className="wb-textarea"
                            style={{ minHeight: 58 }}
                            value={gateComment}
                            onChange={(e) => setGateComment(e.target.value)}
                            placeholder="通过时可留备注；打回时写明需要修改什么"
                          />
                        </div>
                      )}
                      {actionError && <div className="wb-error">{actionError}</div>}
                      <div className="wf-gate-options">
                        {(selectedStep.outcomes || []).map((oc) => {
                          const isBack = oc.name.includes('打回') || oc.name.includes('修改') || oc.name.includes('失败');
                          return (
                            <button
                              key={oc.name}
                              type="button"
                              className={isBack ? 'wb-btn-ghost' : 'wb-btn-accent'}
                              disabled={acting}
                              onClick={() => void submitGate(oc.name)}
                            >
                              {acting ? '提交中…' : oc.name}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <dl className="wf-kv">
                    <dt>步骤</dt>
                    <dd>
                      {selectedStep?.name || selectedRound.stepId}（{selectedRound.stepId}）
                    </dd>
                    <dt>轮次</dt>
                    <dd>第 {selectedRound.attempt} 次执行</dd>
                    <dt>模式</dt>
                    <dd>{STEP_MODE_LABEL[selectedStep?.mode || 'auto'] || selectedStep?.mode}</dd>
                    <dt>时间</dt>
                    <dd>
                      {selectedRound.startedAt.slice(0, 19).replace('T', ' ')}
                      {selectedRound.endedAt ? ` · ${formatDuration(selectedRound.startedAt, selectedRound.endedAt)}` : ''}
                    </dd>
                    {selectedRound.outcome && (
                      <>
                        <dt>流转结果</dt>
                        <dd>{selectedRound.outcome}</dd>
                      </>
                    )}
                    {selectedRound.documentRef && (
                      <>
                        <dt>关联文档</dt>
                        <dd className="wf-mono">{selectedRound.documentRef}</dd>
                      </>
                    )}
                  </dl>

                  {selectedRound.note && (
                    <div className="wf-deliverable-box">
                      <div className="wf-step-id" style={{ marginBottom: 4 }}>交付说明</div>
                      <MarkdownView text={selectedRound.note} />
                    </div>
                  )}
                  {selectedRound.comment && (
                    <div>
                      <div className="wf-step-id" style={{ marginBottom: 4 }}>人工意见</div>
                      <p className="wf-pre">{selectedRound.comment}</p>
                    </div>
                  )}
                  {(selectedRound.deliverables || []).length > 0 && (
                    <div>
                      <div className="wf-step-id" style={{ marginBottom: 4 }}>交付物</div>
                      {(selectedRound.deliverables || []).map((d) => (
                        <div key={d} className="wf-mono">{d}</div>
                      ))}
                    </div>
                  )}
                  {selectedRound.error && <div className="wb-error">{selectedRound.error}</div>}

                  {/* 自动加载并实时刷新的步骤会话线程 */}
                  {selectedRound.sessionId && (
                    <div className="wf-thread-section">
                      <div className="wf-thread-head">
                        <strong>步骤执行记录</strong>
                        <button
                          type="button"
                          className="wf-link-btn"
                          disabled={threadLoading}
                          onClick={() => void loadThread(selectedRound.sessionId || '', false)}
                        >
                          {threadLoading ? '加载中…' : '刷新'}
                        </button>
                      </div>
                      {threadError && <div className="wb-error" style={{ marginTop: 6 }}>{threadError}</div>}
                      {thread && (
                        <div className="wf-thread">
                          {thread.entries.length === 0 ? (
                            <div className="wf-thread-entry">
                              {selectedRoundRunning ? '智能体正在思考与执行中…' : '暂无会话记录。'}
                            </div>
                          ) : (
                            thread.entries.map((entry) => {
                              const text = entryText(entry);
                              if (!text && entry.kind !== 'tool') return null;
                              if (entry.kind === 'tool') {
                                return (
                                  <details key={entry.seq} className="wf-thread-tool">
                                    <summary>{entryTitle(entry)}</summary>
                                    {text && (
                                      <pre className="wf-pre" style={{ marginTop: 6 }}>
                                        {text.length > 2000 ? `${text.slice(0, 2000)}…` : text}
                                      </pre>
                                    )}
                                  </details>
                                );
                              }
                              return (
                                <div key={entry.seq} className={`wf-thread-entry kind-${entry.kind}`}>
                                  <div className="wf-thread-entry-label">{entryTitle(entry)}</div>
                                  {entry.kind === 'assistant' || entry.kind === 'work_result' ? (
                                    <MarkdownView text={text} />
                                  ) : (
                                    <div className="wf-pre">{text.length > 1500 ? `${text.slice(0, 1500)}…` : text}</div>
                                  )}
                                </div>
                              );
                            })
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </section>
          </aside>
        </div>
      </div>
    </div>
  );
}
