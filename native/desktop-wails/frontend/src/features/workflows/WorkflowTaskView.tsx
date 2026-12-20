/** 工作流任务详情页：流程图、轮次时间线、检查器、人工处理（input/review/collab）与取消任务。 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionDetail, ThreadEntry } from '../bots/types';
import { cancelWorkflowTask, getSessionThread, getWorkflowTask, respondWorkflowTask, resumeWorkflowTask } from './api';
import { WorkflowDiagram } from './WorkflowDiagram';
import type { WorkflowRound, WorkflowTaskDetail, WorkflowTaskRecord } from './types';
import { ROUND_STATUS_LABEL, STEP_MODE_LABEL, TASK_STATUS_LABEL } from './types';

interface Props {
  taskId: string;
  onBack: () => void;
  onTaskUpdated?: (task: WorkflowTaskRecord) => void;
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
      return '助手';
    case 'tool':
      return `工具 · ${String((entry.payload?.name as string) || '')}`;
    case 'system':
      return '系统';
    case 'work_result':
      return '工作结果';
    default:
      return entry.kind;
  }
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

export function WorkflowTaskView({ taskId, onBack, onTaskUpdated }: Props) {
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

  const refresh = useCallback(async () => {
    try {
      const next = await getWorkflowTask(taskId);
      setDetail(next);
      setError('');
      onTaskUpdated?.(next.task);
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
  }, [taskId, onTaskUpdated]);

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
  useEffect(() => {
    if (!detail) return;
    const active = detail.state.status === 'running' || detail.state.status === 'needs_you';
    if (!active) return;
    const timer = window.setInterval(() => void refresh(), 2000);
    return () => window.clearInterval(timer);
  }, [detail, refresh]);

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

  const openThread = async (sessionId: string) => {
    setThreadLoading(true);
    setThreadError('');
    try {
      setThread(await getSessionThread(sessionId));
    } catch (err) {
      setThreadError(err instanceof Error ? err.message : '加载会话线程失败');
      setThread(null);
    } finally {
      setThreadLoading(false);
    }
  };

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

  return (
    <div className="wb-page">
      <div className="wb-page-inner">
        <div className="wf-task-head" style={{ marginBottom: 12 }}>
          <button type="button" className="wb-btn-ghost" onClick={onBack}>
            ← 返回任务列表
          </button>
          <strong style={{ fontSize: 15, flex: 1, minWidth: 0 }}>{task.title || definition.name}</strong>
          <span className={taskChipClass(state.status)}>{TASK_STATUS_LABEL[state.status] || state.status}</span>
          <span className="wf-badge">工作流 · {definition.name}</span>
          {task.projectPath && <span className="wf-badge wf-mono">{task.projectPath}</span>}
          <button type="button" className="wb-btn-ghost" onClick={() => void refresh()}>
            刷新
          </button>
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

        {state.pauseReason && (
          <div className="wf-warn" style={{ marginBottom: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span style={{ flex: 1, minWidth: 0 }}>
                任务已暂停（{state.pauseReason === 'max_rounds' ? '达到最大轮次' : state.pauseReason === 'max_duration' ? '超过最长运行时长' : state.pauseReason}）。
                {state.notes.length > 0 && <span style={{ marginLeft: 4 }}>{state.notes[state.notes.length - 1].text}</span>}
              </span>
              <button type="button" className="wb-btn-accent" disabled={resuming} onClick={() => void handleResume()}>
                {resuming ? '正在恢复…' : '延长 20 轮 / 60 分钟并继续'}
              </button>
            </div>
          </div>
        )}
        {actionError && <div className="wb-error" style={{ marginBottom: 10 }}>{actionError}</div>}

        <div className="wf-note" style={{ marginBottom: 12 }}>
          轮次 {state.totalRounds} · 开始于 {state.startedAt.slice(0, 16).replace('T', ' ')}
          {state.endedAt ? ` · 结束于 ${state.endedAt.slice(0, 16).replace('T', ' ')}` : ''}
          {state.waiting.length > 0
            ? ` · 等待启动：${state.waiting.map((w) => `${w.stepId}（${w.reason || '排队'}）`).join('、')}`
            : ''}
        </div>

        <div className="wf-layout">
          <div className="wf-stack">
            <section className="wb-section" style={{ margin: 0 }}>
              <div className="wb-section-head">
                <h2 className="wb-section-title">步骤流程</h2>
                <span className="wb-section-sub">点击步骤查看轮次</span>
              </div>
              <WorkflowDiagram
                definition={definition}
                state={state}
                selectedRoundId={selectedRoundId || undefined}
                onSelectRound={(r) => {
                  if (r) {
                    setSelectedRoundId(r.id);
                    setThread(null);
                  }
                }}
              />
            </section>

            <section className="wb-section" style={{ margin: 0 }}>
              <div className="wb-section-head">
                <h2 className="wb-section-title">时间线</h2>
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
                        onClick={() => {
                          setSelectedRoundId(r.id);
                          setThread(null);
                        }}
                      >
                        <span className="wf-round-head">
                          <strong>{step?.name || r.stepId}</strong>
                          <span className="wf-step-id">第 {r.attempt} 次</span>
                          <span className={roundChipClass(r.status)}>{ROUND_STATUS_LABEL[r.status] || r.status}</span>
                          {r.outcome && <span className="wf-badge">结果 · {r.outcome}</span>}
                        </span>
                        <span className="wf-round-meta">
                          {r.startedAt.slice(0, 16).replace('T', ' ')}
                          {r.endedAt ? ` → ${r.endedAt.slice(11, 16)}` : ''}
                          {r.sessionId ? ` · 会话 ${r.sessionId}` : ''}
                        </span>
                        {r.note && <span className="wf-round-meta">{r.note.length > 90 ? `${r.note.slice(0, 90)}…` : r.note}</span>}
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
                  <h2 className="wb-section-title">任务备注</h2>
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

          <aside className="wf-inspector">
            <section className="wb-section" style={{ margin: 0 }}>
              <div className="wb-section-head">
                <h2 className="wb-section-title">检查器</h2>
              </div>
              {!selectedRound ? (
                <div className="wb-empty">选择左侧步骤或时间线中的轮次查看详情。</div>
              ) : (
                <div className="wf-stack">
                  <dl className="wf-kv">
                    <dt>步骤</dt>
                    <dd>
                      {selectedStep?.name || selectedRound.stepId}（{selectedRound.stepId}）
                    </dd>
                    <dt>轮次</dt>
                    <dd>
                      {selectedRound.id} · 第 {selectedRound.attempt} 次
                    </dd>
                    <dt>模式</dt>
                    <dd>{STEP_MODE_LABEL[selectedStep?.mode || 'auto'] || selectedStep?.mode}</dd>
                    <dt>状态</dt>
                    <dd>
                      <span className={roundChipClass(selectedRound.status)}>
                        {ROUND_STATUS_LABEL[selectedRound.status] || selectedRound.status}
                      </span>
                    </dd>
                    <dt>开始</dt>
                    <dd>{selectedRound.startedAt.slice(0, 19).replace('T', ' ')}</dd>
                    {selectedRound.endedAt && (
                      <>
                        <dt>结束</dt>
                        <dd>{selectedRound.endedAt.slice(0, 19).replace('T', ' ')}</dd>
                      </>
                    )}
                    {selectedRound.outcome && (
                      <>
                        <dt>Outcome</dt>
                        <dd>{selectedRound.outcome}</dd>
                      </>
                    )}
                    {selectedRound.documentRef && (
                      <>
                        <dt>文档</dt>
                        <dd className="wf-mono">{selectedRound.documentRef}</dd>
                      </>
                    )}
                    {selectedRound.sessionId && (
                      <>
                        <dt>会话</dt>
                        <dd className="wf-mono">{selectedRound.sessionId}</dd>
                      </>
                    )}
                  </dl>

                  {selectedRound.note && (
                    <div>
                      <div className="wf-step-id" style={{ marginBottom: 4 }}>交付说明</div>
                      <p className="wf-pre">{selectedRound.note}</p>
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

                  {gateMode && !isClosed && selectedStep && (
                    <div className="wf-gate">
                      <strong style={{ fontSize: 12.5 }}>
                        {gateMode === 'review' ? '等待你审查' : gateMode === 'input' ? '等待你提供输入' : '人机协作中'}
                      </strong>
                      <p className="wb-footnote" style={{ margin: 0 }}>
                        {gateMode === 'review'
                          ? '选择通过或打回（打回会回到对应步骤重新执行）。'
                          : gateMode === 'input'
                            ? '填写输入内容并选择继续或结束。'
                            : '可与步骤会话多轮沟通，确认完成后选择结果结束本步骤。'}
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
                          style={{ minHeight: 64 }}
                          value={gateNote}
                          onChange={(e) => setGateNote(e.target.value)}
                          placeholder={gateMode === 'input' ? selectedStep.input?.placeholder || '提供给步骤的输入内容' : '完成说明（可选）'}
                        />
                      </div>
                      {gateMode === 'review' && (
                        <div className="wb-field">
                          <label htmlFor="wf-gate-comment">打回意见 / 审查备注</label>
                          <textarea
                            id="wf-gate-comment"
                            className="wb-textarea"
                            style={{ minHeight: 56 }}
                            value={gateComment}
                            onChange={(e) => setGateComment(e.target.value)}
                            placeholder="通过时可留备注；打回时写明需要修改什么"
                          />
                        </div>
                      )}
                      {actionError && <div className="wb-error">{actionError}</div>}
                      <div className="wf-gate-options">
                        {(selectedStep.outcomes || []).map((oc) => (
                          <button
                            key={oc.name}
                            type="button"
                            className={oc.name === '打回' ? 'wb-btn-ghost' : 'wb-btn-accent'}
                            disabled={acting}
                            onClick={() => void submitGate(oc.name)}
                          >
                            {oc.name}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {selectedRound.sessionId && (
                    <div>
                      <button
                        type="button"
                        className="wb-btn-ghost"
                        disabled={threadLoading}
                        onClick={() => void openThread(selectedRound.sessionId || '')}
                      >
                        {threadLoading ? '加载中…' : thread ? '刷新步骤线程' : '查看步骤线程'}
                      </button>
                      {threadError && <div className="wb-error" style={{ marginTop: 6 }}>{threadError}</div>}
                      {thread && (
                        <div className="wf-thread" style={{ marginTop: 8 }}>
                          {thread.entries.length === 0 ? (
                            <div className="wf-thread-entry">暂无线程记录。</div>
                          ) : (
                            thread.entries.map((entry) => {
                              const text = entryText(entry);
                              return (
                                <div key={entry.seq} className="wf-thread-entry">
                                  <strong>{entryTitle(entry)}</strong>
                                  <span className="wf-pre">{text.length > 1500 ? `${text.slice(0, 1500)}…` : text}</span>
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
