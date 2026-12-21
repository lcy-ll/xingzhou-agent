/** 底部悬浮输入区：待发指令队列、＋工具菜单（文件引用/任务目标/计划模式）、项目切换、可搜索模型/推理等级切换、上下文圆环与发送键配置；截图走 ⌘V 粘贴。 */

import { memo } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { filesToDraftImages } from '../draftImages';
import { formatBytes, formatCompactTokens } from '../format';
import { REASONING_TIERS, supportsReasoningTier } from '../types';
import type {
  ApprovalDecision,
  ApprovalRequest,
  ComposerContext,
  ContextUsage,
  DraftImage,
  FileReference,
  ModelInfo,
  PendingInstructionItem,
  PermissionMode,
  ProjectDirEntry,
  ProjectRecord,
  ReasoningTier,
  UiPrefs,
} from '../types';
import { ContextUsagePopover } from './ContextUsagePopover';
import {
  IconChat,
  IconChevronDown,
  IconClose,
  IconCompass,
  IconEdit,
  IconFile,
  IconFolder,
  IconLightbulb,
  IconPlus,
  IconQuote,
  IconRefresh,
  IconSearch,
  IconSend,
  IconSettings,
  IconShield,
  IconShieldAlert,
  IconStop,
  IconTarget,
} from './Icons';

const MOCK_SCENARIOS = [
  { key: 'reply', label: '默认回复' },
  { key: 'search', label: '联网搜索' },
  { key: 'artifact', label: '文件改动与撤销' },
  { key: 'slow', label: '慢响应（测取消/忙碌）' },
  { key: 'failure', label: '模拟失败' },
];

import { useCompletions } from './useCompletions';
import { PendingActions } from './PendingActions';
import type { WorkflowRecord } from '../features/bots/types';
import { PERMISSION_HINT, PERMISSION_LABEL } from '../features/workflows/types';

/** 底部悬浮输入区组件属性。 */
export interface ComposerProps {
  mode: string;
  canSend: boolean;
  isRunning: boolean;
  activeProject: ProjectRecord | null;
  models: ModelInfo[];
  activeModelId: string | null;
  reasoningOverride: ReasoningTier;
  usage?: ContextUsage;
  uiPrefs: UiPrefs;
  draftText: string;
  draftImages: DraftImage[];
  composerContext: ComposerContext;
  retryReady?: boolean;
  pendingInstructions: PendingInstructionItem[];
  pendingApproval: ApprovalRequest | null;
  activeTaskId: string | null;
  focusSeq: number;
  onDraftTextChange: (text: string) => void;
  onAddImages: (images: DraftImage[]) => void;
  onRemoveImage: (localId: string) => void;
  onComposerContextChange: (next: ComposerContext) => void;
  onUpdatePending: (id: string, nextText?: string) => void;
  onResolveApproval: (taskId: string, approvalId: string, decision: ApprovalDecision) => void;
  onSetFullAccess: (enabled: boolean) => void;
  onListProjectFiles: (projectId: string, dir: string) => Promise<ProjectDirEntry[]>;
  onSelectModel: (modelId: string) => void;
  onSelectReasoning: (tier: ReasoningTier) => void;
  onOpenSettings: () => void;
  onOpenInsights: () => void;
  /** 按需求自动规划工作流：成功后由父级切到工作流编辑器确认。 */
  onPlanWorkflow?: (
    description: string,
    opts: { allowParallel: boolean; humanDecision: boolean; modelId?: string },
  ) => Promise<unknown>;
  /** 已保存的工作流，用于输入框选择器直接按其蓝图启动任务。 */
  workflows?: WorkflowRecord[];
  onStartWorkflow?: (
    workflowId: string,
    description: string,
    opts: { modelId?: string; permission: PermissionMode },
  ) => Promise<unknown>;
  /** 打开当前选择工作流的执行蓝图，调整节点模型/权限后再启动。 */
  onOpenWorkflowBlueprint?: (workflowId: string) => void;
  /** 新对话首页内联模式（对话 / 工作流）与项目选择等可选扩展，由首页容器注入。 */
  homeMode?: 'chat' | 'workflow';
  onHomeModeChange?: (mode: 'chat' | 'workflow') => void;
  selectedWorkflowId?: string;
  onSelectedWorkflowChange?: (workflowId: string) => void;
  selectedWorkflowStepCount?: number;
  projects?: ProjectRecord[];
  onSelectProject?: (projectId: string | null) => void;
  onPickProject?: () => void;
  onEditWorkflow?: (workflowId: string) => void;
  onSteer: () => Promise<void>;
  onSend: (scenario?: string) => void;
  onCancel: () => void;
  onWarn: (message: string) => void;
  onCancelRetry?: () => void;
}

