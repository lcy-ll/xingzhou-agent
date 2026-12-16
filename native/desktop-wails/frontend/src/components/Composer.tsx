/** 底部悬浮输入区：待发指令队列、＋工具菜单（文件引用/任务目标/计划模式）、项目切换、选图、可搜索模型/推理等级切换、上下文圆环与发送键配置。 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { arrayBufferToBase64, formatBytes, formatCompactTokens } from '../format';
import { REASONING_TIERS } from '../types';
import type {
  ApprovalDecision,
  ApprovalRequest,
  ComposerContext,
  ContextUsage,
  DraftImage,
  FileReference,
  MessageRecord,
  ModelInfo,
  PendingInstructionItem,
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
  IconImage,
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

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const MOCK_SCENARIOS = [
  { key: 'reply', label: '默认回复' },
  { key: 'search', label: '联网搜索' },
  { key: 'artifact', label: '文件改动与撤销' },
  { key: 'slow', label: '慢响应（测取消/忙碌）' },
  { key: 'failure', label: '模拟失败' },
];

async function filesToDraftImages(files: File[]): Promise<{ valid: DraftImage[]; error?: string }> {
  const valid: DraftImage[] = [];
  let error: string | undefined;
  for (const file of files) {
    const mediaType = file.type || '';
    if (!ALLOWED_IMAGE_TYPES.has(mediaType)) {
      error = `不支持的图片格式（${mediaType || file.name}），仅支持 PNG、JPEG、WebP 和 GIF。`;
      continue;
    }
    const buf = await file.arrayBuffer();
    const dataBase64 = arrayBufferToBase64(buf);
    valid.push({
      localId: `att-${crypto.randomUUID().slice(0, 8)}`,
      mediaType,
      dataBase64,
      sizeBytes: buf.byteLength,
      filename: file.name || '粘贴截图.png',
      previewUrl: `data:${mediaType};base64,${dataBase64}`,
    });
  }
  return { valid, error };
}

interface ComposerProps {
  mode: string;
  canSend: boolean;
  isRunning: boolean;
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  models: ModelInfo[];
  activeModelId: string | null;
  reasoningOverride: ReasoningTier;
  usage?: ContextUsage;
  messages: MessageRecord[];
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
  onSelectProject: (projectId: string | null) => void;
  onPickNewProject: () => void;
  onSelectModel: (modelId: string) => void;
  onSelectReasoning: (tier: ReasoningTier) => void;
  onOpenSettings: () => void;
  onSend: (scenario?: string) => void;
  onCancel: () => void;
  onWarn: (message: string) => void;
  onCancelRetry?: () => void;
}

export function Composer({
  mode,
  canSend,
  isRunning,
  projects,
  activeProject,
  models,
  activeModelId,
  reasoningOverride,
  usage,
  messages,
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
  onSelectProject,
  onPickNewProject,
  onSelectModel,
  onSelectReasoning,
  onOpenSettings,
  onSend,
  onCancel,
  onWarn,
  onCancelRetry,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const menuWrapRef = useRef<HTMLDivElement>(null);

  const [openMenu, setOpenMenu] = useState<'project' | 'tools' | 'permission' | 'model' | 'reasoning' | null>(null);
  const [modelSearch, setModelSearch] = useState('');
  const [scenario, setScenario] = useState('reply');

  // 目标编辑与文件引用弹窗状态
  const [goalDialogOpen, setGoalDialogOpen] = useState(false);
  const [goalDraft, setGoalDraft] = useState('');
  const [refPickerOpen, setRefPickerOpen] = useState(false);
  const [refDir, setRefDir] = useState('');
  const [refEntries, setRefEntries] = useState<ProjectDirEntry[]>([]);
  const [refLoading, setRefLoading] = useState(false);
  const [refError, setRefError] = useState('');

  // 待发指令队列行内编辑状态
  const [editingPendingId, setEditingPendingId] = useState<string | null>(null);
  const [editingPendingText, setEditingPendingText] = useState('');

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

  const openReferencePicker = useCallback(() => {
    if (!activeProject) {
      onWarn('请先在输入框左上角选择一个本地项目目录，再添加文件或文件夹引用。');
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

  const toggleReference = (entry: ProjectDirEntry) => {
    const fullPath = refDir ? `${refDir}/${entry.name}` : entry.name;
    const exists = composerContext.references.some((r) => r.path === fullPath);
    const nextRefs: FileReference[] = exists
      ? composerContext.references.filter((r) => r.path !== fullPath)
      : [...composerContext.references, { path: fullPath, name: entry.name, kind: entry.kind }];
    onComposerContextChange({ ...composerContext, references: nextRefs });
  };

  const activeModel = models.find((m) => m.id === activeModelId) || null;
  const availableReasoningTiers = useMemo(() => {
    const allowed = activeModel?.reasoningLevels;
    if (!allowed || allowed.length === 0) return REASONING_TIERS;
    const set = new Set(allowed);
    return REASONING_TIERS.filter((t) => t.value === '' || set.has(t.value));
  }, [activeModel]);
  const effectiveReasoning = reasoningOverride || (activeModel?.reasoningEffort as ReasoningTier) || '';
  const reasoningLabel = REASONING_TIERS.find((t) => t.value === effectiveReasoning)?.label || '默认';
  const hasContent = Boolean(draftText.trim() || draftImages.length ||
    composerContext.references.length || composerContext.goal.trim() || composerContext.quote?.trim());

  const filteredModels = useMemo(() => {
    const kw = modelSearch.trim().toLowerCase();
    if (!kw) return models;
    return models.filter((m) => m.name.toLowerCase().includes(kw) || m.id.toLowerCase().includes(kw));
  }, [modelSearch, models]);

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

  const handleFileInput = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const list = Array.from(e.target.files || []);
    e.target.value = '';
    if (list.length === 0) return;
    const { valid, error } = await filesToDraftImages(list);
    if (error) onWarn(error);
    if (valid.length > 0) onAddImages(valid);
  };

  const triggerSend = () => {
    if (!canSend || !hasContent) return;
    onSend(mode === 'mock' ? scenario : undefined);
  };

  const sendHint =
    uiPrefs.sendKey === 'mod-enter' ? '⌘+Enter 发送，Enter 换行' : 'Enter 发送，Shift+Enter 换行';

  const hasContextChips =
    retryReady || composerContext.planOnly || Boolean(composerContext.goal.trim()) || composerContext.references.length > 0;

  return (
    <div className="composer-dock" ref={menuWrapRef}>
      {/* 安全审批模式下的交互式权限申请卡片 */}
      {pendingApproval && activeTaskId && (
        <div className="approval-card" role="alertdialog" aria-label="权限申请">
          <div className="approval-card-head">
            <span className="approval-title">
              <IconShieldAlert className="ico" />
              <strong>请求{pendingApproval.action}</strong>
            </span>
            <span className="approval-tool-tag">{pendingApproval.tool}</span>
          </div>
          <div className="approval-target">{pendingApproval.target}</div>
          {pendingApproval.detail && <div className="approval-detail">{pendingApproval.detail}</div>}
          <div className="approval-actions">
            <button
              type="button"
              className="btn-ghost sm"
              onClick={() => onResolveApproval(activeTaskId, pendingApproval.id, 'deny')}
            >
              拒绝
            </button>
            <button
              type="button"
              className="btn-outline sm"
              onClick={() => onResolveApproval(activeTaskId, pendingApproval.id, 'allow_once')}
            >
              允许本次
            </button>
            <button
              type="button"
              className="btn-primary sm"
              onClick={() => onResolveApproval(activeTaskId, pendingApproval.id, 'allow_category')}
            >
              本会话允许同类
            </button>
          </div>
        </div>
      )}

      {/* 待处理补充指令排队栏 */}
      {pendingInstructions.length > 0 && (
        <div className="pending-queue">
          <div className="pending-queue-head">
            <span>待处理指令（{pendingInstructions.length}）</span>
            <small>当前任务完成后自动按序发送</small>
          </div>
          {pendingInstructions.map((item, idx) => {
            const editing = editingPendingId === item.id;
            return (
              <div key={item.id} className="pending-item">
                <span className="pending-idx">{idx + 1}</span>
                {editing ? (
                  <form
                    className="pending-edit-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const next = editingPendingText.trim();
                      if (next) onUpdatePending(item.id, next);
                      setEditingPendingId(null);
                    }}
                  >
                    <input
                      type="text"
                      autoFocus
                      value={editingPendingText}
                      onChange={(e) => setEditingPendingText(e.target.value)}
                    />
                    <button type="submit" className="btn-primary sm">
                      保存
                    </button>
                    <button type="button" className="btn-ghost sm" onClick={() => setEditingPendingId(null)}>
                      取消
                    </button>
                  </form>
                ) : (
                  <>
                    <span className="pending-text">
                      {item.text || `（${item.images.length} 张图片）`}
                    </span>
                    <div className="pending-actions">
                      <button
                        type="button"
                        className="icon-btn sm"
                        title="编辑该补充指令"
                        onClick={() => {
                          setEditingPendingId(item.id);
                          setEditingPendingText(item.text);
                        }}
                      >
                        <IconEdit className="ico sm" />
                      </button>
                      <button
                        type="button"
                        className="icon-btn sm"
                        title="移出队列"
                        onClick={() => onUpdatePending(item.id)}
                      >
                        <IconClose className="ico sm" />
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="composer-card">
        {/* 顶行：项目切换胶囊 + mock 场景选择 */}
        <div className="composer-top">
          <div className="dropdown-anchor">
            <button
              type="button"
              className={`composer-pill ${activeProject ? 'bound' : ''}`}
              onClick={() => setOpenMenu((m) => (m === 'project' ? null : 'project'))}
              title={activeProject?.path || '使用行舟本地工作区，点击切换项目'}
            >
              {activeProject ? <IconFolder /> : <IconChat />}
              <span>{activeProject?.name ?? (mode === 'mock' ? '选择项目' : '本地工作区')}</span>
              <IconChevronDown className="ico chevron" />
            </button>

            {openMenu === 'project' && (
              <div className="popover-card menu-popover up-left">
                <button
                  type="button"
                  className={`menu-row ${!activeProject ? 'chosen' : ''}`}
                  onClick={() => {
                    onSelectProject(null);
                    setOpenMenu(null);
                  }}
                >
                  <span>使用本地工作区（无项目）</span>
                </button>
                {projects.length > 0 && <div className="menu-divider" />}
                {projects.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`menu-row ${activeProject?.id === p.id ? 'chosen' : ''}`}
                    onClick={() => {
                      onSelectProject(p.id);
                      setOpenMenu(null);
                    }}
                  >
                    <div className="menu-row-main">
                      <span>{p.name}</span>
                      <small>{p.path}</small>
                    </div>
                  </button>
                ))}
                <div className="menu-divider" />
                <button
                  type="button"
                  className="menu-row accent"
                  onClick={() => {
                    setOpenMenu(null);
                    onPickNewProject();
                  }}
                >
                  <IconFolder />
                  <span>选择本地项目文件夹…</span>
                </button>
              </div>
            )}
          </div>

          {mode === 'mock' && (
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
          )}
        </div>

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
                  onClick={() => onComposerContextChange({ ...composerContext, planOnly: false })}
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
        <textarea
          ref={textareaRef}
          className="composer-textarea"
          rows={1}
          value={draftText}
          placeholder={
            isRunning
              ? `任务执行中，输入补充指令将自动排队…（${sendHint}）`
              : `输入消息，可直接 ⌘V 粘贴截图…（${sendHint}）`
          }
          onChange={(e) => onDraftTextChange(e.target.value)}
          onPaste={(e) => void handlePaste(e)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
            const wantsSend =
              uiPrefs.sendKey === 'mod-enter' ? e.metaKey || e.ctrlKey : !e.shiftKey && !e.metaKey && !e.ctrlKey;
            if (wantsSend) {
              e.preventDefault();
              triggerSend();
            }
          }}
        />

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
                  <div className="menu-divider" />
                  <button
                    type="button"
                    className={`menu-row ${composerContext.planOnly ? 'chosen' : ''}`}
                    onClick={() => {
                      onComposerContextChange({ ...composerContext, planOnly: !composerContext.planOnly });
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

            {/* 权限模式胶囊：安全审批 / 允许完全访问 */}
            <div className="dropdown-anchor">
              <button
                type="button"
                className={`permission-pill ${uiPrefs.fullAccess ? 'full-access' : ''}`}
                onClick={() => setOpenMenu((m) => (m === 'permission' ? null : 'permission'))}
                title={
                  uiPrefs.fullAccess
                    ? '当前为允许完全访问模式（无审批直接执行）'
                    : '当前为安全审批模式（写文件/跑命令/项目外访问需确认）'
                }
              >
                {uiPrefs.fullAccess ? <IconShieldAlert className="ico sm" /> : <IconShield className="ico sm" />}
                <span>{uiPrefs.fullAccess ? '允许完全访问' : '安全审批'}</span>
                <IconChevronDown className="ico chevron" />
              </button>

              {openMenu === 'permission' && (
                <div className="popover-card permission-popover up-left">
                  <p className="permission-desc">
                    {uiPrefs.fullAccess
                      ? '当前权限为允许完全访问，请注意数据安全，建议执行可信任的任务。'
                      : '当前为安全审批模式，写文件、执行命令及访问项目外路径前会先请求你的同意。'}
                  </p>
                  <div className="menu-divider" />
                  <label className="permission-switch-row">
                    <span>允许完全访问</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={uiPrefs.fullAccess}
                      className={`mac-switch ${uiPrefs.fullAccess ? 'on' : ''}`}
                      onClick={() => onSetFullAccess(!uiPrefs.fullAccess)}
                    >
                      <span />
                    </button>
                  </label>
                </div>
              )}
            </div>

            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              multiple
              hidden
              onChange={(e) => void handleFileInput(e)}
            />
            <button
              type="button"
              className="composer-ghost-btn"
              onClick={() => fileInputRef.current?.click()}
              title="选择本地图片（最多 4 张，单张 ≤ 3 MiB）"
            >
              <IconImage />
              <span>图片</span>
            </button>
          </div>

          <div className="composer-foot-right">
            {/* 可搜索模型选择器 */}
            <div className="dropdown-anchor composer-model-anchor">
              <button
                type="button"
                className="composer-ghost-btn"
                onClick={() => setOpenMenu((m) => (m === 'model' ? null : 'model'))}
              >
                <span className="truncate-label">
                  {activeModel ? `${activeModel.name}${activeModel.supportsImage ? '' : '（纯文本）'}` : '未配置模型'}
                </span>
                <IconChevronDown className="ico chevron" />
              </button>

              {openMenu === 'model' && (
                <div className="popover-card menu-popover up-right wide">
                  {models.length > 4 && (
                    <label className="popover-search">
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
                  <div className="popover-scroll-list">
                    {filteredModels.length === 0 ? (
                      <div className="popover-empty">没有可用模型，请在设置中配置提供商</div>
                    ) : (
                      filteredModels.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          className={`menu-row ${m.id === activeModelId ? 'chosen' : ''}`}
                          onClick={() => {
                            onSelectModel(m.id);
                            setOpenMenu(null);
                          }}
                        >
                          <div className="menu-row-main">
                            <span>{m.name}</span>
                            <small>
                              {m.supportsImage ? '支持视觉' : '纯文本'}
                              {m.contextWindow ? ` · ${formatCompactTokens(m.contextWindow)}` : ''}
                            </small>
                          </div>
                        </button>
                      ))
                    )}
                  </div>
                  <div className="menu-divider" />
                  <button
                    type="button"
                    className="menu-row accent"
                    onClick={() => {
                      setOpenMenu(null);
                      onOpenSettings();
                    }}
                  >
                    <IconSettings />
                    <span>管理模型与提供商…</span>
                  </button>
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
                        <small>{tier.desc}</small>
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
              messages={messages}
              draftText={draftText}
              draftImages={draftImages}
              placement="up-right"
            />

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
            ) : (
              <button type="button" className="send-btn" disabled={!canSend || !hasContent} onClick={triggerSend}>
                <IconSend />
                <span>发送</span>
              </button>
            )}
          </div>
        </div>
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
