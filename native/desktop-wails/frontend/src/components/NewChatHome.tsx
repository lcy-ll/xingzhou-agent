/** 新对话居中首页：问候语、居中输入框（含 对话/工作流 切换）、「接着上次继续」卡片与内联「执行蓝图」画布。 */

import { useEffect, useMemo, useState } from 'react';
import { formatRelativeTime } from '../format';
import type { ChatRecord, ModelInfo, PermissionMode, ProjectRecord } from '../types';
import type { WorkflowRecord } from '../features/bots/types';
import { approveWorkflow, validateWorkflow } from '../features/workflows/api';
import { WorkflowCanvas } from '../features/workflows/WorkflowCanvas';
import {
  PERMISSION_HINT,
  PERMISSION_LABEL,
  type WorkflowDefinition,
  type WorkflowStepPin,
} from '../features/workflows/types';
import { Composer, type ComposerProps } from './Composer';
import { IconChat, IconExternal, IconSliders } from './Icons';
import '../features/workflows/workflows.css';
import '../styles/new-chat-home.css';

function getTimeGreeting(): string {
  const h = new Date().getHours();
  if (h >= 23 || h < 5) return '夜深了';
  if (h < 9) return '早上好';
  if (h < 12) return '上午好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  if (h < 20) return '傍晚好';
  return '晚上好';
}

function modelLabel(models: ModelInfo[], id?: string): string {
  if (!id) return '';
  const found = models.find((m) => m.id === id);
  return found?.name || id;
}

export interface NewChatHomeProps {
  composerProps: ComposerProps;
  chats: ChatRecord[];
  activeChatId: string | null;
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  workflows: WorkflowRecord[];
  models: ModelInfo[];
  onSelectChat: (chatId: string) => void;
  onSelectProject: (projectId: string | null) => void;
  onPickProject: () => void;
  onEditWorkflow: (workflowId: string) => void;
  onOpenWorkflowBlueprint: (workflowId: string) => void;
  onOpenWorkflowsPage: () => void;
  onWorkflowApproved: () => void;
  onStartWorkflowWithConfig: (
    workflowId: string,
    description: string,
    opts: {
      modelId?: string;
      permission: PermissionMode;
      pinsJson?: string;
      autoModel?: boolean;
      maxRounds?: number;
      maxDurationMinutes?: number;
    },
  ) => Promise<unknown>;
}