// 底部输入区主视图实现（通过底部 memo 导出）
function ComposerView({
  mode,
  canSend,
  isRunning,
  activeProject,
  models,
  activeModelId,
  reasoningOverride,
  usage,
  uiPrefs,
  draftText,
  draftImages,
  composerContext,
  retryReady,
  pendingInstructions,
  pendingApproval,
  activeTaskId,
  focusSeq,
  onDraftTextChange,
  onAddImages,
  onRemoveImage,
  onComposerContextChange,
  onUpdatePending,
  onResolveApproval,
  onSetFullAccess,
  onListProjectFiles,
  onSelectModel,
  onSelectReasoning,
  onOpenSettings,
  onOpenInsights,
  onPlanWorkflow,
  workflows = [],
  onStartWorkflow,
  onOpenWorkflowBlueprint,
  homeMode,
  onHomeModeChange,
  selectedWorkflowId: controlledWorkflowId,
  onSelectedWorkflowChange,
  selectedWorkflowStepCount,
  projects = [],
  onSelectProject,
  onPickProject,
  onEditWorkflow,
  onSteer,
  onSend,
  onCancel,
  onWarn,
  onCancelRetry,
}: ComposerProps) {
  const [inserting, setInserting] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const suggestions = useCompletions(textareaRef, draftText, onDraftTextChange, composerContext, onComposerContextChange, activeProject);

  const menuWrapRef = useRef<HTMLDivElement>(null);
  const isComposingRef = useRef(false);
  const compositionEndedAtRef = useRef(0);

  const [openMenu, setOpenMenu] = useState<'tools' | 'permission' | 'model' | 'reasoning' | 'plan' | 'homeWorkflow' | 'homeProject' | null>(null);
  const [modelSearch, setModelSearch] = useState('');
  const [modelGroupTitle, setModelGroupTitle] = useState('');
  const [modelPos, setModelPos] = useState<{ left: number; bottom: number; width: number } | null>(null);
  const modelAnchorRef = useRef<HTMLDivElement | null>(null);
  const [scenario, setScenario] = useState('reply');
  // 自动规划/工作流模式：把输入框内容交给规划接口或按已选工作流蓝图启动任务。
  const [planMode, setPlanMode] = useState(false);
  const [planHumanDecision, setPlanHumanDecision] = useState(true);
  const [planAllowParallel, setPlanAllowParallel] = useState(false);
  const [planModelId, setPlanModelId] = useState('');
  const [planBusy, setPlanBusy] = useState(false);
  const [planError, setPlanError] = useState('');
  const [internalWorkflowId, setInternalWorkflowId] = useState('');
  const isHomeControlled = homeMode !== undefined;
  const selectedWorkflowId = isHomeControlled
    ? (homeMode === 'workflow' ? (controlledWorkflowId || '') : '')
    : internalWorkflowId;
  const setSelectedWorkflowId = useCallback(
    (id: string) => {
      if (isHomeControlled) onSelectedWorkflowChange?.(id);
      else setInternalWorkflowId(id);
    },
    [isHomeControlled, onSelectedWorkflowChange],
  );

  // 目标编辑与文件引用弹窗状态
  const [goalDialogOpen, setGoalDialogOpen] = useState(false);
  const [goalDraft, setGoalDraft] = useState('');
  const [refPickerOpen, setRefPickerOpen] = useState(false);
  const [refDir, setRefDir] = useState('');
  const [refEntries, setRefEntries] = useState<ProjectDirEntry[]>([]);
  const [refLoading, setRefLoading] = useState(false);
  const [refError, setRefError] = useState('');

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(180, Math.max(40, el.scrollHeight))}px`;
  }, [draftText]);

  useEffect(() => {
    if (focusSeq > 0) {
      textareaRef.current?.focus();
    }
  }, [focusSeq]);

  useEffect(() => {
    if (!openMenu) {
      setModelSearch('');
      return;
    }
    const onOutside = (e: MouseEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenu(null);
    };
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onEsc);
    };
  }, [openMenu]);

  // 读取指定项目子目录条目，供文件引用选择器展示
  const loadDirectory = useCallback(
    async (dir: string) => {
      if (!activeProject) return;
      setRefLoading(true);
      setRefError('');
      try {
        const list = await onListProjectFiles(activeProject.id, dir);
        setRefDir(dir);
        setRefEntries(list);
      } catch (err) {
        setRefError(err instanceof Error ? err.message : '读取项目目录失败');
      } finally {
        setRefLoading(false);
      }
    },
    [activeProject, onListProjectFiles],
  );

  // 打开项目文件与文件夹引用选择器弹窗
  const openReferencePicker = useCallback(() => {
    if (!activeProject) {
      onWarn('请先在输入框左下角选择一个本地项目目录，再添加文件或文件夹引用。');
      return;
    }
    setOpenMenu(null);
    setRefPickerOpen(true);
    void loadDirectory('');
  }, [activeProject, loadDirectory, onWarn]);

  // ⌘U 快捷键打开项目文件引用选择器
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'u') {
        e.preventDefault();
        openReferencePicker();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openReferencePicker]);

  // 勾选或取消勾选某项项目文件/目录引用
  const toggleReference = (entry: ProjectDirEntry) => {
    const fullPath = refDir ? `${refDir}/${entry.name}` : entry.name;
    const exists = composerContext.references.some((r) => r.path === fullPath);
    const nextRefs: FileReference[] = exists
      ? composerContext.references.filter((r) => r.path !== fullPath)
      : [...composerContext.references, { path: fullPath, name: entry.name, kind: entry.kind }];
    onComposerContextChange({ ...composerContext, references: nextRefs });
  };

  const activeModel = models.find((m) => m.id === activeModelId) || null;
  const nativeModels = useMemo(() => models.filter((m) => !m.cliEngineId && !m.geminiDock), [models]);
  useEffect(() => {
    if (!planMode) return;
    setPlanModelId((cur) => {
      if (cur && nativeModels.some((m) => m.id === cur)) return cur;
      if (activeModelId && nativeModels.some((m) => m.id === activeModelId)) return activeModelId;
      return nativeModels[0]?.id || '';
    });
  }, [planMode, nativeModels, activeModelId]);
  const selectedWorkflow = selectedWorkflowId ? workflows.find((w) => w.id === selectedWorkflowId) || null : null;
  const selectedWorkflowBlocked = Boolean(
    selectedWorkflow && (!selectedWorkflow.enabled || !selectedWorkflow.approvedHash || selectedWorkflow.approvedHash !== selectedWorkflow.hash),
  );
  const permissionMode: PermissionMode =
    composerContext.permission || (composerContext.planOnly ? 'read' : uiPrefs.fullAccess ? 'full' : 'workspace');
  const selectPermission = (mode: PermissionMode) => {
    onComposerContextChange({ ...composerContext, permission: mode, planOnly: mode === 'read' });
    onSetFullAccess(mode === 'full');
    setOpenMenu(null);
  };
  const availableReasoningTiers = REASONING_TIERS.filter((tier) => supportsReasoningTier(activeModel, tier.value));
  const effectiveReasoning = reasoningOverride || (activeModel?.reasoningEffort as ReasoningTier) || '';
  const reasoningLabel = REASONING_TIERS.find((t) => t.value === effectiveReasoning)?.label || '默认';
  const hasContent = Boolean(draftText.trim() || draftImages.length ||
    composerContext.references.length || composerContext.goal.trim() || composerContext.quote?.trim());

  const filteredModels = useMemo(() => {
    const kw = modelSearch.trim().toLowerCase();
    if (!kw) return models;
    return models.filter((m) => m.name.toLowerCase().includes(kw) || m.id.toLowerCase().includes(kw));
  }, [modelSearch, models]);

  // 模型弹层与 Bot 工作台统一：按本地/云端来源分组展示。
  const modelGroups = useMemo(() => {
    const groups: { title: string; icon: string; tone: 'local' | 'cloud'; models: ModelInfo[] }[] = [];
    const local = filteredModels.filter((m) => m.local);
    const cloud = filteredModels.filter((m) => !m.local);
    if (local.length > 0) groups.push({ title: '本地模型', icon: '本', tone: 'local', models: local });
    if (cloud.length > 0) groups.push({ title: '云端模型', icon: '云', tone: 'cloud', models: cloud });
    return groups;
  }, [filteredModels]);
  const activeModelGroup =
    modelGroups.find((g) => g.title === modelGroupTitle) ||
    modelGroups.find((g) => g.models.some((m) => m.id === activeModelId)) ||
    modelGroups[0];

  const openModelMenu = () => {
    if (openMenu === 'model') {
      setOpenMenu(null);
      return;
    }
    const owner = modelGroups.find((g) => g.models.some((m) => m.id === activeModelId));
    setModelGroupTitle(owner?.title || modelGroups[0]?.title || '');
    const anchor = modelAnchorRef.current;
    if (anchor) {
      const rect = anchor.getBoundingClientRect();
      const width = Math.min(modelGroups.length > 1 ? 488 : 300, window.innerWidth - 24);
      const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12));
      const bottom = Math.max(12, window.innerHeight - rect.top + 10);
      setModelPos({ left, bottom, width });
    }
    setOpenMenu('model');
  };

  // 拦截剪贴板图片粘贴，转换并追加到待发图片列表
  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imageFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length === 0) return;
    e.preventDefault();
    const { valid, error } = await filesToDraftImages(imageFiles);
    if (error) onWarn(error);
    if (valid.length > 0) onAddImages(valid);
  };

  const triggerPlan = async () => {
    if (!canSend || isRunning || planBusy || !draftText.trim() || !onPlanWorkflow) return;
    setPlanBusy(true);
    setPlanError('');
    try {
      await onPlanWorkflow(draftText.trim(), {
        allowParallel: planAllowParallel,
        humanDecision: planHumanDecision,
        modelId: planModelId || undefined,
      });
      onDraftTextChange('');
      setPlanMode(false);
    } catch (err) {
      setPlanError(err instanceof Error ? err.message : '生成流程图失败');
    } finally {
      setPlanBusy(false);
    }
  };

  const triggerStartWorkflow = async () => {
    if (!canSend || isRunning || planBusy || !selectedWorkflow || selectedWorkflowBlocked || !draftText.trim() || !onStartWorkflow) return;
    setPlanBusy(true);
    setPlanError('');
    try {
      await onStartWorkflow(selectedWorkflow.id, draftText.trim(), {
        modelId: activeModelId || undefined,
        permission: permissionMode,
      });
      onDraftTextChange('');
      if (!isHomeControlled) setSelectedWorkflowId('');
    } catch (err) {
      setPlanError(err instanceof Error ? err.message : '启动工作流失败');
    } finally {
      setPlanBusy(false);
    }
  };

  // 校验可发送条件后触发消息发送或模拟场景提交；规划/工作流模式下改走对应入口。
  const triggerSend = () => {
    if (selectedWorkflow) {
      void triggerStartWorkflow();
      return;
    }
    if (planMode) {
      void triggerPlan();
      return;
    }
    if (!canSend || !hasContent) return;
    onSend(mode === 'mock' ? scenario : undefined);
  };

  const sendHint =
    uiPrefs.sendKey === 'mod-enter' ? '⌘+Enter 发送，Enter 换行' : 'Enter 发送，Shift+Enter 换行';

  const hasContextChips =
    retryReady || composerContext.planOnly || Boolean(composerContext.goal.trim()) || composerContext.references.length > 0;

  return (
    <div className="composer-dock" ref={menuWrapRef}>
      <PendingActions pendingApproval={pendingApproval} activeTaskId={activeTaskId} onWarn={onWarn} onResolveApproval={onResolveApproval} pendingInstructions={pendingInstructions} onUpdatePending={onUpdatePending}/>
      <div className="composer-card">
        {/* 新对话首页 · 工作流模式顶部栏：工作流下拉 + 编排 + 关闭 */}
        {isHomeControlled && homeMode === 'workflow' && !planMode && (
          <div className="composer-wf-header">
            <div className="composer-wf-header-left">
              <div className="dropdown-anchor">
                <button
                  type="button"
                  className="composer-wf-picker-btn"
                  onClick={() => setOpenMenu((m) => (m === 'homeWorkflow' ? null : 'homeWorkflow'))}
                >
                  <IconTarget className="ico sm wf-icon-accent" />
                  <span>{selectedWorkflow ? selectedWorkflow.name : '选择工作流'}</span>
                  {selectedWorkflow && selectedWorkflowStepCount ? (
                    <span className="wf-step-count">· {selectedWorkflowStepCount} 步</span>
                  ) : null}
                  <IconChevronDown className="ico chevron" />
                </button>
                {openMenu === 'homeWorkflow' && (
                  <div className="popover-card menu-popover down-left composer-plan-menu">
                    {workflows.length === 0 ? (
                      <div className="popover-empty">还没有保存的工作流</div>
                    ) : (
                      workflows.map((wf) => {
                        const needsApproval = !wf.approvedHash || wf.approvedHash !== wf.hash;
                        return (
                          <button
                            key={wf.id}
                            type="button"
                            className={`menu-row ${selectedWorkflowId === wf.id ? 'chosen' : ''}`}
                            onClick={() => {
                              setSelectedWorkflowId(wf.id);
                              setPlanMode(false);
                              setPlanError('');
                              setOpenMenu(null);
                            }}
                          >
                            <div className="menu-row-main">
                              <span>{wf.name}</span>
                              <small>
                                {!wf.enabled ? '已停用' : needsApproval ? '待批准（可在下方蓝图批准）' : '已批准可直接启动'}
                              </small>
                            </div>
                          </button>
                        );
                      })
                    )}
                    {onPlanWorkflow && (
                      <>
                        <div className="menu-divider" />
                        <button
                          type="button"
                          className="menu-row"
                          onClick={() => {
                            setPlanMode(true);
                            setPlanError('');
                            setOpenMenu(null);
                          }}
                        >
                          <div className="menu-row-main">
                            <span>按需求自动规划流程</span>
                            <small>先出流程图确认，再按步骤执行</small>
                          </div>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
            <div className="composer-wf-header-right">
              {selectedWorkflow && onEditWorkflow && (
                <button
                  type="button"
                  className="composer-wf-action-btn"
                  onClick={() => onEditWorkflow(selectedWorkflow.id)}
                >
                  <IconEdit className="ico sm" />
                  <span>编排</span>
                </button>
              )}
              <button
                type="button"
                className="composer-wf-action-btn"
                aria-label="退出工作流模式"
                title="切换回普通对话"
                onClick={() => {
                  setPlanMode(false);
                  setPlanError('');
                  onHomeModeChange?.('chat');
                }}
              >
                <IconClose className="ico sm" />
              </button>
            </div>
          </div>
        )}

        <div className={isHomeControlled ? 'composer-body-pad' : undefined} style={isHomeControlled ? undefined : { display: 'contents' }}>
        {/* mock 模式下保留顶部场景选择 */}
        {mode === 'mock' && (
          <div className="composer-top">
            <select
              className="mock-scenario-select"
              value={scenario}
              onChange={(e) => setScenario(e.target.value)}
              aria-label="模拟场景"
            >
              {MOCK_SCENARIOS.map((s) => (
                <option key={s.key} value={s.key}>
                  模拟：{s.label}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* 附加上下文芯片行：计划模式 / 任务目标 / 项目文件引用 */}
        {hasContextChips && (
          <div className="context-chip-strip">
            {retryReady && (
              <span className="ctx-chip plan">
                <IconRefresh className="ico sm" />
                <span>继续上次任务</span>
                <button type="button" onClick={onCancelRetry} aria-label="取消继续并恢复原草稿">
                  <IconClose className="ico xs" />
                </button>
              </span>
            )}
            {composerContext.planOnly && (
              <span className="ctx-chip plan">
                <IconCompass className="ico sm" />
                <span>计划模式 · 只读</span>
                <button
                  type="button"
                  onClick={() => onComposerContextChange({ ...composerContext, planOnly: false, permission: 'workspace' })}
                  aria-label="关闭计划模式"
                >
                  <IconClose className="ico xs" />
                </button>
              </span>
            )}
            {composerContext.goal.trim() && (
              <span className="ctx-chip goal">
                <IconTarget className="ico sm" />
                <button
                  type="button"
                  className="ctx-chip-label"
                  onClick={() => {
                    setGoalDraft(composerContext.goal);
                    setGoalDialogOpen(true);
                  }}
                >
                  目标：{composerContext.goal.trim()}
                </button>
                <button
                  type="button"
                  onClick={() => onComposerContextChange({ ...composerContext, goal: '' })}
                  aria-label="清除任务目标"
                >
                  <IconClose className="ico xs" />
                </button>
              </span>
            )}
            {composerContext.references.map((ref) => (
              <span key={ref.path} className="ctx-chip ref" title={ref.path}>
                {ref.kind === 'directory' ? <IconFolder className="ico sm" /> : <IconFile className="ico sm" />}
                <span>{ref.path}</span>
                <button
                  type="button"
                  onClick={() =>
                    onComposerContextChange({
                      ...composerContext,
                      references: composerContext.references.filter((r) => r.path !== ref.path),
                    })
                  }
                  aria-label={`移除引用 ${ref.path}`}
                >
                  <IconClose className="ico xs" />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* 待发图片预览行 */}
        {draftImages.length > 0 && (
          <div className="draft-image-strip">
            {draftImages.map((img) => (
              <div key={img.localId} className="draft-thumb" title={`${img.filename} · ${formatBytes(img.sizeBytes)}`}>
                <img src={img.previewUrl} alt={img.filename} />
                <button
                  type="button"
                  className="draft-thumb-remove"
                  aria-label={`移除 ${img.filename}`}
                  onClick={() => onRemoveImage(img.localId)}
                >
                  <IconClose />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* 引用卡片：划词点「引用」后显示于输入框顶部 */}
        {composerContext.quote && (
          <div className="composer-quote-box">
            <div className="composer-quote-body">
              <IconQuote className="ico sm" />
              <span className="composer-quote-text">{composerContext.quote}</span>
            </div>
            <button
              type="button"
              className="icon-btn sm"
              title="移除引用"
              onClick={() => onComposerContextChange({ ...composerContext, quote: '' })}
            >
              <IconClose className="ico sm" />
            </button>
          </div>
        )}

        {/* 主输入文本框（IME 安全，支持 Enter / ⌘+Enter 发送配置） */}
        {suggestions.menu}
        <textarea
          ref={textareaRef}
          className="composer-textarea"
          rows={1}
          value={draftText}
          placeholder={
            selectedWorkflow && !planMode
              ? `描述你的需求，将按下方「${selectedWorkflow.name}」执行蓝图分步推进…`
              : planMode
                ? `描述你的目标与约束，行舟会生成工作流流程图供你确认…`
                : isRunning
                  ? `任务执行中，输入补充指令将自动排队…（${sendHint}）`
                  : isHomeControlled
                    ? '描述一个任务…'
                    : `消息…输入 / 使用命令，输入 @ 查找文件（${sendHint}）`
          }
          onChange={(e) => { onDraftTextChange(e.target.value); suggestions.update(e.currentTarget); }}
          onSelect={(e) => suggestions.update(e.currentTarget)}
          onBlur={suggestions.close}
          onPaste={(e) => void handlePaste(e)}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
            compositionEndedAtRef.current = performance.now();
          }}
          onKeyDown={(e) => {
            const isImeEvent =
              e.nativeEvent.isComposing ||
              e.nativeEvent.keyCode === 229 ||
              isComposingRef.current ||
              performance.now() - compositionEndedAtRef.current < 80;
            if (isImeEvent || suggestions.handleKey(e) || e.key !== 'Enter') return;
            const wantsSend =
              uiPrefs.sendKey === 'mod-enter' ? e.metaKey || e.ctrlKey : !e.shiftKey && !e.metaKey && !e.ctrlKey;
            if (wantsSend) {
              e.preventDefault();
              triggerSend();
            }
          }}
        />

        {(planMode || selectedWorkflow) && planError && (
          <div className="composer-plan-error" role="alert">
            {planError}
          </div>
        )}

        {/* 底部操作栏：＋工具菜单、选图 | 模型切换、推理等级（含极致）、上下文环、发送/停止 */}
        <div className="composer-foot">
          <div className="composer-foot-left">
            <div className="dropdown-anchor">
              <button
                type="button"
                className={`composer-plus-btn ${openMenu === 'tools' || hasContextChips ? 'active' : ''}`}
                onClick={() => setOpenMenu((m) => (m === 'tools' ? null : 'tools'))}
                title="添加文件引用、任务目标或切换计划模式"
                aria-label="更多输入工具"
              >
                <IconPlus />
              </button>

              {openMenu === 'tools' && (
                <div className="popover-card menu-popover up-left">
                  <button type="button" className="menu-row" onClick={openReferencePicker}>
                    <IconFile />
                    <div className="menu-row-main">
                      <span>文件和文件夹</span>
                      <small>引用项目内的文件或目录</small>
                    </div>
                    <kbd>⌘U</kbd>
                  </button>
                  <button
                    type="button"
                    className="menu-row"
                    onClick={() => {
                      setOpenMenu(null);
                      setGoalDraft(composerContext.goal);
                      setGoalDialogOpen(true);
                    }}
                  >
                    <IconTarget />
                    <div className="menu-row-main">
                      <span>任务目标</span>
                      <small>{composerContext.goal ? '编辑当前目标' : '为本轮补充明确验收目标'}</small>
                    </div>
                  </button>
                  {onPlanWorkflow && (
                    <button
                      type="button"
                      className={`menu-row ${planMode ? 'chosen' : ''}`}
                      onClick={() => {
                        setPlanMode((v) => !v);
                        setSelectedWorkflowId('');
                        setPlanError('');
                        setOpenMenu(null);
                      }}
                    >
                      <IconCompass />
                      <div className="menu-row-main">
                        <span>按需求自动规划流程</span>
                        <small>{planMode ? '已开启：发送后将生成工作流流程图' : '把目标与约束生成工作流流程图供确认'}</small>
                      </div>
                    </button>
                  )}
                  <div className="menu-divider" />
                  <button
                    type="button"
                    className={`menu-row ${composerContext.planOnly ? 'chosen' : ''}`}
                    onClick={() => {
                      const nextRead = !composerContext.planOnly;
                      onComposerContextChange({ ...composerContext, planOnly: nextRead, permission: nextRead ? 'read' : 'workspace' });
                      setOpenMenu(null);
                    }}
                  >
                    <IconCompass />
                    <div className="menu-row-main">
                      <span>计划模式（只读）</span>
                      <small>{composerContext.planOnly ? '已开启：仅分析不修改文件' : '先出方案，禁止写入和跑命令'}</small>
                    </div>
                  </button>
                </div>
              )}
            </div>

            {/* 权限模式胶囊：只读 / 工作区访问 / 自动审查 / 完全访问 */}
            <div className="dropdown-anchor">
              <button
                type="button"
                className={`permission-pill ${permissionMode === 'full' ? 'full-access' : permissionMode === 'auto_review' ? 'auto-review' : ''}`}
                onClick={() => setOpenMenu((m) => (m === 'permission' ? null : 'permission'))}
                title={`当前权限模式：${PERMISSION_LABEL[permissionMode]}。${PERMISSION_HINT[permissionMode]}`}
              >
                {permissionMode === 'full' ? <IconShieldAlert className="ico sm" /> : permissionMode === 'read' ? <IconCompass className="ico sm" /> : <IconShield className="ico sm" />}
                <span>{PERMISSION_LABEL[permissionMode]}</span>
                <IconChevronDown className="ico chevron" />
              </button>

              {openMenu === 'permission' && (
                <div className="popover-card permission-popover up-left">
                  <p className="permission-desc">权限模式决定工具调用是否需要你审批，可随时切换。</p>
                  <div className="menu-divider" />
                  {(['read', 'workspace', 'auto_review', 'full'] as PermissionMode[]).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      className={`menu-row ${permissionMode === mode ? 'chosen' : ''}`}
                      onClick={() => selectPermission(mode)}
                    >
                      <div className="menu-row-main">
                        <span>{PERMISSION_LABEL[mode]}</span>
                        <small>{PERMISSION_HINT[mode]}</small>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>

          {/* 模式与工作流选择器：首页受控态仅在自动规划时显示；常规聊天态保持完整显示 */}
          {((!isHomeControlled && (onPlanWorkflow || workflows.length > 0 || onStartWorkflow)) || (isHomeControlled && planMode)) && (
            <div className={`composer-plan-row ${planMode || selectedWorkflow ? 'active' : ''}`}>
              <div className="dropdown-anchor">
                <button
                  type="button"
                  className="composer-plan-mode"
                  onClick={() => setOpenMenu((m) => (m === 'plan' ? null : 'plan'))}
                  title="选择对话、按需求自动规划流程，或使用已保存的工作流"
                >
                  <IconCompass className="ico sm" />
                  <span>
                    {selectedWorkflow
                      ? `${selectedWorkflow.name} · 工作流`
                      : planMode
                        ? '按需求自动规划流程 · 自动规划'
                        : '对话 · 普通模式'}
                  </span>
                  <IconChevronDown className="ico chevron" />
                </button>
                {openMenu === 'plan' && (
                  <div className="popover-card menu-popover up-left composer-plan-menu">
                    <button
                      type="button"
                      className={`menu-row ${!planMode && !selectedWorkflow ? 'chosen' : ''}`}
                      onClick={() => {
                        setPlanMode(false);
                        setSelectedWorkflowId('');
                        setPlanError('');
                        setOpenMenu(null);
                      }}
                    >
                      <div className="menu-row-main">
                        <span>对话</span>
                        <small>直接发送消息给当前智能体</small>
                      </div>
                    </button>
                    {onPlanWorkflow && (
                      <button
                        type="button"
                        className={`menu-row ${planMode ? 'chosen' : ''}`}
                        onClick={() => {
                          setPlanMode(true);
                          setSelectedWorkflowId('');
                          setPlanError('');
                          setOpenMenu(null);
                        }}
                      >
                        <div className="menu-row-main">
                          <span>按需求自动规划流程</span>
                          <small>先出流程图确认，再按步骤执行；优先匹配现有工作流</small>
                        </div>
                      </button>
                    )}
                    {workflows.length > 0 && (
                      <>
                        <div className="menu-divider" />
                        <div className="composer-plan-menu-head">我的工作流</div>
                        {workflows.map((wf) => {
                          const needsApproval = !wf.approvedHash || wf.approvedHash !== wf.hash;
                          const blocked = !wf.enabled || needsApproval;
                          return (
                            <button
                              key={wf.id}
                              type="button"
                              className={`menu-row ${selectedWorkflowId === wf.id ? 'chosen' : ''}`}
                              disabled={blocked}
                              onClick={() => {
                                setSelectedWorkflowId(wf.id);
                                setPlanMode(false);
                                setPlanError('');
                                setOpenMenu(null);
                              }}
                            >
                              <div className="menu-row-main">
                                <span>{wf.name}</span>
                                <small>
                                  {!wf.enabled ? '已停用' : needsApproval ? '待批准，可先打开蓝图批准' : '已批准可直接启动'}
                                </small>
                              </div>
                            </button>
                          );
                        })}
                      </>
                    )}
                  </div>
                )}
              </div>
              {planMode && (
                <>
                  <button
                    type="button"
                    className={`composer-plan-chip ${planHumanDecision ? 'on' : ''}`}
                    aria-pressed={planHumanDecision}
                    onClick={() => setPlanHumanDecision((v) => !v)}
                    title="关键方案处插入由你拍板的人工确认节点"
                  >
                    <IconShield className="ico xs" />
                    <span>由你拍板</span>
                  </button>
                  <button
                    type="button"
                    className={`composer-plan-chip ${planAllowParallel ? 'on' : ''}`}
                    aria-pressed={planAllowParallel}
                    onClick={() => setPlanAllowParallel((v) => !v)}
                    title="允许把步骤拆成并行分支"
                  >
                    <span>允许并行</span>
                  </button>
                  <select
                    className="composer-plan-model"
                    aria-label="规划模型"
                    value={planModelId}
                    onChange={(e) => setPlanModelId(e.target.value)}
                    disabled={nativeModels.length === 0}
                  >
                    {nativeModels.length === 0 ? (
                      <option value="">暂无内置模型</option>
                    ) : (
                      nativeModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name || m.id}
                        </option>
                      ))
                    )}
                  </select>
                  <button
                    type="button"
                    className="composer-plan-close"
                    aria-label="退出自动规划"
                    onClick={() => {
                      setPlanMode(false);
                      setPlanError('');
                    }}
                  >
                    <IconClose className="ico xs" />
                  </button>
                </>
              )}
              {selectedWorkflow && (
                <>
                  <span className="composer-plan-tag">蓝图 · 按下方流程分步执行</span>
                  {onOpenWorkflowBlueprint && (
                    <button
                      type="button"
                      className="composer-plan-chip on"
                      onClick={() => onOpenWorkflowBlueprint(selectedWorkflow.id)}
                    >
                      查看蓝图
                    </button>
                  )}
                  <button
                    type="button"
                    className="composer-plan-close"
                    aria-label="退出工作流模式"
                    onClick={() => {
                      setSelectedWorkflowId('');
                      setPlanError('');
                    }}
                  >
                    <IconClose className="ico xs" />
                  </button>
                </>
              )}
            </div>
          )}


          </div>

          <div className="composer-foot-right">
            {/* 模型选择器（与 Bot 工作台统一的分组弹层） */}
            <div className="dropdown-anchor composer-model-anchor" ref={modelAnchorRef}>
              <button
                type="button"
                className="composer-ghost-btn composer-model-btn"
                aria-haspopup="menu"
                aria-expanded={openMenu === 'model'}
                title={activeModel
                  ? `切换模型（当前：${activeModel.name}${activeModel.geminiDock ? '，子代理' : activeModel.supportsImage ? '，支持视觉' : '，纯文本'}）`
                  : '选择模型'}
                onClick={openModelMenu}
              >
                <span className="bot-model-dot" aria-hidden="true" />
                <span className="truncate-label">{activeModel ? activeModel.name : '未配置模型'}</span>
                <IconChevronDown className="ico chevron" />
              </button>

              {openMenu === 'model' && (
                <div
                  className={`popover-card bot-model-popover composer-model-popover${modelGroups.length > 1 ? ' grouped' : ''}`}
                  role="menu"
                  aria-label="切换模型"
                  style={
                    modelPos
                      ? {
                          position: 'fixed',
                          left: modelPos.left,
                          bottom: modelPos.bottom,
                          top: 'auto',
                          right: 'auto',
                          width: modelPos.width,
                        }
                      : undefined
                  }
                >
                  <div className="bot-model-head">
                    <span>选择模型</span>
                    <small>下一条消息起生效</small>
                  </div>
                  {models.length > 4 && (
                    <label className="popover-search composer-model-search">
                      <IconSearch className="ico sm" />
                      <input
                        type="text"
                        autoFocus
                        value={modelSearch}
                        onChange={(e) => setModelSearch(e.target.value)}
                        placeholder="搜索模型…"
                      />
                    </label>
                  )}
                  <div className="bot-model-body">
                    {modelGroups.length > 1 && (
                      <div className="bot-model-groups" role="tablist" aria-label="模型分组">
                        {modelGroups.map((group) => {
                          const active = activeModelGroup?.title === group.title;
                          return (
                            <button
                              key={group.title}
                              type="button"
                              role="tab"
                              aria-selected={active}
                              className={`bot-model-group-tab tone-${group.tone}${active ? ' active' : ''}`}
                              onClick={() => setModelGroupTitle(group.title)}
                            >
                              <span className="bot-model-group-icon" aria-hidden="true">{group.icon}</span>
                              <span className="bot-model-group-name">{group.title}</span>
                              <span className="bot-model-group-count">{group.models.length}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <div className="bot-model-list" role={modelGroups.length > 1 ? 'tabpanel' : undefined}>
                      {activeModelGroup ? (
                        activeModelGroup.models.map((m) => {
                          const chosen = m.id === activeModelId;
                          const initial = (m.name || m.id || '?').trim().slice(0, 1).toUpperCase();
                          return (
                            <button
                              key={m.id}
                              type="button"
                              role="menuitemradio"
                              aria-checked={chosen}
                              className={`bot-model-row${chosen ? ' chosen' : ''}`}
                              title={m.id}
                              onClick={() => {
                                onSelectModel(m.id);
                                setOpenMenu(null);
                              }}
                            >
                              <span className={`bot-model-icon tone-${activeModelGroup.tone}`} aria-hidden="true">{initial}</span>
                              <span className="bot-model-row-main">
                                <strong>{m.name || m.id}</strong>
                                <small>{m.provider || (m.geminiDock ? 'Gemini.app' : m.contextWindow ? formatCompactTokens(m.contextWindow) : m.id)}</small>
                              </span>
                              {m.local && <span className="bot-model-tag local">本地</span>}
                              {m.supportsImage && <span className="bot-model-tag">视觉</span>}
                              {chosen && (
                                <span className="bot-model-check" aria-hidden="true">✓</span>
                              )}
                            </button>
                          );
                        })
                      ) : (
                        <span className="bot-model-empty">没有可用模型，请在设置中配置提供商</span>
                      )}
                    </div>
                  </div>
                  <div className="bot-model-foot composer-model-foot">
                    <span>切换后沿用当前对话历史</span>
                    <button
                      type="button"
                      className="composer-model-manage"
                      onClick={() => {
                        setOpenMenu(null);
                        onOpenSettings();
                      }}
                    >
                      管理模型…
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* 推理等级选择器（含极致） */}
            <div className="dropdown-anchor">
              <button
                type="button"
                className={`composer-ghost-btn ${reasoningOverride ? 'accent-text' : ''}`}
                onClick={() => setOpenMenu((m) => (m === 'reasoning' ? null : 'reasoning'))}
                title="切换本次发送的推理等级（含「极致」）"
              >
                <IconLightbulb className="ico sm" />
                <span>{reasoningLabel}</span>
                <IconChevronDown className="ico chevron" />
              </button>

              {openMenu === 'reasoning' && (
                <div className="popover-card menu-popover up-right">
                  <div className="menu-head-row">
                    <span className="menu-title">推理等级</span>
                    <button
                      type="button"
                      className="menu-head-link"
                      onClick={() => {
                        setOpenMenu(null);
                        onOpenSettings();
                      }}
                    >
                      配置档位
                    </button>
                  </div>
                  {availableReasoningTiers.map((tier) => (
                    <button
                      key={tier.value || 'default'}
                      type="button"
                      className={`menu-row ${reasoningOverride === tier.value ? 'chosen' : ''}`}
                      onClick={() => {
                        onSelectReasoning(tier.value);
                        setOpenMenu(null);
                      }}
                    >
                      <div className="menu-row-main">
                        <span>{tier.label}</span>
                        {tier.note && <small>{tier.note}</small>}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* 上下文使用情况圆环（置于发送按钮左侧） */}
            <ContextUsagePopover
              usage={usage}
              contextWindow={activeModel?.contextWindow}
              draftText={draftText}
              draftImages={draftImages}
              placement="up-right"
              onOpenInsights={onOpenInsights}
            />

            {isRunning && hasContent && mode !== 'mock' && !draftImages.length && (
              <button type="button" className="queue-btn" disabled={inserting || !canSend}
                title="当前步骤完成后，在下一次模型请求前插入"
                onClick={async () => {setInserting(true); try {await onSteer();} finally {setInserting(false);} }}>
                插话
              </button>
            )}
            {isRunning && hasContent && (
              <button
                type="button"
                className="queue-btn"
                disabled={!canSend}
                onClick={triggerSend}
                title="加入待处理补充指令队列"
              >
                <IconSend />
                <span>排队</span>
              </button>
            )}

            {isRunning ? (
              <button type="button" className="stop-btn" onClick={onCancel}>
                <IconStop />
                <span>停止</span>
              </button>
            ) : selectedWorkflow && !planMode ? (
              <button
                type="button"
                className="send-btn"
                disabled={!canSend || !draftText.trim() || planBusy || selectedWorkflowBlocked}
                title={selectedWorkflowBlocked ? '请先在下方执行蓝图批准并启用该工作流' : '按下方蓝图开始执行'}
                onClick={() => void triggerStartWorkflow()}
              >
                <IconCompass />
                <span>{planBusy ? '启动中…' : '开始执行'}</span>
              </button>
            ) : planMode ? (
              <button
                type="button"
                className="send-btn"
                disabled={!canSend || !draftText.trim() || planBusy || nativeModels.length === 0}
                onClick={() => void triggerPlan()}
              >
                <IconCompass />
                <span>{planBusy ? '生成中…' : '生成流程图'}</span>
              </button>
            ) : (
              <button type="button" className="send-btn" disabled={!canSend || !hasContent} onClick={triggerSend}>
                <IconSend />
                <span>发送</span>
              </button>
            )}
          </div>
        </div>
        </div>

        {/* 新对话首页底栏：左侧 本机 + 项目切换，右侧 对话 | 工作流 分段开关 */}
        {isHomeControlled && (
          <div className="composer-bottom-bar">
            <div className="composer-env-left">
              <span className="composer-env-tag">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="2" y="3" width="20" height="14" rx="2" />
                  <path d="M8 21h8M12 17v4" />
                </svg>
                <span>本机</span>
              </span>
              <div className="dropdown-anchor">
                <button
                  type="button"
                  className="composer-env-proj-btn"
                  onClick={() => setOpenMenu((m) => (m === 'homeProject' ? null : 'homeProject'))}
                  title={activeProject ? activeProject.path : '为新对话绑定本地项目'}
                >
                  <IconFolder className="ico sm" />
                  <span>{activeProject ? activeProject.name : '无项目'}</span>
                </button>
                {openMenu === 'homeProject' && (
                  <div className="popover-card menu-popover up-left">
                    <button
                      type="button"
                      className={`menu-row ${!activeProject ? 'chosen' : ''}`}
                      onClick={() => {
                        onSelectProject?.(null);
                        setOpenMenu(null);
                      }}
                    >
                      <div className="menu-row-main">
                        <span>无项目（本地工作区）</span>
                      </div>
                    </button>
                    {projects.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className={`menu-row ${activeProject?.id === p.id ? 'chosen' : ''}`}
                        title={p.path}
                        onClick={() => {
                          onSelectProject?.(p.id);
                          setOpenMenu(null);
                        }}
                      >
                        <div className="menu-row-main">
                          <span>{p.name}</span>
                          <small>{p.path}</small>
                        </div>
                      </button>
                    ))}
                    {onPickProject && (
                      <>
                        <div className="menu-divider" />
                        <button
                          type="button"
                          className="menu-row accent"
                          onClick={() => {
                            setOpenMenu(null);
                            onPickProject();
                          }}
                        >
                          <IconFolder className="ico sm" />
                          <span>选择本地文件夹…</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="composer-mode-seg" role="tablist" aria-label="输入模式">
              <button
                type="button"
                role="tab"
                aria-selected={homeMode === 'chat'}
                className={homeMode === 'chat' ? 'active' : ''}
                onClick={() => {
                  setPlanMode(false);
                  setPlanError('');
                  onHomeModeChange?.('chat');
                }}
              >
                <IconChat className="ico sm" />
                <span>对话</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={homeMode === 'workflow'}
                className={homeMode === 'workflow' ? 'active' : ''}
                onClick={() => {
                  setPlanMode(false);
                  setPlanError('');
                  onHomeModeChange?.('workflow');
                }}
              >
                <IconTarget className="ico sm" />
                <span>工作流</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 任务目标弹窗 */}
      {goalDialogOpen && (
        <div className="modal-backdrop" onMouseDown={() => setGoalDialogOpen(false)}>
          <form
            className="mini-dialog"
            onMouseDown={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              onComposerContextChange({ ...composerContext, goal: goalDraft.trim() });
              setGoalDialogOpen(false);
            }}
          >
            <h3>设置任务目标</h3>
            <input
              type="text"
              autoFocus
              value={goalDraft}
              onChange={(e) => setGoalDraft(e.target.value)}
              placeholder="例如：修复登录态过期问题并补齐单元测试"
            />
            <div className="mini-dialog-actions">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  onComposerContextChange({ ...composerContext, goal: '' });
                  setGoalDialogOpen(false);
                }}
              >
                清除
              </button>
              <button type="button" className="btn-outline" onClick={() => setGoalDialogOpen(false)}>
                取消
              </button>
              <button type="submit" className="btn-primary">
                确认
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 项目文件与文件夹引用选择器 */}
      {refPickerOpen && activeProject && (
        <div className="modal-backdrop" onMouseDown={() => setRefPickerOpen(false)}>
          <div className="ref-picker-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="ref-picker-head">
              <div>
                <h3>引用项目文件或文件夹</h3>
                <small>
                  {activeProject.name}
                  {refDir ? ` / ${refDir}` : ''}
                </small>
              </div>
              <button type="button" className="icon-btn" onClick={() => setRefPickerOpen(false)}>
                <IconClose />
              </button>
            </div>

            {refDir && (
              <button
                type="button"
                className="ref-up-btn"
                onClick={() => {
                  const parts = refDir.split('/').filter(Boolean);
                  parts.pop();
                  void loadDirectory(parts.join('/'));
                }}
              >
                ← 返回上一级
              </button>
            )}

            <div className="ref-list">
              {refLoading ? (
                <div className="ref-empty">正在读取目录…</div>
              ) : refError ? (
                <div className="ref-empty err">{refError}</div>
              ) : refEntries.length === 0 ? (
                <div className="ref-empty">该目录下没有文件</div>
              ) : (
                refEntries.map((entry) => {
                  const fullPath = refDir ? `${refDir}/${entry.name}` : entry.name;
                  const selected = composerContext.references.some((r) => r.path === fullPath);
                  return (
                    <div key={fullPath} className={`ref-row ${selected ? 'selected' : ''}`}>
                      <button
                        type="button"
                        className="ref-row-main"
                        onClick={() => {
                          if (entry.kind === 'directory') void loadDirectory(fullPath);
                          else toggleReference(entry);
                        }}
                      >
                        {entry.kind === 'directory' ? <IconFolder className="ico sm" /> : <IconFile className="ico sm" />}
                        <span>{entry.name}</span>
                      </button>
                      <button
                        type="button"
                        className={`btn-outline sm ${selected ? 'selected-tag' : ''}`}
                        onClick={() => toggleReference(entry)}
                      >
                        {selected ? '已引用' : '引用'}
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <div className="ref-picker-foot">
              <span>已选 {composerContext.references.length} 项</span>
              <button type="button" className="btn-primary sm" onClick={() => setRefPickerOpen(false)}>
                完成
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 带记忆化优化的底部悬浮输入区组件。 */
export const Composer = memo(ComposerView);