export function NewChatHome({
  composerProps,
  chats,
  activeChatId,
  projects,
  activeProject,
  workflows,
  models,
  onSelectChat,
  onSelectProject,
  onPickProject,
  onEditWorkflow,
  onOpenWorkflowBlueprint,
  onOpenWorkflowsPage,
  onWorkflowApproved,
  onStartWorkflowWithConfig,
}: NewChatHomeProps) {
  const [homeMode, setHomeMode] = useState<'chat' | 'workflow'>('chat');
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string>('');
  const [definition, setDefinition] = useState<WorkflowDefinition | null>(null);
  const [defError, setDefError] = useState('');
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [pins, setPins] = useState<Record<string, WorkflowStepPin>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [autoModel, setAutoModel] = useState(false);
  const [maxRounds, setMaxRounds] = useState('');
  const [maxDuration, setMaxDuration] = useState('');
  const [approving, setApproving] = useState(false);
  const [approveError, setApproveError] = useState('');

  const greeting = useMemo(() => getTimeGreeting(), []);
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  // 切换到工作流模式时，若尚未选择工作流则自动选中首个已启用且已批准的工作流（或首个工作流）。
  useEffect(() => {
    if (homeMode !== 'workflow') return;
    if (selectedWorkflowId && workflows.some((w) => w.id === selectedWorkflowId)) return;
    const preferred =
      workflows.find((w) => w.enabled && w.approvedHash && w.approvedHash === w.hash) || workflows[0];
    if (preferred) setSelectedWorkflowId(preferred.id);
  }, [homeMode, selectedWorkflowId, workflows]);

  const selectedWorkflow = useMemo(
    () => (selectedWorkflowId ? workflows.find((w) => w.id === selectedWorkflowId) || null : null),
    [selectedWorkflowId, workflows],
  );

  // 解析当前选中工作流的 YAML 定义以渲染内联执行蓝图。
  useEffect(() => {
    if (homeMode !== 'workflow' || !selectedWorkflow) {
      setDefinition(null);
      setDefError('');
      setSelectedStepId(null);
      return;
    }
    let alive = true;
    setDefError('');
    void validateWorkflow(selectedWorkflow.yaml)
      .then((res) => {
        if (!alive) return;
        setDefinition(res.definition);
        setSelectedStepId(null);
      })
      .catch((err) => {
        if (alive) {
          setDefinition(null);
          setDefError(err instanceof Error ? err.message : '工作流定义解析失败');
        }
      });
    return () => {
      alive = false;
    };
  }, [homeMode, selectedWorkflow?.id, selectedWorkflow?.yaml]);

  // 切换工作流时重置节点级 pin 配置。
  useEffect(() => {
    setPins({});
    setSelectedStepId(null);
    setApproveError('');
  }, [selectedWorkflowId]);

  // 「接着上次继续」：优先展示当前项目下最近的非空会话，否则展示全局最近会话，最多 4 条。
  const recentChats = useMemo(() => {
    const candidates = chats.filter((c) => !c.archived && c.id !== activeChatId && !c.botModelId);
    const inProj = activeProject ? candidates.filter((c) => c.projectId === activeProject.id) : [];
    const list = inProj.length > 0 ? inProj : candidates;
    return [...list]
      .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || '') - Date.parse(a.updatedAt || a.createdAt || ''))
      .slice(0, 4);
  }, [chats, activeChatId, activeProject]);

  const steps = definition?.steps || [];
  const agentCount = useMemo(
    () => steps.filter((st) => st.mode !== 'input' && st.mode !== 'review').length,
    [steps],
  );
  const gateCount = useMemo(
    () => steps.filter((st) => st.mode === 'input' || st.mode === 'review').length,
    [steps],
  );
  const needsApproval = Boolean(
    selectedWorkflow && (!selectedWorkflow.approvedHash || selectedWorkflow.approvedHash !== selectedWorkflow.hash),
  );
  const activeStep = selectedStepId ? steps.find((s) => s.id === selectedStepId) || null : null;

  const updatePin = (stepId: string, patch: Partial<WorkflowStepPin>) => {
    setPins((prev) => {
      const merged = { ...(prev[stepId] || {}), ...patch };
      const clean: WorkflowStepPin = {};
      if (merged.modelId) clean.modelId = merged.modelId;
      if (merged.agentId) clean.agentId = merged.agentId;
      if (merged.effort) clean.effort = merged.effort;
      if (merged.permission) clean.permission = merged.permission;
      const next = { ...prev };
      if (Object.keys(clean).length === 0) delete next[stepId];
      else next[stepId] = clean;
      return next;
    });
  };

  const handleApproveInline = async () => {
    if (!selectedWorkflow) return;
    setApproving(true);
    setApproveError('');
    try {
      await approveWorkflow(selectedWorkflow.id);
      onWorkflowApproved();
    } catch (err) {
      setApproveError(err instanceof Error ? err.message : '批准失败');
    } finally {
      setApproving(false);
    }
  };

  const handleStartFromComposer = async (
    workflowId: string,
    description: string,
    opts: { modelId?: string; permission: PermissionMode },
  ) => {
    const pinsJson = Object.keys(pins).length > 0 ? JSON.stringify(pins) : '[]';
    return onStartWorkflowWithConfig(workflowId, description, {
      ...opts,
      pinsJson,
      autoModel,
      maxRounds: Number(maxRounds) > 0 ? Number(maxRounds) : undefined,
      maxDurationMinutes: Number(maxDuration) > 0 ? Number(maxDuration) : undefined,
    });
  };

  const permissionMode: PermissionMode =
    composerProps.composerContext.permission ||
    (composerProps.composerContext.planOnly ? 'read' : composerProps.uiPrefs.fullAccess ? 'full' : 'workspace');

  return (
    <div className={`new-chat-home ${homeMode === 'workflow' ? 'workflow-mode' : ''}`}>
      <div className="new-chat-home-inner">
        {/* 上方为可滚动内容区：问候语与「接着上次继续」/ 内联执行蓝图；输入区固定在最下方。 */}
        <div className="new-chat-home-content">
        <h1 className="new-chat-greeting">{greeting}</h1>

        {/* 对话模式：问候语下方展示「接着上次继续」卡片 */}
        {homeMode === 'chat' && recentChats.length > 0 && (
          <section className="resume-recent-card" aria-label="接着上次继续">
            <div className="resume-recent-title">接着上次继续</div>
            <div className="resume-recent-list">
              {recentChats.map((chat) => {
                const proj = chat.projectId ? projectMap.get(chat.projectId) : null;
                const rel = formatRelativeTime(chat.updatedAt || chat.createdAt);
                return (
                  <button
                    key={chat.id}
                    type="button"
                    className="resume-recent-row"
                    onClick={() => onSelectChat(chat.id)}
                  >
                    <span className="resume-recent-main">
                      <span className="resume-recent-ico" aria-hidden="true">
                        <IconChat className="ico sm" />
                      </span>
                      <span className="resume-recent-name">{chat.title || '新聊天'}</span>
                    </span>
                    <span className="resume-recent-meta">
                      <span>{rel ? `${rel}前` : ''}</span>
                      {proj && <span className="resume-recent-proj">{proj.name}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* 工作流模式：下方直接展示内联「执行蓝图」画布 */}
        {homeMode === 'workflow' && (
          <section className="inline-blueprint-card" aria-label="执行蓝图">
            {selectedWorkflow ? (
              <>
                <div className="inline-blueprint-head">
                  <div className="inline-blueprint-meta">
                    <strong>
                      执行蓝图{steps.length > 0 ? ` · ${steps.length} 步` : ''}
                    </strong>
                    {agentCount > 0 && <span>{agentCount} 个智能体</span>}
                    {gateCount > 0 && <span className="inline-blueprint-pill">{gateCount} 处人工确认</span>}
                  </div>
                  <div className="inline-blueprint-actions">
                    <button
                      type="button"
                      className={`inline-blueprint-btn ${settingsOpen ? 'active' : ''}`}
                      onClick={() => setSettingsOpen((v) => !v)}
                    >
                      <IconSliders className="ico sm" />
                      <span>执行设置</span>
                    </button>
                    <button
                      type="button"
                      className="inline-blueprint-btn"
                      title="打开完整执行蓝图页"
                      aria-label="打开完整执行蓝图页"
                      onClick={() => onOpenWorkflowBlueprint(selectedWorkflow.id)}
                    >
                      <IconExternal className="ico sm" />
                    </button>
                  </div>
                </div>

                {needsApproval && (
                  <div className="inline-blueprint-approve">
                    <span>
                      {approveError || '该工作流尚未批准或已改动，批准后即可直接开始执行。'}
                    </span>
                    <button
                      type="button"
                      className="btn-primary sm"
                      disabled={approving}
                      onClick={() => void handleApproveInline()}
                    >
                      {approving ? '批准中…' : '批准并启用'}
                    </button>
                  </div>
                )}

                {settingsOpen && (
                  <div className="inline-blueprint-settings">
                    <div className="wb-field">
                      <label>模型策略</label>
                      <select
                        className="wb-select"
                        value={autoModel ? 'auto' : 'default'}
                        onChange={(e) => setAutoModel(e.target.value === 'auto')}
                      >
                        <option value="default">跟随会话模型 / 节点固定</option>
                        <option value="auto">Auto（按步骤提示自动选模型）</option>
                      </select>
                    </div>
                    <div className="wb-field">
                      <label>熔断上限（轮数 / 分钟）</label>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <input
                          type="number"
                          min={1}
                          className="wb-input"
                          placeholder="最大轮数"
                          value={maxRounds}
                          onChange={(e) => setMaxRounds(e.target.value)}
                        />
                        <input
                          type="number"
                          min={1}
                          className="wb-input"
                          placeholder="最长分钟"
                          value={maxDuration}
                          onChange={(e) => setMaxDuration(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="wb-field" style={{ gridColumn: '1 / -1' }}>
                      <small style={{ color: 'var(--dimmer)' }}>
                        当前权限模式：{PERMISSION_LABEL[permissionMode] || permissionMode} — {PERMISSION_HINT[permissionMode] || ''}
                      </small>
                    </div>
                  </div>
                )}

                <div className="inline-blueprint-canvas-wrap">
                  {defError ? (
                    <div className="inline-blueprint-empty">{defError}</div>
                  ) : !definition || steps.length === 0 ? (
                    <div className="inline-blueprint-empty">正在加载执行蓝图…</div>
                  ) : (
                    <WorkflowCanvas
                      definition={definition}
                      selectedStepId={selectedStepId}
                      onSelectStep={(id) => setSelectedStepId((cur) => (cur === id ? null : id))}
                      height={380}
                      stepInfo={(step) => {
                        const pin = pins[step.id];
                        const pinModel = pin?.modelId || step.model || '';
                        const effectivePerm = pin?.permission || step.permission || '';
                        const lines: string[] = [];
                        if (step.mode === 'input') {
                          lines.push(step.input?.placeholder || step.prompt || '请描述任务目标与限制');
                        } else if (pinModel) {
                          lines.push(`${modelLabel(models, pinModel)}${pin?.effort || step.effort ? ` · ${pin?.effort || step.effort}` : ''}`);
                        } else if (autoModel) {
                          lines.push('Auto · 自动选模型');
                        } else {
                          const curModel = modelLabel(models, composerProps.activeModelId || undefined);
                          lines.push(curModel ? curModel : '跟随会话模型');
                        }
                        if (effectivePerm) {
                          lines.push(`权限：${PERMISSION_LABEL[effectivePerm] || effectivePerm}`);
                        }
                        return { lines, badge: pin ? '已固定' : undefined };
                      }}
                    />
                  )}
                </div>

                {activeStep && (
                  <div className="inline-blueprint-pinbar">
                    <strong>
                      {String(steps.findIndex((s) => s.id === activeStep.id) + 1).padStart(2, '0')} {activeStep.name || activeStep.id}
                    </strong>
                    <select
                      aria-label="节点模型"
                      value={pins[activeStep.id]?.modelId || ''}
                      onChange={(e) => updatePin(activeStep.id, { modelId: e.target.value || undefined })}
                    >
                      <option value="">模型：跟随会话</option>
                      {models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name || m.id}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="节点权限"
                      value={pins[activeStep.id]?.permission || ''}
                      onChange={(e) => updatePin(activeStep.id, { permission: e.target.value || undefined })}
                    >
                      <option value="">权限：跟随工作流</option>
                      <option value="read">只读</option>
                      <option value="workspace">工作区访问</option>
                      <option value="auto_review">自动审查</option>
                      <option value="full">完全访问</option>
                    </select>
                    {pins[activeStep.id] && (
                      <button
                        type="button"
                        className="btn-ghost sm"
                        onClick={() => updatePin(activeStep.id, { modelId: undefined, permission: undefined, effort: undefined })}
                      >
                        恢复默认
                      </button>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div className="inline-blueprint-empty">
                <strong>还没有可用的工作流</strong>
                <span>可在上方切换「按需求自动规划流程」生成蓝图，或前往工作流库新建一条工作流。</span>
                <button type="button" className="btn-outline sm" onClick={onOpenWorkflowsPage}>
                  前往工作流库
                </button>
              </div>
            )}
          </section>
        )}
        </div>

        <Composer
          {...composerProps}
          homeMode={homeMode}
          onHomeModeChange={setHomeMode}
          selectedWorkflowId={selectedWorkflowId}
          onSelectedWorkflowChange={setSelectedWorkflowId}
          selectedWorkflowStepCount={steps.length || undefined}
          projects={projects}
          onSelectProject={onSelectProject}
          onPickProject={onPickProject}
          onEditWorkflow={onEditWorkflow}
          onStartWorkflow={handleStartFromComposer}
        />
      </div>
    </div>
  );
}
