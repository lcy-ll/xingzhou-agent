/** Bot 工作台：顶栏、多对话切换条、完整流式对话区（user/assistant/tool/work_result/system）与右侧 6 标签面板。 */

import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from 'react';
import { MarkdownView } from '../../components/MarkdownView';
import {
  IconArchive,
  IconChat,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconCompass,
  IconCopy,
  IconEdit,
  IconEye,
  IconEyeOff,
  IconFile,
  IconFolder,
  IconFolderOpen,
  IconImage,
  IconPlus,
  IconRefresh,
  IconSend,
  IconSettings,
  IconShield,
  IconShieldAlert,
  IconSidebar,
  IconStop,
  IconTerminal,
  IconTrash,
} from '../../components/Icons';
import { filesToDraftImages } from '../../draftImages';
import { formatBytes, plainExcerpt } from '../../format';
import { TurnNav, type TurnMarker } from '../../components/TurnNav';
import type { DraftImage, ModelInfo } from '../../types';
import type { GroupInfo } from '../group-chat/types';
import {
  addAlwaysAllowTool,
  canAlwaysAllowTool,
  readAlwaysAllowTools,
  removeAlwaysAllowTool,
} from './approvalAlways';
import { BotAvatarBadge } from './BotAvatarBadge';
import { deriveChatTitle, shouldAutoTitleChat } from './chatTitle';
import './botImages.css';
import './botWorkbench.css';
import {
  BOT_CHAT_MODES,
  botChatModeLabel,
  botChatModeOption,
  GRANT_LEVEL_LABELS,
  normalizeBotChatMode,
  type BotChatImageMeta,
  type BotChatMode,
  type BotChatRecord,
  type BotFileEntry,
  type BotMemoryRecord,
  type BotRecord,
  type BotRightTab,
  type BotStreamEvent,
  type BotUpdateInput,
  type BotWorkRecord,
  type ChatCancelResult,
  type ChatHistoryResult,
  type ChatSendResult,
  type RoutineRecord,
  type ThreadEntry,
} from './types';

/** 模型来源分组色调：CLI 引擎、本机本地模型、云端模型、Gemini.app。 */
type ModelGroupTone = 'cli' | 'local' | 'cloud' | 'gemini';

/** 模型选择弹层中的来源分组。 */
interface ModelGroup {
  title: string;
  icon: string;
  tone: ModelGroupTone;
  models: ModelInfo[];
}

interface Props {
  bot: BotRecord;
  initialTab?: BotRightTab;
  initialChatId?: string;
  /** 事件驱动：该 Bot 最早一个待审批对话，切换/打开 Bot 时优先定位到它。 */
  pendingApprovalChat?: string;
  /** 该 Bot 所有有待审批的对话 ID，用于提示「其他对话有等待审批」。 */
  pendingApprovalChatIds?: string[];
  listChats: (botId: string) => Promise<BotChatRecord[]>;
  createChat: (botId: string, title: string) => Promise<BotChatRecord>;
  /** 切换当前对话使用的模型（空字符串恢复跟随 Bot 默认模型）。 */
  setChatModel?: (botId: string, chatId: string, modelId: string) => Promise<BotChatRecord>;
  /** 引擎可用模型列表，用于 Bot 输入区的模型切换菜单。 */
  models?: ModelInfo[];
  renameChat?: (botId: string, chatId: string, title: string) => Promise<BotChatRecord>;
  setChatArchived?: (botId: string, chatId: string, archived: boolean) => Promise<BotChatRecord>;
  deleteChat?: (botId: string, chatId: string) => Promise<void>;
  onActiveChatChange?: (chatId: string) => void;
  listFiles?: (botId: string, dir?: string) => Promise<BotFileEntry[]>;
  readFile?: (botId: string, path: string) => Promise<string>;
  listWork: (botId: string) => Promise<BotWorkRecord[]>;
  getChatHistory: (botId: string, chatId?: string, afterSeq?: number) => Promise<ChatHistoryResult>;
  sendChat: (botId: string, chatId: string, text: string, images?: DraftImage[]) => Promise<ChatSendResult>;
  loadImage?: (botId: string, chatId: string, imageId: string) => Promise<string | null>;
  cancelChat: (botId: string, chatId: string) => Promise<ChatCancelResult>;
  resolveApproval: (botId: string, approvalId: string, decision: 'allow' | 'deny') => Promise<unknown>;
  subscribeBotEvents: (listener: (ev: BotStreamEvent) => void) => () => void;
  listMemory: (botId: string) => Promise<BotMemoryRecord[]>;
  addMemory: (botId: string, text: string, kind?: BotMemoryRecord['kind']) => Promise<BotMemoryRecord>;
  deleteMemory: (id: string) => Promise<void>;
  routines?: RoutineRecord[];
  onRunRoutine?: (id: string) => Promise<unknown>;
  onToggleRoutine?: (routine: RoutineRecord) => Promise<unknown>;
  onOpenRoutinesPage?: () => void;
  groups?: GroupInfo[];
  onOpenGroup?: (groupId: string) => void;
  onOpenWorkSession?: (sessionId: string) => void;
  onUpdateBot: (input: BotUpdateInput) => Promise<BotRecord>;
  onDeleteBot: (id: string) => Promise<void>;
  onEditBot: (botId: string) => void;
  onDeleted: () => void;
}

const RIGHT_TABS: { id: BotRightTab; label: string }[] = [
  { id: 'work', label: '任务' },
  { id: 'memory', label: '记忆' },
  { id: 'files', label: '文件' },
  { id: 'routines', label: '定时任务' },
  { id: 'channels', label: '渠道' },
  { id: 'settings', label: '设置' },
];

const BOT_SIDE_WIDTH_KEY = 'xingzhou.ui.botSideWidth';
const DEFAULT_BOT_SIDE_WIDTH = 360;
const MIN_BOT_SIDE_WIDTH = 280;
const MAX_BOT_SIDE_WIDTH = 680;

/** 读取 Bot 右侧面板宽度并限制在允许范围。 */
function readBotSideWidth(): number {
  try {
    const raw = Number(window.localStorage.getItem(BOT_SIDE_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= MIN_BOT_SIDE_WIDTH && raw <= MAX_BOT_SIDE_WIDTH) return raw;
  } catch {
    // 忽略受限存储错误
  }
  return DEFAULT_BOT_SIDE_WIDTH;
}

/** 将 Bot 右侧面板宽度取整持久化。 */
function writeBotSideWidth(width: number) {
  try {
    window.localStorage.setItem(BOT_SIDE_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // 忽略受限存储错误
  }
}

const MEMORY_KIND_OPTIONS: { value: BotMemoryRecord['kind']; label: string }[] = [
  { value: 'fact', label: '事实' },
  { value: 'preference', label: '偏好' },
  { value: 'correction', label: '纠正' },
];

/** Bot 对话权限模式：顺序与快捷键编号一致，样式对齐权限模式弹层。 */
function botPermIcon(mode: BotChatMode) {
  if (mode === 'read') return <IconCompass className="ico sm" />;
  if (mode === 'workspace') return <IconEdit className="ico sm" />;
  if (mode === 'full') return <IconShieldAlert className="ico sm" />;
  return <IconShield className="ico sm" />;
}

/** 审批与授权过程记录：这些系统条目默认聚合折叠，避免每个操作都刷满对话区。 */
function isProcessNotice(entry: ThreadEntry): boolean {
  if (entry.kind !== 'system') return false;
  const p = entry.payload || {};
  if (p.error) return false;
  if (p.autoApproved || p.approvalRequired || p.approvalResolved || p.approvalBlocked) return true;
  const text = String(p.text || '');
  return /^(已按 Bot 授权自动批准|已按定时任务额外可读文件夹自动批准|等待人工审批|人工已允许本次|人工已拒绝|审批已取消|审批超时未处理|已按当前权限拦截|已拦截并升级审批)/.test(text);
}

function isUnresolvedPendingApproval(entry: ThreadEntry, resolvedIds: Set<string>): boolean {
  const p = entry.payload || {};
  return Boolean(
    p.approvalRequired &&
      p.status === 'pending' &&
      typeof p.approvalId === 'string' &&
      p.approvalId &&
      !resolvedIds.has(p.approvalId),
  );
}

/** 同一 approvalId 的「等待审批」与「已处理」只保留结果条目，避免展开后成对重复。 */
function collapseApprovalPairs(items: ThreadEntry[]): ThreadEntry[] {
  const resolvedIds = new Set<string>();
  for (const entry of items) {
    const p = entry.payload || {};
    if (p.approvalResolved && typeof p.approvalId === 'string' && p.approvalId) resolvedIds.add(p.approvalId);
  }
  return items.filter((entry) => {
    const p = entry.payload || {};
    return !(p.approvalRequired && typeof p.approvalId === 'string' && p.approvalId && resolvedIds.has(p.approvalId));
  });
}

function summarizeApprovalNotices(items: ThreadEntry[]) {
  let allowed = 0;
  let auto = 0;
  let blocked = 0;
  let other = 0;
  for (const entry of items) {
    const p = entry.payload || {};
    if (p.autoApproved) auto += 1;
    else if (p.approvalResolved && (p.allowed || p.status === 'allowed')) allowed += 1;
    else if (p.approvalBlocked || (p.approvalResolved && (p.status === 'denied' || p.status === 'timeout'))) blocked += 1;
    else other += 1;
  }
  const parts: string[] = [];
  if (allowed > 0) parts.push(`已允许 ${allowed}`);
  if (auto > 0) parts.push(`自动放行 ${auto}`);
  if (blocked > 0) parts.push(`已拦截 ${blocked}`);
  if (other > 0) parts.push(`其他 ${other}`);
  return { allowed, auto, blocked, other, brief: parts.join(' · ') };
}

const MEMORY_KIND_LABEL: Record<string, string> = {
  fact: '事实',
  preference: '偏好',
  correction: '纠正',
  work_summary: '工作摘要',
};

function workStatusLabel(status: string): string {
  switch (status) {
    case 'running':
      return '运行中';
    case 'done':
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '已取消';
    default:
      return status || '未知';
  }
}

const MAX_BOT_IMAGES = 4;
const BOT_SHOW_PROCESS_KEY = 'xingzhou.bots.showProcess';

/** 读取「显示执行过程与审批记录」开关（默认显示，用户可关闭并记住选择）。 */
function readShowProcess(): boolean {
  try {
    return window.localStorage.getItem(BOT_SHOW_PROCESS_KEY) !== '0';
  } catch {
    return true;
  }
}

// Bot 历史对话中的用户图片缩略图：按需通过 bot.chat.image 读取，点击可放大查看。
function BotImageThumb({
  botId,
  chatId,
  meta,
  loadImage,
}: {
  botId: string;
  chatId: string;
  meta: BotChatImageMeta;
  loadImage?: (botId: string, chatId: string, imageId: string) => Promise<string | null>;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(false);
  useEffect(() => {
    let alive = true;
    if (!loadImage || !chatId) {
      setFailed(true);
      return () => {
        alive = false;
      };
    }
    void loadImage(botId, chatId, meta.id).then((url) => {
      if (!alive) return;
      if (url) setSrc(url);
      else setFailed(true);
    });
    return () => {
      alive = false;
    };
  }, [botId, chatId, meta.id, loadImage]);
  if (failed) return <span className="bot-image-failed">图片不可用</span>;
  if (!src) return <span className="bot-image-loading" aria-hidden="true" />;
  return (
    <>
      <button type="button" className="bot-image-thumb" onClick={() => setZoom(true)} title="点击放大">
        <img src={src} alt="图片附件" />
      </button>
      {zoom && (
        <div className="bot-image-lightbox" role="dialog" aria-label="查看图片" onClick={() => setZoom(false)}>
          <img src={src} alt="图片附件" />
        </div>
      )}
    </>
  );
}

interface PendingApprovalView {
  approvalId: string;
  tool: string;
  action: string;
  target: string;
  reason: string;
}

// 从历史条目中恢复仍处于 pending 的审批：切换对话或重新加载后审批条依然可操作。
function pendingApprovalFromEntries(entries: ThreadEntry[]): PendingApprovalView | null {
  const list = Array.isArray(entries) ? entries : [];
  const resolved = new Set<string>();
  for (const e of list) {
    if (e.kind !== 'system') continue;
    const p = e.payload || {};
    if (p.approvalResolved === true) {
      const id = String(p.approvalId || '');
      if (id) resolved.add(id);
    }
  }
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const e = list[i];
    if (e.kind !== 'system') continue;
    const p = e.payload || {};
    const id = String(p.approvalId || '');
    if (!id || resolved.has(id)) continue;
    if (p.approvalRequired === true && p.status === 'pending') {
      return {
        approvalId: id,
        tool: String(p.tool || '工具'),
        action: String(p.action || ''),
        target: String(p.target || ''),
        reason: String(p.reason || ''),
      };
    }
  }
  return null;
}

function formatEntryClock(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 将工具名映射为简洁的中文动作短语，供对话内工具活动行使用。 */
function botToolActionLabel(name: string): string {
  const lower = name.trim().toLowerCase();
  if (['read_file', 'list_dir', 'read_image', 'preview_screenshot'].includes(lower)) return '读取了';
  if (['grep_search', 'find_files', 'explore_codebase', 'web_search'].includes(lower)) return '搜索了';
  if (['write_file', 'edit_file', 'apply_patch'].includes(lower)) return '修改了';
  if (lower === 'run_command') return '执行了';
  if (['git_status', 'git_diff'].includes(lower)) return '查看了';
  return `调用了 ${name || '工具'}`;
}

/** 工具执行中的动作短语（正在读取 / 正在执行 / 正在调用 xxx）。 */
function botToolRunningLabel(name: string): string {
  const lower = name.trim().toLowerCase();
  if (['read_file', 'list_dir', 'read_image', 'preview_screenshot'].includes(lower)) return '正在读取';
  if (['grep_search', 'find_files', 'explore_codebase', 'web_search'].includes(lower)) return '正在搜索';
  if (['write_file', 'edit_file', 'apply_patch'].includes(lower)) return '正在修改';
  if (lower === 'run_command') return '正在执行';
  if (['git_status', 'git_diff'].includes(lower)) return '正在查看';
  return `正在调用 ${name || '工具'}`;
}

/** 从 Bot 对话记录中提取每轮提问与最后一条回复摘要，用于左侧轮次导航条。 */
function extractBotTurnMarkers(entries: ThreadEntry[]): TurnMarker[] {
  const visible = entries.filter((entry) => entry.kind !== 'tool');
  const markers: TurnMarker[] = [];
  for (let i = 0; i < visible.length; i += 1) {
    const entry = visible[i];
    if (entry.kind !== 'user') continue;
    const p = entry.payload || {};
    const text = typeof p.text === 'string' ? p.text.trim() : '';
    const imageCount = Array.isArray(p.images) ? p.images.length : 0;
    const question = plainExcerpt(text || (imageCount > 0 ? `[${imageCount} 张图片]` : ''), 60) || '（空消息）';
    let answer = '';
    for (let j = i + 1; j < visible.length; j += 1) {
      if (visible[j].kind === 'user') break;
      if (visible[j].kind !== 'assistant') continue;
      const reply = visible[j].payload || {};
      const replyText = typeof reply.text === 'string' ? reply.text.trim() : '';
      if (replyText) answer = plainExcerpt(replyText, 76);
    }
    markers.push({ id: String(entry.seq), index: markers.length + 1, question, answer });
  }
  return markers;
}

/** 将 ISO 时间格式化为简短的相对时间（刚刚 / N 分钟前 / N 小时前 / N 天前）。 */
function formatRelativeShort(iso?: string): string {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '';
  const diff = Date.now() - t;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const d = new Date(t);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

export function BotWorkspaceView({
  bot,
  initialTab = 'work',
  initialChatId,
  pendingApprovalChat,
  pendingApprovalChatIds = [],
  listChats,
  createChat,
  setChatModel,
  models = [],
  renameChat,
  setChatArchived,
  deleteChat,
  onActiveChatChange,
  listFiles,
  readFile,
  listWork,
  getChatHistory,
  sendChat,
  loadImage,
  cancelChat,
  resolveApproval,
  subscribeBotEvents,
  listMemory,
  addMemory,
  deleteMemory,
  routines = [],
  onRunRoutine,
  onToggleRoutine,
  onOpenRoutinesPage,
  groups = [],
  onOpenGroup,
  onOpenWorkSession,
  onUpdateBot,
  onDeleteBot,
  onEditBot,
  onDeleted,
}: Props) {
  const [sideOpen, setSideOpen] = useState(true);
  const [sideWidth, setSideWidth] = useState<number>(readBotSideWidth);
  const [tab, setTab] = useState<BotRightTab>(initialTab);
  const [chats, setChats] = useState<BotChatRecord[]>([]);
  const [activeChatId, setActiveChatId] = useState<string>(bot.defaultChatId || '');
  const [allChatsOpen, setAllChatsOpen] = useState(false);
  const [chatMenu, setChatMenu] = useState<{ chat: BotChatRecord; x: number; y: number } | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ id: string; value: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<BotChatRecord | null>(null);
  const [menuError, setMenuError] = useState('');
  const [entries, setEntries] = useState<ThreadEntry[]>([]);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [showProcess, setShowProcess] = useState<boolean>(readShowProcess);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyTick, setHistoryTick] = useState(0);
  const [running, setRunning] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [liveTool, setLiveTool] = useState<{ name: string; status: string; detail?: string } | null>(null);
  const [chatError, setChatError] = useState('');
  const [approvalRequest, setApprovalRequest] = useState<PendingApprovalView | null>(null);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [dismissedApprovalId, setDismissedApprovalId] = useState<string | null>(null);
  const [alwaysAllowTools, setAlwaysAllowTools] = useState<string[]>(() => readAlwaysAllowTools(bot.id));
  const [savingChatLevel, setSavingChatLevel] = useState(false);
  const [chatLevelNotice, setChatLevelNotice] = useState('');
  const [permMenuOpen, setPermMenuOpen] = useState(false);
  const [permPos, setPermPos] = useState<{ left: number; bottom: number } | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [modelGroupTitle, setModelGroupTitle] = useState('');
  const [modelPos, setModelPos] = useState<{ left: number; bottom: number; width: number } | null>(null);
  const [modelSaving, setModelSaving] = useState(false);
  const modelAnchorRef = useRef<HTMLDivElement | null>(null);
  const [permError, setPermError] = useState('');
  const permAnchorRef = useRef<HTMLDivElement | null>(null);
  const [draft, setDraft] = useState('');
  const [draftImages, setDraftImages] = useState<DraftImage[]>([]);
  const [sending, setSending] = useState(false);
  const [works, setWorks] = useState<BotWorkRecord[]>([]);
  const [selectedWorkId, setSelectedWorkId] = useState<string | null>(null);
  const [worksRefreshing, setWorksRefreshing] = useState(false);
  const [memories, setMemories] = useState<BotMemoryRecord[]>([]);
  const [memInput, setMemInput] = useState('');
  const [memKind, setMemKind] = useState<BotMemoryRecord['kind']>('fact');
  const [memoryNotice, setMemoryNotice] = useState('');
  const [roleDraft, setRoleDraft] = useState(bot.roleMd || '');
  const [roleDirty, setRoleDirty] = useState(false);
  const [savingRole, setSavingRole] = useState(false);
  const [fileCache, setFileCache] = useState<Record<string, BotFileEntry[] | undefined>>({});
  const [fileLoading, setFileLoading] = useState<Record<string, boolean>>({});
  const [fileExpanded, setFileExpanded] = useState<Set<string>>(new Set());
  const [filePreview, setFilePreview] = useState<{ path: string; loading: boolean; content: string; error: string } | null>(null);
  const [fileError, setFileError] = useState('');
  const [routineNotice, setRoutineNotice] = useState('');
  const [copiedNotice, setCopiedNotice] = useState('');
  const [settingsNotice, setSettingsNotice] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const runningSinceRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);
  const allChatsRef = useRef<HTMLDivElement>(null);
  const chatMenuRef = useRef<HTMLDivElement>(null);
  const streamBufRef = useRef('');
  const streamTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const activeChats = useMemo(() => chats.filter((c) => !c.archived), [chats]);
  const turnMarkers = useMemo(() => extractBotTurnMarkers(entries), [entries]);
  const archivedChats = useMemo(() => chats.filter((c) => c.archived), [chats]);
  const botRoutines = useMemo(
    () => routines.filter((r) => r.target?.botId === bot.id),
    [routines, bot.id],
  );
  const botGroups = useMemo(
    () => groups.filter((g) => Array.isArray(g.members) && g.members.some((m) => m.botId === bot.id)),
    [groups, bot.id],
  );

  // 打开「全部对话」或对话右键菜单后，点击外部或按 Esc 关闭浮层。
  useEffect(() => {
    if (!allChatsOpen && !chatMenu) return;
    const onDown = (e: MouseEvent) => {
      if (allChatsOpen && allChatsRef.current && !allChatsRef.current.contains(e.target as Node)) {
        setAllChatsOpen(false);
      }
      if (chatMenu && chatMenuRef.current && !chatMenuRef.current.contains(e.target as Node)) {
        setChatMenu(null);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAllChatsOpen(false);
        setChatMenu(null);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onEsc);
    };
  }, [allChatsOpen, chatMenu]);

  // 复制文本到剪贴板并显示短时提示；多次复制时重置计时器，卸载时统一清理。
  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedNotice(`已复制${label}`);
    } catch {
      setCopiedNotice(`复制${label}失败`);
    }
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedNotice('');
    }, 1800);
  };

  // 流式增量按 60ms 合并刷新，减少长回复时整段 Markdown 重解析次数。
  const flushStreamBuffer = () => {
    streamTimerRef.current = null;
    const chunk = streamBufRef.current;
    streamBufRef.current = '';
    if (chunk) setStreamingText((prev) => prev + chunk);
  };
  const appendStreamChunk = (chunk: string) => {
    if (!chunk) return;
    streamBufRef.current += chunk;
    if (streamTimerRef.current === null) {
      streamTimerRef.current = window.setTimeout(flushStreamBuffer, 60);
    }
  };
  const clearStreamBuffer = () => {
    streamBufRef.current = '';
    if (streamTimerRef.current !== null) {
      window.clearTimeout(streamTimerRef.current);
      streamTimerRef.current = null;
    }
  };

  useEffect(
    () => () => {
      if (streamTimerRef.current !== null) window.clearTimeout(streamTimerRef.current);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  // 切换对话：同步父级当前视图，让侧栏高亮与工作台保持一致。
  const selectChat = (chatId: string) => {
    setActiveChatId(chatId);
    setDraftImages([]);
    setAllChatsOpen(false);
    setChatMenu(null);
    onActiveChatChange?.(chatId);
  };

  // 拖拽调整右侧面板宽度（范围 280–680），松手后持久化。
  const startSideResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sideWidth;
    let latest = startW;
    const onMove = (ev: PointerEvent) => {
      latest = Math.min(MAX_BOT_SIDE_WIDTH, Math.max(MIN_BOT_SIDE_WIDTH, startW - (ev.clientX - startX)));
      setSideWidth(latest);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      writeBotSideWidth(latest);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  // 侧栏子入口切换（主对话 / 设置与授权）时同步右侧面板标签。
  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  // 侧栏切换对话时同步当前对话；同一 Bot 内由外部 chatId 驱动。
  useEffect(() => {
    if (initialChatId) setActiveChatId(initialChatId);
  }, [initialChatId, bot.id]);

  // 切换 Bot 时拉取聊天 / 工作 / 记忆列表并重置默认对话；有待审批对话时优先定位到它。
  useEffect(() => {
    let alive = true;
    setActiveChatId(initialChatId || pendingApprovalChat || bot.defaultChatId || '');
    setChats([]);
    setEntries([]);
    setRunning(false);
    setSelectedWorkId(null);
    setWorks([]);
    setChatError('');
    setMemoryNotice('');
    setDraftImages([]);
    setSettingsNotice('');
    setConfirmDelete(false);
    setApprovalRequest(null);
    clearStreamBuffer();
    setStreamingText('');
    setLiveTool(null);
    setAllChatsOpen(false);
    setChatMenu(null);
    setRenameTarget(null);
    setDeleteTarget(null);
    setMenuError('');
    setRoleDraft(bot.roleMd || '');
    setRoleDirty(false);
    setFileCache({});
    setFileExpanded(new Set());
    setFilePreview(null);
    setFileError('');
    setRoutineNotice('');
    setMemKind('fact');
    void Promise.all([listChats(bot.id), listWork(bot.id), listMemory(bot.id)]).then(([c, w, m]) => {
      if (!alive) return;
      setChats(c);
      setWorks(w);
      setMemories(m);
      setActiveChatId((prev) => {
        if (prev && c.some((chat) => chat.id === prev)) return prev;
        if (prev && prev === bot.defaultChatId) return prev;
        return (
          c.find((chat) => !chat.archived && chat.kind === 'main')?.id ||
          c.find((chat) => !chat.archived)?.id ||
          c[0]?.id ||
          prev
        );
      });
    });
    return () => {
      alive = false;
    };
  }, [bot.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // 外部更新 Bot 角色文件后同步草稿（正在编辑时保留用户输入）。
  useEffect(() => {
    if (!roleDirty) setRoleDraft(bot.roleMd || '');
  }, [bot.roleMd, bot.id, roleDirty]);

  // 打开「文件」标签时加载 Bot 私有工作区根目录。
  useEffect(() => {
    if (tab !== 'files' || !sideOpen || !listFiles) return;
    let alive = true;
    setFileLoading((prev) => ({ ...prev, '': true }));
    setFileError('');
    void listFiles(bot.id, '')
      .then((entries) => {
        if (!alive) return;
        setFileCache((prev) => ({ ...prev, '': entries }));
      })
      .catch((err) => {
        if (alive) setFileError(err instanceof Error ? err.message : '读取私有工作区失败');
      })
      .finally(() => {
        if (alive) setFileLoading((prev) => ({ ...prev, '': false }));
      });
    return () => {
      alive = false;
    };
  }, [tab, sideOpen, bot.id, listFiles]);

  // 切换对话时拉取 thread_entries 历史。
  useEffect(() => {
    const targetChatId = activeChatId || bot.defaultChatId;
    if (!targetChatId) return;
    let alive = true;
    setHistoryLoading(true);
    setChatError('');
    setApprovalRequest(null);
    clearStreamBuffer();
    setStreamingText('');
    setLiveTool(null);
    void getChatHistory(bot.id, targetChatId, 0)
      .then((res) => {
        if (!alive) return;
        const nextEntries = Array.isArray(res.entries) ? res.entries : [];
        setEntries(nextEntries);
        setApprovalRequest(pendingApprovalFromEntries(nextEntries));
        setRunning(Boolean(res.running));
      })
      .catch((err) => {
        if (!alive) return;
        setChatError(err instanceof Error ? err.message : '加载对话历史失败');
        setEntries([]);
      })
      .finally(() => {
        if (alive) setHistoryLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [bot.id, activeChatId, bot.defaultChatId, getChatHistory, historyTick]);

  // 订阅实时事件：bot.chat.delta / tool / done / error / work_result 与 bot.work.updated。
  useEffect(() => {
    const targetChatId = activeChatId || bot.defaultChatId;
    return subscribeBotEvents((ev) => {
      const data = ev.data || {};
      if (ev.type === 'bot.work.updated') {
        const w = data as unknown as BotWorkRecord;
        if (w.botId !== bot.id) return;
        setWorks((prev) => {
          const idx = prev.findIndex((item) => item.id === w.id);
          if (idx >= 0) {
            const next = [...prev];
            next[idx] = w;
            return next;
          }
          return [w, ...prev];
        });
        return;
      }
      if (String(data.botId || '') !== bot.id) return;
      if (ev.type === 'bot.approval_required') {
        const approvalId = String(data.approvalId || '');
        // 无审批 ID 的升级只是系统记录（当前无法交互响应），不渲染审批条。
        if (!approvalId) return;
        if (targetChatId && String(data.chatId || '') && String(data.chatId || '') !== targetChatId) return;
        const request = (data.request || {}) as Record<string, unknown>;
        setApprovalRequest({
          approvalId,
          tool: String(data.tool || request.tool || '工具'),
          action: String(data.action || request.action || ''),
          target: String(data.target || request.target || ''),
          reason: String(data.reason || request.reason || ''),
        });
        return;
      }
      if (ev.type === 'bot.approval_resolved') {
        const resolvedId = String(data.approvalId || '');
        setApprovalRequest((prev) => (!prev ? prev : !resolvedId || prev.approvalId === resolvedId ? null : prev));
        return;
      }
      if (String(data.chatId || '') !== targetChatId) return;

      if (ev.type === 'bot.chat.delta') {
        const chunk = String(data.text || '');
        setRunning(true);
        if (chunk) appendStreamChunk(chunk);
      } else if (ev.type === 'bot.chat.tool') {
        setRunning(true);
        const name = String(data.name || '');
        const status = String(data.status || '');
        const detail = String(data.detail || '');
        if (status === 'completed' || status === 'failed') {
          setLiveTool(null);
        } else if (name) {
          setLiveTool({ name, status, detail });
        }
      } else if (ev.type === 'bot.chat.done') {
        setRunning(false);
        clearStreamBuffer();
        setStreamingText('');
        setLiveTool(null);
        // 对话结束说明本轮审批（若曾挂起）已失效，清理残留审批卡片，避免点击已失效的审批。
        setApprovalRequest(null);
        const entry = data.entry as ThreadEntry | undefined;
        if (entry && entry.seq) {
          setEntries((prev) => (prev.some((e) => e.seq === entry.seq) ? prev : [...prev, entry]));
        } else {
          void getChatHistory(bot.id, targetChatId, 0).then((res) => {
            setEntries(Array.isArray(res.entries) ? res.entries : []);
          }).catch(() => {});
        }
      } else if (ev.type === 'bot.chat.error') {
        setRunning(false);
        clearStreamBuffer();
        setStreamingText('');
        setLiveTool(null);
        setApprovalRequest(null);
        setChatError(String(data.error || '生成失败'));
        const entry = data.entry as ThreadEntry | undefined;
        if (entry && entry.seq) {
          setEntries((prev) => (prev.some((e) => e.seq === entry.seq) ? prev : [...prev, entry]));
        }
      } else if (ev.type === 'bot.chat.work_result') {
        const entry = data.entry as ThreadEntry | undefined;
        if (entry && entry.seq) {
          setEntries((prev) => (prev.some((e) => e.seq === entry.seq) ? prev : [...prev, entry]));
        }
      }
    });
  }, [bot.id, activeChatId, bot.defaultChatId, subscribeBotEvents, getChatHistory]);

  // 切换 Bot 或对话时恢复贴底并重置当前轮次锚点
  useEffect(() => {
    stickToBottomRef.current = true;
    setActiveTurnId(null);
  }, [bot.id, activeChatId]);

  // 运行期间按秒计时，用于输出区底部的处理中状态行
  useEffect(() => {
    if (!running) {
      runningSinceRef.current = null;
      setElapsedSec(0);
      return;
    }
    if (runningSinceRef.current === null) runningSinceRef.current = Date.now();
    const update = () => {
      const since = runningSinceRef.current ?? Date.now();
      setElapsedSec(Math.max(0, Math.floor((Date.now() - since) / 1000)));
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  // 自动滚动至最新消息；用户上翻查看历史时保持当前位置
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
    if (turnMarkers.length > 0) setActiveTurnId(turnMarkers[turnMarkers.length - 1].id);
  }, [entries.length, streamingText, liveTool, turnMarkers]);

  const activeChat = chats.find((c) => c.id === (activeChatId || bot.defaultChatId));
  // 引擎以 Bot 的默认对话权限为准（旧对话的 level 快照可能过期），界面统一归一化为四档显示。
  const activeChatLevel: BotChatMode = normalizeBotChatMode(bot.chatLevel || activeChat?.level || 'read');

  // Bot 当前 Agent 的模型列表（与新建/编辑 Bot 页的分组规则一致）。
  const isCliAgent = (bot.agentId || '').trim().startsWith('cli:');
  const agentModels = useMemo(() => {
    const agentId = (bot.agentId || '').trim();
    if (agentId === 'gemini-app' || agentId === 'gemini') return models.filter((m) => m.geminiDock);
    if (agentId.startsWith('cli:')) {
      const engineId = agentId.slice(4);
      return models.filter((m) => m.cliEngineId === engineId);
    }
    return models.filter((m) => !m.cliEngineId && !m.geminiDock);
  }, [models, bot.agentId]);
  // 行舟内置模型（含本机部署的本地模型），本地模型排在前面。
  const nativeModels = useMemo(() => {
    const native = models.filter((m) => !m.cliEngineId && !m.geminiDock);
    return [...native.filter((m) => m.local), ...native.filter((m) => !m.local)];
  }, [models]);
  // 本地 CLI Bot 的对话也可以切换到行舟内置模型（含本地模型）：引擎按所选模型决定执行通道。
  const botModels = useMemo(() => {
    if (!isCliAgent) return agentModels;
    const seen = new Set(agentModels.map((m) => m.id));
    return [...agentModels, ...nativeModels.filter((m) => !seen.has(m.id))];
  }, [isCliAgent, agentModels, nativeModels]);
  // 模型弹层按来源分组：CLI 引擎 / 本地模型 / 云端模型（native Agent 按本地/云端分组）。
  const modelGroups = useMemo(() => {
    const groups: ModelGroup[] = [];
    const agentId = (bot.agentId || '').trim();
    if (isCliAgent) {
      if (agentModels.length > 0) {
        const cliName = agentModels[0].provider || '当前 Agent';
        groups.push({ title: cliName, icon: cliName.slice(0, 1).toUpperCase(), tone: 'cli', models: agentModels });
      }
      const local = nativeModels.filter((m) => m.local);
      const cloud = nativeModels.filter((m) => !m.local);
      if (local.length > 0) groups.push({ title: '本地模型', icon: '本', tone: 'local', models: local });
      if (cloud.length > 0) groups.push({ title: '云端模型', icon: '云', tone: 'cloud', models: cloud });
      return groups;
    }
    if (agentId === 'gemini-app' || agentId === 'gemini') {
      if (agentModels.length > 0) {
        groups.push({ title: 'Gemini.app', icon: 'G', tone: 'gemini', models: agentModels });
      }
      return groups;
    }
    const local = agentModels.filter((m) => m.local);
    const cloud = agentModels.filter((m) => !m.local);
    if (local.length > 0) groups.push({ title: '本地模型', icon: '本', tone: 'local', models: local });
    if (cloud.length > 0) groups.push({ title: '云端模型', icon: '云', tone: 'cloud', models: cloud });
    return groups;
  }, [isCliAgent, agentModels, nativeModels, bot.agentId]);

  // 当前对话生效模型：对话单独指定优先，否则跟随 Bot 设置；都为空时取该 Agent 首个可用模型。
  const currentModelId = (activeChat?.model || bot.model || botModels[0]?.id || '').trim();
  const currentModelLabel =
    botModels.find((m) => m.id === currentModelId)?.name || currentModelId || '默认模型';
  // 弹层当前展示的分组：优先用户刚点选的，其次当前模型所在分组，最后首个分组。
  const activeModelGroup =
    modelGroups.find((g) => g.title === modelGroupTitle) ||
    modelGroups.find((g) => g.models.some((m) => m.id === currentModelId)) ||
    modelGroups[0];

  const openModelMenu = () => {
    if (modelMenuOpen) {
      setModelMenuOpen(false);
      return;
    }
    const owner = modelGroups.find((g) => g.models.some((m) => m.id === currentModelId));
    setModelGroupTitle(owner?.title || modelGroups[0]?.title || '');
    // 弹层使用 fixed 定位并限制在视口内：小窗口或右侧面板展开导致主区域变窄时，也不会被侧栏遮挡。
    const anchor = modelAnchorRef.current;
    if (anchor) {
      const rect = anchor.getBoundingClientRect();
      const width = Math.min(modelGroups.length > 1 ? 488 : 300, window.innerWidth - 24);
      const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12));
      const bottom = Math.max(12, window.innerHeight - rect.top + 10);
      setModelPos({ left, bottom, width });
    }
    setModelMenuOpen(true);
  };

  const handleModelChange = async (modelId: string) => {
    setModelMenuOpen(false);
    if (!setChatModel || !currentChatId || !modelId || modelSaving) return;
    if (modelId === currentModelId && activeChat?.model) return;
    setModelSaving(true);
    setChatError('');
    try {
      const updated = await setChatModel(bot.id, currentChatId, modelId);
      setChats((prev) => prev.map((c) => (c.id === updated.id ? { ...c, ...updated } : c)));
    } catch (err) {
      setChatError(err instanceof Error ? err.message : '切换模型失败');
    } finally {
      setModelSaving(false);
    }
  };

  const renderModelRow = (m: ModelInfo, tone: ModelGroupTone) => {
    const chosen = m.id === currentModelId;
    const initial = (m.name || m.id || '?').trim().slice(0, 1).toUpperCase();
    return (
      <button
        key={m.id}
        type="button"
        role="menuitemradio"
        aria-checked={chosen}
        className={`bot-model-row${chosen ? ' chosen' : ''}`}
        title={m.id}
        onClick={() => void handleModelChange(m.id)}
      >
        <span className={`bot-model-icon tone-${tone}`} aria-hidden="true">
          {initial}
        </span>
        <span className="bot-model-row-main">
          <strong>{m.name || m.id}</strong>
          <small>{m.provider || m.id}</small>
        </span>
        {m.local && <span className="bot-model-tag local">本地</span>}
        {m.supportsImage && <span className="bot-model-tag">视觉</span>}
        {chosen && (
          <span className="bot-model-check" aria-hidden="true">
            ✓
          </span>
        )}
      </button>
    );
  };

  // 模型菜单：点击外部或 Esc 关闭。
  useEffect(() => {
    if (!modelMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (modelAnchorRef.current && !modelAnchorRef.current.contains(event.target as Node)) {
        setModelMenuOpen(false);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setModelMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [modelMenuOpen]);
  const statusKey = bot.paused
    ? 'paused'
    : approvalRequest
      ? 'needs_you'
      : running
        ? 'running'
        : bot.runtimeStatus || 'idle';
  const statusLabel =
    statusKey === 'needs_you'
      ? '等待你'
      : statusKey === 'running'
        ? '运行中'
        : statusKey === 'paused'
          ? '已暂停'
          : '空闲';

  const handleNewChat = async () => {
    setChatError('');
    try {
      const created = await createChat(bot.id, '新对话');
      setChats((prev) => [...prev, created]);
      selectChat(created.id);
    } catch (err) {
      setChatError(err instanceof Error ? err.message : '新建对话失败');
    }
  };

  // 重命名对话：优先调用后端持久化；成功后同步本地列表。
  const applyRenameChat = async () => {
    const target = renameTarget;
    if (!target || !renameChat) return;
    const title = target.value.trim();
    if (!title) {
      setMenuError('对话名称不能为空。');
      return;
    }
    try {
      const updated = await renameChat(bot.id, target.id, title);
      setChats((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      setRenameTarget(null);
      setMenuError('');
    } catch (err) {
      setMenuError(err instanceof Error ? err.message : '重命名失败');
    }
  };

  // 归档/恢复对话；归档当前对话后自动切换到另一条未归档对话。
  const applyArchiveChat = async (chat: BotChatRecord, archived: boolean) => {
    if (!setChatArchived) return;
    setMenuError('');
    try {
      const updated = await setChatArchived(bot.id, chat.id, archived);
      setChats((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      setChatMenu(null);
      setAllChatsOpen(false);
      if (archived && (activeChatId || bot.defaultChatId) === chat.id) {
        const next = chats.find((c) => c.id !== chat.id && !c.archived);
        if (next) selectChat(next.id);
      }
    } catch (err) {
      setMenuError(err instanceof Error ? err.message : archived ? '归档失败' : '恢复失败');
    }
  };

  // 删除当前对话（不包含主对话）；删除后切回主对话或剩余的第一个对话。
  const applyDeleteChat = async () => {
    const target = deleteTarget;
    if (!target || !deleteChat) return;
    setMenuError('');
    try {
      await deleteChat(bot.id, target.id);
      setChats((prev) => prev.filter((c) => c.id !== target.id));
      setDeleteTarget(null);
      setChatMenu(null);
      setAllChatsOpen(false);
      if ((activeChatId || bot.defaultChatId) === target.id) {
        const next =
          chats.find((c) => c.id !== target.id && !c.archived && c.kind === 'main') ||
          chats.find((c) => c.id !== target.id && !c.archived);
        if (next) selectChat(next.id);
      }
    } catch (err) {
      setMenuError(err instanceof Error ? err.message : '删除对话失败');
    }
  };

  // 按对话标题显示私有工作区一级目录（目录名即 chatId）。
  const chatDirLabel = (dirName: string) => {
    const matched = chats.find((c) => c.id === dirName);
    if (!matched) return dirName;
    return matched.title || (matched.kind === 'main' ? '主对话' : '新对话');
  };

  const loadFilesDir = async (dir: string) => {
    if (!listFiles) return;
    setFileLoading((prev) => ({ ...prev, [dir]: true }));
    setFileError('');
    try {
      const entries = await listFiles(bot.id, dir);
      setFileCache((prev) => ({ ...prev, [dir]: entries }));
    } catch (err) {
      setFileError(err instanceof Error ? err.message : '读取目录失败');
    } finally {
      setFileLoading((prev) => ({ ...prev, [dir]: false }));
    }
  };

  const toggleFileDir = (dir: string) => {
    setFileExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dir)) {
        next.delete(dir);
      } else {
        next.add(dir);
        if (fileCache[dir] === undefined) void loadFilesDir(dir);
      }
      return next;
    });
  };

  const openFilePreview = async (relPath: string) => {
    if (!readFile) return;
    setFilePreview({ path: relPath, loading: true, content: '', error: '' });
    try {
      const content = await readFile(bot.id, relPath);
      setFilePreview({ path: relPath, loading: false, content, error: '' });
    } catch (err) {
      setFilePreview({
        path: relPath,
        loading: false,
        content: '',
        error: err instanceof Error ? err.message : '读取文件失败',
      });
    }
  };

  const refreshWorks = async () => {
    setWorksRefreshing(true);
    try {
      const w = await listWork(bot.id);
      setWorks(Array.isArray(w) ? w : []);
    } catch (err) {
      setChatError(err instanceof Error ? err.message : '刷新任务列表失败');
    } finally {
      setWorksRefreshing(false);
    }
  };

  const handleSaveRole = async () => {
    setSavingRole(true);
    setMemoryNotice('');
    try {
      await onUpdateBot({ id: bot.id, roleMd: roleDraft });
      setRoleDirty(false);
      setMemoryNotice('ROLE.md 已保存。');
    } catch (err) {
      setMemoryNotice(err instanceof Error ? err.message : '保存 ROLE.md 失败');
    } finally {
      setSavingRole(false);
    }
  };

  const handleRunBotRoutine = async (routine: RoutineRecord) => {
    if (!onRunRoutine) return;
    setRoutineNotice('');
    try {
      await onRunRoutine(routine.id);
      setRoutineNotice(`已触发「${routine.name}」`);
    } catch (err) {
      setRoutineNotice(err instanceof Error ? err.message : '触发定时任务失败');
    }
  };

  const handleToggleBotRoutine = async (routine: RoutineRecord) => {
    if (!onToggleRoutine) return;
    setRoutineNotice('');
    try {
      await onToggleRoutine({ ...routine, enabled: !routine.enabled });
      setRoutineNotice(routine.enabled ? `已停用「${routine.name}」` : `已启用「${routine.name}」`);
    } catch (err) {
      setRoutineNotice(err instanceof Error ? err.message : '切换定时任务状态失败');
    }
  };

  // 将选择或粘贴的图片转为待发草稿，最多 4 张
  const appendImages = async (files: File[]) => {
    if (files.length === 0) return;
    const remaining = MAX_BOT_IMAGES - draftImages.length;
    if (remaining <= 0) {
      setChatError(`一条消息最多发送 ${MAX_BOT_IMAGES} 张图片。`);
      return;
    }
    const { valid, error } = await filesToDraftImages(files.slice(0, remaining));
    if (files.length > remaining) setChatError(`一条消息最多发送 ${MAX_BOT_IMAGES} 张图片，已保留前 ${MAX_BOT_IMAGES} 张。`);
    else if (error) setChatError(error);
    else setChatError('');
    if (valid.length > 0) setDraftImages((prev) => [...prev, ...valid].slice(0, MAX_BOT_IMAGES));
  };

  // 拦截剪贴板图片粘贴
  const handleComposerPaste = async (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length === 0) return;
    e.preventDefault();
    await appendImages(files);
  };

  const handleSend = async () => {
    const text = draft.trim();
    const targetChatId = activeChatId || bot.defaultChatId;
    const pendingImages = draftImages;
    if ((!text && pendingImages.length === 0) || !targetChatId || sending || running || bot.paused) return;
    setSending(true);
    setChatError('');
    clearStreamBuffer();
    setStreamingText('');
    setLiveTool(null);
    try {
      const res = await sendChat(bot.id, targetChatId, text, pendingImages);
      setDraft('');
      setDraftImages([]);
      setRunning(true);
      if (res.userEntry && res.userEntry.seq) {
        setEntries((prev) => (prev.some((e) => e.seq === res.userEntry.seq) ? prev : [...prev, res.userEntry]));
      }
      // 首条消息后把默认标题（新对话 / 对话 N）自动改成精简的消息摘要；主对话与手动改过的标题不动。
      const targetChatRecord = chats.find((c) => c.id === targetChatId) || null;
      if (renameChat && shouldAutoTitleChat(targetChatRecord)) {
        const firstUserEntry = entries.find((e) => e.kind === 'user');
        const sourceText = String(firstUserEntry?.payload?.text || text || '').trim();
        const autoTitle = deriveChatTitle(sourceText);
        if (autoTitle) {
          try {
            const renamed = await renameChat(bot.id, targetChatId, autoTitle);
            setChats((prev) => prev.map((c) => (c.id === renamed.id ? renamed : c)));
          } catch {
            // 自动命名失败不影响消息发送
          }
        }
      }
    } catch (err) {
      setChatError(err instanceof Error ? err.message : '发送失败');
    } finally {
      setSending(false);
    }
  };

  const handleCancel = async () => {
    const targetChatId = activeChatId || bot.defaultChatId;
    if (!targetChatId) return;
    setChatError('');
    try {
      const res = await cancelChat(bot.id, targetChatId);
      // 取消成功后立即退出运行态，不必等待 done 事件；随后按后端真实状态回读历史。
      setRunning(false);
      clearStreamBuffer();
      setStreamingText('');
      setLiveTool(null);
      setApprovalRequest(null);
      if (res && res.cancelled === false) {
        setChatError('当前对话没有正在运行的任务，已刷新状态。');
        setHistoryTick((n) => n + 1);
      } else {
        // 稍等后端写入取消记录（部分输出/审批取消条目）后再刷新，避免拿到旧的 running=true。
        window.setTimeout(() => setHistoryTick((n) => n + 1), 350);
      }
    } catch (err) {
      setChatError(err instanceof Error ? err.message : '停止失败');
    }
  };

  const handleApproval = async (decision: 'allow' | 'deny', rememberTool = false) => {
    const pending = approvalRequest;
    if (!pending || approvalBusy) return;
    setChatError('');
    setApprovalBusy(true);
    try {
      await resolveApproval(bot.id, pending.approvalId, decision);
      if (decision === 'allow' && rememberTool && canAlwaysAllowTool(pending.tool)) {
        setAlwaysAllowTools(addAlwaysAllowTool(bot.id, pending.tool));
      }
      setApprovalRequest((prev) => (prev && prev.approvalId === pending.approvalId ? null : prev));
    } catch (err) {
      setChatError(err instanceof Error ? err.message : '提交审批决策失败');
    } finally {
      setApprovalBusy(false);
    }
  };

  // 审批卡片可见时按 Esc 直接拒绝（权限弹层打开时让权限弹层先处理 Esc）。
  useEffect(() => {
    if (!approvalRequest || approvalRequest.approvalId === dismissedApprovalId || permMenuOpen || approvalBusy) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      void handleApproval('deny');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approvalRequest, dismissedApprovalId, permMenuOpen, approvalBusy]);

  // 切换 Bot 默认对话权限（只读 / 逐次审批 / 自动批准），并把已有对话的权限快照同步到新级别。
  const handleChatLevelChange = async (next: BotChatMode) => {
    setPermMenuOpen(false);
    if (savingChatLevel || next === activeChatLevel) return;
    setSavingChatLevel(true);
    setChatLevelNotice('');
    setPermError('');
    try {
      await onUpdateBot({ id: bot.id, chatLevel: next });
      setChats((prev) => prev.map((c) => ({ ...c, level: next })));
      setChatLevelNotice(`默认对话权限已切换为「${botChatModeLabel(next)}」。`);
    } catch (err) {
      const message = err instanceof Error ? err.message : '切换对话权限失败';
      setChatLevelNotice(message);
      setPermError(message);
    } finally {
      setSavingChatLevel(false);
    }
  };

  // 打开权限弹层：按锚点计算 fixed 坐标，避免被对话区裁剪或在窄窗口溢出。
  const togglePermMenu = () => {
    if (permMenuOpen) {
      setPermMenuOpen(false);
      return;
    }
    const anchor = permAnchorRef.current;
    if (anchor) {
      const rect = anchor.getBoundingClientRect();
      const width = 304;
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
      const bottom = Math.max(12, window.innerHeight - rect.top + 10);
      setPermPos({ left, bottom });
    }
    setPermMenuOpen(true);
  };

  // 权限弹层：点击外部或 Esc 关闭；打开时按 1–5 直接切换对应模式。
  useEffect(() => {
    if (!permMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (permAnchorRef.current && !permAnchorRef.current.contains(event.target as Node)) {
        setPermMenuOpen(false);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPermMenuOpen(false);
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.shiftKey && event.key === 'ArrowRight') {
        event.preventDefault();
        const cur = BOT_CHAT_MODES.findIndex((m) => m.id === activeChatLevel);
        const next = BOT_CHAT_MODES[(cur + 1) % BOT_CHAT_MODES.length];
        setPermMenuOpen(false);
        void handleChatLevelChange(next.id);
        return;
      }
      if (event.shiftKey) return;
      const idx = Number(event.key);
      if (idx >= 1 && idx <= BOT_CHAT_MODES.length) {
        event.preventDefault();
        setPermMenuOpen(false);
        void handleChatLevelChange(BOT_CHAT_MODES[idx - 1].id);
      }
    };
    const onResize = () => setPermMenuOpen(false);
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permMenuOpen]);

  const handleComposerKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposingRef.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const handleAddMemory = async () => {
    const text = memInput.trim();
    if (!text) return;
    setMemoryNotice('');
    try {
      const saved = await addMemory(bot.id, text, memKind);
      setMemories((prev) => [saved, ...prev]);
      setMemInput('');
    } catch (err) {
      setMemoryNotice(err instanceof Error ? err.message : '添加记忆失败');
    }
  };

  const handleTogglePause = async () => {
    setSettingsNotice('');
    try {
      await onUpdateBot({ id: bot.id, paused: !bot.paused });
    } catch (err) {
      setSettingsNotice(err instanceof Error ? err.message : '操作失败');
    }
  };

  const handleDelete = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setSettingsNotice('');
    try {
      await onDeleteBot(bot.id);
      onDeleted();
    } catch (err) {
      setSettingsNotice(err instanceof Error ? err.message : '删除失败');
    }
  };

  // 切换 Bot、切换对话或出现新审批时恢复被「直接关闭」的审批卡片。
  useEffect(() => {
    setAlwaysAllowTools(readAlwaysAllowTools(bot.id));
    setDismissedApprovalId(null);
  }, [bot.id, activeChatId]);

  useEffect(() => {
    setDismissedApprovalId((cur) => (cur && cur !== approvalRequest?.approvalId ? null : cur));
  }, [approvalRequest?.approvalId]);

  // 工具调用记录以对话内紧凑活动行展示（与助手回复同列），不再单独做成卡片。
  const visibleEntries = entries;
  // 连续的过程类系统消息（审批、自动放行、权限拦截）聚合为一组，默认折叠展示。
  const resolvedApprovalIds = new Set<string>();
  for (const entry of entries) {
    const p = entry.payload || {};
    if (p.approvalResolved && typeof p.approvalId === 'string' && p.approvalId) resolvedApprovalIds.add(p.approvalId);
  }
  type DisplayItem =
    | { kind: 'entry'; entry: ThreadEntry }
    | { kind: 'notice-group'; key: string; items: ThreadEntry[] }
    | { kind: 'process-group'; key: string; items: ThreadEntry[] };
  const displayItems: DisplayItem[] = [];
  let noticeBucket: ThreadEntry[] = [];
  let toolBucket: ThreadEntry[] = [];
  const flushNotices = () => {
    if (noticeBucket.length === 0) return;
    const items = collapseApprovalPairs(noticeBucket);
    displayItems.push({ kind: 'notice-group', key: `notices-${noticeBucket[0].seq}`, items });
    noticeBucket = [];
  };
  const flushTools = () => {
    if (toolBucket.length === 0) return;
    displayItems.push({ kind: 'process-group', key: `process-${toolBucket[0].seq}`, items: toolBucket });
    toolBucket = [];
  };
  for (const entry of visibleEntries) {
    if (entry.kind === 'tool') {
      flushNotices();
      toolBucket.push(entry);
      continue;
    }
    flushTools();
    if (isProcessNotice(entry) && !isUnresolvedPendingApproval(entry, resolvedApprovalIds)) {
      noticeBucket.push(entry);
      continue;
    }
    flushNotices();
    displayItems.push({ kind: 'entry', entry });
  }
  flushTools();
  flushNotices();
  const selectedWork = selectedWorkId ? works.find((w) => w.id === selectedWorkId) || null : null;
  const currentChatId = activeChatId || bot.defaultChatId || '';
  const pendingElsewhere = (pendingApprovalChatIds || []).filter((id) => id && id !== currentChatId);
  const currentPreviewPath = filePreview ? filePreview.path : '';

  // 监听滚动：更新贴底状态与左侧轮次导航当前高亮
  const handleBotScroll = () => {
    const host = scrollRef.current;
    if (!host) return;
    const dist = host.scrollHeight - host.scrollTop - host.clientHeight;
    stickToBottomRef.current = dist < 80;
    const hostTop = host.getBoundingClientRect().top;
    const topThreshold = host.scrollTop + 60;
    let current = turnMarkers[0]?.id ?? null;
    for (const turn of turnMarkers) {
      const node = host.querySelector<HTMLElement>(`[data-bot-turn-id="${turn.id}"]`);
      if (!node) continue;
      const top = node.getBoundingClientRect().top - hostTop + host.scrollTop;
      if (top <= topThreshold) current = turn.id;
    }
    if (current) setActiveTurnId(current);
  };

  // 跳转到左侧轮次锚点并暂停自动贴底
  const jumpToBotTurn = (turnId: string) => {
    const host = scrollRef.current;
    const node = host?.querySelector<HTMLElement>(`[data-bot-turn-id="${turnId}"]`);
    if (!host || !node) return;
    stickToBottomRef.current = false;
    const top = Math.max(0, node.getBoundingClientRect().top - host.getBoundingClientRect().top + host.scrollTop - 18);
    try {
      if (typeof host.scrollTo === 'function') host.scrollTo({ top, behavior: 'smooth' });
      else host.scrollTop = top;
    } catch {
      host.scrollTop = top;
    }
    setActiveTurnId(turnId);
  };

  // 切换并记住是否展示执行过程与审批记录（关闭后隐藏工具活动行和折叠记录，只保留对话正文与待审批卡片）。
  const toggleShowProcess = () => {
    setShowProcess((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(BOT_SHOW_PROCESS_KEY, next ? '1' : '0');
      } catch {
        // 忽略受限存储错误
      }
      return next;
    });
  };

  const renderToolLine = (entry: ThreadEntry) => {
    const p = entry.payload || {};
    const toolName = String(p.name || '工具');
    const toolDetail = String(p.detail || '');
    const failed = p.status === 'failed';
    return (
      <div key={entry.seq} className={`bot-tool-line${failed ? ' failed' : ''}`}>
        <IconTerminal className="ico sm" />
        <span className="bot-tool-line-verb">{botToolActionLabel(toolName)}</span>
        {toolDetail && (
          <span className="bot-tool-line-detail" title={toolDetail}>
            {toolDetail}
          </span>
        )}
      </div>
    );
  };

  const visibleDisplayItems = showProcess ? displayItems : displayItems.filter((item) => item.kind === 'entry');

  return (
    <div className={`bot-ws-shell${sideOpen ? '' : ' no-side'}`}>
      <header className="bot-ws-header">
        <div className="bot-ws-identity">
          <BotAvatarBadge avatar={bot.avatar} name={bot.name} size={26} />
          <strong>{bot.name}</strong>
          <small>@{bot.handle}</small>
          <span className={`status-dot ${statusKey}`} title={statusLabel} />
          <small>{statusLabel}</small>
        </div>
        <div className="bot-ws-head-actions">
          <button type="button" className="bot-head-newchat" onClick={() => void handleNewChat()}>
            <IconPlus className="ico sm" />
            <span>新对话</span>
          </button>
          <button
            type="button"
            className="bot-head-icon-btn bot-head-settings"
            title="Bot 设置"
            aria-label="Bot 设置"
            onClick={() => {
              setSideOpen(true);
              setTab('settings');
            }}
          >
            <IconSettings className="ico" />
          </button>
          <button
            type="button"
            className="bot-head-icon-btn bot-head-panel"
            title={sideOpen ? '收起面板' : '展开面板'}
            aria-label={sideOpen ? '收起面板' : '展开面板'}
            onClick={() => setSideOpen((v) => !v)}
          >
            <IconSidebar className="ico" />
          </button>
        </div>
      </header>

      <div className="bot-ws-chats-bar">
        <div className="bot-ws-chats-strip" role="tablist" aria-label="Bot 对话列表">
          {activeChats.length === 0 ? (
            <button type="button" className="bot-ws-chat-pill active">
              主对话
            </button>
          ) : (
            activeChats.map((c) => {
              const isActive = activeChatId === c.id;
              const label = c.kind === 'main' ? c.title || '主对话' : c.title || '新对话';
              return (
                <span key={c.id} className={`bot-ws-chat-pill-wrap${isActive ? ' active' : ''}`}>
                  <button
                    type="button"
                    className={`bot-ws-chat-pill ${isActive ? 'active' : ''}`}
                    title={`${label}（双击重命名，右键更多操作）`}
                    onClick={() => selectChat(c.id)}
                    onDoubleClick={() => {
                      if (!renameChat) return;
                      setMenuError('');
                      setRenameTarget({ id: c.id, value: c.title || label });
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenuError('');
                      setChatMenu({
                        chat: c,
                        x: Math.min(e.clientX, window.innerWidth - 220),
                        y: Math.min(e.clientY, window.innerHeight - 240),
                      });
                    }}
                  >
                    {isActive && <IconChat className="ico sm bot-chat-pill-ico" />}
                    <span className="bot-chat-pill-label">{label}</span>
                  </button>
                  {isActive && (
                    <button
                      type="button"
                      className="bot-chat-pill-more"
                      title="对话操作"
                      aria-label={`${label} 的操作菜单`}
                      onClick={(e) => {
                        e.stopPropagation();
                        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                        setMenuError('');
                        setChatMenu({
                          chat: c,
                          x: Math.min(rect.left, window.innerWidth - 220),
                          y: rect.bottom + 6,
                        });
                      }}
                    >
                      ⋯
                    </button>
                  )}
                </span>
              );
            })
          )}
          <span className="bot-chats-strip-spacer" />
          <button
            type="button"
            className={`bot-process-toggle${showProcess ? '' : ' off'}`}
            aria-pressed={showProcess}
            title={showProcess ? '隐藏执行过程与审批记录' : '显示执行过程与审批记录'}
            aria-label={showProcess ? '隐藏执行过程与审批记录' : '显示执行过程与审批记录'}
            onClick={toggleShowProcess}
          >
            {showProcess ? <IconEye className="ico sm" /> : <IconEyeOff className="ico sm" />}
            <span>过程</span>
          </button>
          <button
            type="button"
            className={`bot-all-chats-btn${allChatsOpen ? ' active' : ''}`}
            onClick={() => setAllChatsOpen((v) => !v)}
            title="查看全部对话（含已归档）"
            aria-expanded={allChatsOpen}
          >
            <span>全部 {chats.length}</span>
            <IconChevronDown className="ico sm" />
          </button>
        </div>
        {allChatsOpen && (
          <div className="bot-all-chats-panel" ref={allChatsRef} role="region" aria-label="全部 Bot 对话">
            <div className="bot-all-chats-head">
              <strong>全部对话（{chats.length}）</strong>
              <button
                type="button"
                className="wb-btn-ghost"
                onClick={() => {
                  setAllChatsOpen(false);
                  void handleNewChat();
                }}
              >
                ＋ 新对话
              </button>
            </div>
            {chats.length === 0 && <div className="wb-empty">还没有对话。</div>}
            {chats.map((c) => {
              const label = c.kind === 'main' ? c.title || '主对话' : c.title || '新对话';
              const isActive = activeChatId === c.id;
              return (
                <div key={c.id} className={`bot-all-chats-row${isActive ? ' active' : ''}`}>
                  <button type="button" className="bot-all-chats-main" onClick={() => selectChat(c.id)}>
                    <span className="bot-all-chats-title">{label}</span>
                    <small>
                      {formatRelativeShort(c.updatedAt || c.createdAt)}
                      {c.archived ? ' · 已归档' : ''}
                    </small>
                  </button>
                  {renameChat && (
                    <button
                      type="button"
                      className="wb-btn-ghost"
                      onClick={() => {
                        setAllChatsOpen(false);
                        setMenuError('');
                        setRenameTarget({ id: c.id, value: c.title || label });
                      }}
                    >
                      重命名
                    </button>
                  )}
                  {setChatArchived && c.kind !== 'main' && (
                    <button type="button" className="wb-btn-ghost" onClick={() => void applyArchiveChat(c, !c.archived)}>
                      {c.archived ? '恢复' : '归档'}
                    </button>
                  )}
                  {deleteChat && c.kind !== 'main' && (
                    <button
                      type="button"
                      className="wb-btn-ghost bot-danger-btn"
                      onClick={() => {
                        setAllChatsOpen(false);
                        setMenuError('');
                        setDeleteTarget(c);
                      }}
                    >
                      删除
                    </button>
                  )}
                </div>
              );
            })}
            {menuError && <p className="wb-error">{menuError}</p>}
          </div>
        )}
      </div>

      {chatMenu && (
        <div
          ref={chatMenuRef}
          className="context-menu bot-chat-menu"
          role="menu"
          aria-label={`对话 ${chatMenu.chat.title || ''} 操作`}
          style={{ left: `${chatMenu.x}px`, top: `${chatMenu.y}px` }}
        >
          {renameChat && (
            <button
              type="button"
              onClick={() => {
                setRenameTarget({ id: chatMenu.chat.id, value: chatMenu.chat.title || '' });
                setChatMenu(null);
                setMenuError('');
              }}
            >
              <IconEdit />
              <span>重命名…</span>
            </button>
          )}
          {setChatArchived && chatMenu.chat.kind !== 'main' && (
            <button type="button" onClick={() => void applyArchiveChat(chatMenu.chat, !chatMenu.chat.archived)}>
              <IconArchive />
              <span>{chatMenu.chat.archived ? '恢复对话' : '归档对话'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              void copyText(chatMenu.chat.id, '对话 ID');
              setChatMenu(null);
            }}
          >
            <IconCopy />
            <span>复制对话 ID</span>
          </button>
          {deleteChat && chatMenu.chat.kind !== 'main' && (
            <>
              <div className="context-menu-sep" />
              <button
                type="button"
                className="danger"
                onClick={() => {
                  setDeleteTarget(chatMenu.chat);
                  setChatMenu(null);
                  setMenuError('');
                }}
              >
                <IconTrash />
                <span>删除对话</span>
              </button>
            </>
          )}
        </div>
      )}

      <div className={`bot-ws-body ${sideOpen ? '' : 'no-side'}`}>
        <div className="bot-ws-main bot-chat-pane">
          <TurnNav turns={turnMarkers} activeTurnId={activeTurnId} onJump={jumpToBotTurn} />
          {bot.paused && (
            <div className="bot-paused-banner" role="status">
              <span>该 Bot 已暂停，恢复后才能继续发送消息。</span>
              <button type="button" className="wb-btn-ghost" onClick={() => void handleTogglePause()}>
                恢复运行
              </button>
            </div>
          )}
          {copiedNotice && (
            <div className="bot-copied-toast" role="status">
              {copiedNotice}
            </div>
          )}
          <div className="bot-chat-scroll" ref={scrollRef} onScroll={handleBotScroll}>
            {historyLoading ? (
              <div className="wb-empty">正在加载对话历史…</div>
            ) : visibleEntries.length === 0 && !running && !streamingText ? (
              <div className="wb-empty">
                <strong>{bot.name}（@{bot.handle}）已就绪</strong>
                {bot.description || '还没有填写 ROLE.md 简介。直接输入消息开始对话，或让它启动已授权项目的工作会话。'}
              </div>
            ) : (
              <div className="bot-chat-list">
                {visibleDisplayItems.map((item) => {
                  if (item.kind === 'process-group') {
                    const verbs: string[] = [];
                    for (const toolEntry of item.items) {
                      const label = botToolActionLabel(String((toolEntry.payload || {}).name || '工具'));
                      if (!verbs.includes(label)) verbs.push(label);
                    }
                    const brief = verbs.slice(0, 4).join(' · ') + (verbs.length > 4 ? ' …' : '');
                    return (
                      <details key={item.key} className="bot-process-group">
                        <summary className="bot-process-summary">
                          <IconTerminal className="ico sm bot-process-ico" />
                          <span className="bot-process-title">执行过程</span>
                          <span className="bot-process-count">{item.items.length} 步</span>
                          {brief && <span className="bot-process-brief">{brief}</span>}
                          <IconChevronDown className="ico sm bot-notice-chevron" />
                        </summary>
                        <div className="bot-process-list">{item.items.map((entry) => renderToolLine(entry))}</div>
                      </details>
                    );
                  }
                  if (item.kind === 'notice-group') {
                    const summary = summarizeApprovalNotices(item.items);
                    return (
                      <details key={item.key} className="bot-notice-group">
                        <summary className="bot-notice-summary">
                          <span className={`bot-notice-ico${summary.blocked > 0 ? ' warn' : ''}`} aria-hidden="true">
                            {summary.blocked > 0 ? (
                              <IconShieldAlert className="ico sm" />
                            ) : (
                              <IconShield className="ico sm" />
                            )}
                          </span>
                          <span className="bot-notice-title">审批与授权记录</span>
                          <span className="bot-notice-count">{item.items.length} 条</span>
                          {summary.brief && <span className="bot-notice-brief">{summary.brief}</span>}
                          <IconChevronDown className="ico sm bot-notice-chevron" />
                        </summary>
                        <div className="bot-notice-list">
                          {item.items.map((entry) => {
                            const p = entry.payload || {};
                            const warn = Boolean(
                              p.approvalBlocked ||
                                (p.approvalResolved && !(p.allowed || p.status === 'allowed')) ||
                                p.status === 'cancelled',
                            );
                            return (
                              <div key={entry.seq} className={`bot-notice-row${warn ? ' warn' : ''}`}>
                                <span className="bot-notice-row-dot" aria-hidden="true" />
                                <span className="bot-notice-row-text">
                                  {String(p.error || p.text || '系统消息')}
                                </span>
                                <span className="bot-notice-row-time">{formatEntryClock(entry.createdAt)}</span>
                              </div>
                            );
                          })}
                        </div>
                      </details>
                    );
                  }
                  const entry = item.entry;
                  const p = entry.payload || {};
                  if (entry.kind === 'user') {
                    const entryImages = (Array.isArray(p.images) ? p.images : []).filter(
                      (item): item is BotChatImageMeta =>
                        Boolean(item && typeof item === 'object' && typeof (item as BotChatImageMeta).id === 'string'),
                    );
                    return (
                      <div key={entry.seq} className="bot-entry bot-entry-user" data-bot-turn-id={entry.seq}>
                        <div
                          className={`bot-bubble-user ${entryImages.length > 0 && !String(p.text || '').trim() ? 'has-only-images' : ''}`}
                          title={formatEntryClock(entry.createdAt)}
                        >
                          {entryImages.length > 0 && (
                            <div className="bot-user-images">
                              {entryImages.map((meta) => (
                                <BotImageThumb
                                  key={meta.id}
                                  botId={bot.id}
                                  chatId={activeChatId || bot.defaultChatId || ''}
                                  meta={meta}
                                  loadImage={loadImage}
                                />
                              ))}
                            </div>
                          )}
                          {String(p.text || '') && <div className="bot-entry-text">{String(p.text || '')}</div>}
                        </div>
                      </div>
                    );
                  }
                  if (entry.kind === 'assistant') {
                    return (
                      <div key={entry.seq} className="bot-entry bot-entry-assistant">
                        <div className="bot-bubble-assistant">
                          {Boolean(p.partial) && (
                            <div className="bot-entry-note">已停止（部分输出） · {formatEntryClock(entry.createdAt)}</div>
                          )}
                          <div className="bot-entry-md">
                            <MarkdownView text={String(p.text || '')} />
                          </div>
                          <span className="bot-entry-actions">
                            <button
                              type="button"
                              className="bot-entry-action-btn"
                              title="复制回复"
                              aria-label="复制回复"
                              onClick={() => void copyText(String(p.text || ''), '回复')}
                            >
                              <IconCopy className="ico sm" />
                            </button>
                          </span>
                        </div>
                      </div>
                    );
                  }
                  if (entry.kind === 'tool') {
                    return renderToolLine(entry);
                  }
                  if (entry.kind === 'work_result') {
                    const workId = String(p.workId || '');
                    return (
                      <div key={entry.seq} className="bot-entry bot-entry-work">
                        <div className="bot-work-card">
                          <div className="bot-work-card-head">
                            <strong>工作会话 · {String(p.title || '未命名任务')}</strong>
                            <span className={`bot-work-badge st-${String(p.status || 'done')}`}>
                              {workStatusLabel(String(p.status || 'done'))}
                            </span>
                          </div>
                          {Boolean(p.projectPath) && (
                            <div className="bot-work-path">{String(p.projectPath)}</div>
                          )}
                          <div className="bot-work-summary">
                            <MarkdownView text={String(p.summary || '')} />
                          </div>
                          {workId && (
                            <div className="bot-work-card-actions">
                              <button
                                type="button"
                                className="wb-btn-ghost"
                                onClick={() => {
                                  setSideOpen(true);
                                  setTab('work');
                                  setSelectedWorkId(workId);
                                }}
                              >
                                在右侧任务面板查看
                              </button>
                              {onOpenWorkSession && Boolean(p.sessionId) && (
                                <button
                                  type="button"
                                  className="wb-btn-ghost"
                                  onClick={() => onOpenWorkSession(String(p.sessionId))}
                                >
                                  打开工作会话
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div key={entry.seq} className="bot-entry bot-entry-system">
                      <div className="bot-system-card">
                        {String(p.error || p.text || '系统消息')}
                      </div>
                    </div>
                  );
                })}

                {(running || streamingText || liveTool) && (
                  <div className="bot-entry bot-entry-assistant bot-entry-streaming">
                    <div className="bot-bubble-assistant is-streaming">
                      {streamingText && (
                        <div className="bot-entry-md">
                          <MarkdownView text={streamingText} streaming />
                        </div>
                      )}
                      {liveTool && showProcess ? (
                        <div className="bot-stream-status" role="status">
                          <span className="bot-tool-line-ico" aria-hidden="true">
                            <IconTerminal className="ico sm" />
                          </span>
                          <span className="bot-tool-line-verb">{botToolRunningLabel(liveTool.name)}</span>
                          {liveTool.detail && <span className="bot-tool-line-detail">{liveTool.detail}</span>}
                        </div>
                      ) : (
                        <div className="bot-stream-status" role="status">
                          <span className="bot-stream-spinner" aria-hidden="true" />
                          <span>{elapsedSec > 0 ? `${elapsedSec} 秒 · 处理中` : liveTool ? '处理中' : '正在思考…'}</span>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {pendingElsewhere.length > 0 && (
            <div className="bot-other-approval" role="status">
              <IconShieldAlert className="ico sm" />
              <span>其他对话有 {pendingElsewhere.length} 项等待你审批</span>
              <button
                type="button"
                className="wb-btn-ghost"
                onClick={() => selectChat(pendingElsewhere[0])}
              >
                去处理
              </button>
            </div>
          )}

          {approvalRequest && approvalRequest.approvalId !== dismissedApprovalId && (
            <div className="bot-approval-bar bot-approval-card" role="alert" aria-live="assertive">
              <div className="bot-approval-head">
                <BotAvatarBadge avatar={bot.avatar} name={bot.name} size={20} />
                <strong>{bot.name} 想要使用工具</strong>
                <span className="bot-approval-badge">等待你确认</span>
              </div>
              <div className="bot-approval-action-row">
                <IconShield className="ico sm" />
                <span className="bot-approval-action-name">{approvalRequest.action || approvalRequest.tool}</span>
                {approvalRequest.action && <code className="bot-approval-tool-code">{approvalRequest.tool}</code>}
              </div>
              <p className="bot-approval-ask">
                允许「{bot.name}」运行工具 <code>{approvalRequest.tool}</code> 吗？
              </p>
              {(approvalRequest.action || approvalRequest.target || approvalRequest.reason) && (
                <div className="bot-approval-meta">
                  {approvalRequest.action && <span>动作：{approvalRequest.action}</span>}
                  {approvalRequest.target && <span>目标：{approvalRequest.target}</span>}
                  {approvalRequest.reason && <span>原因：{approvalRequest.reason}</span>}
                </div>
              )}
              <span className="bot-approval-hint">10 分钟内未处理会自动拒绝，Bot 不会执行该操作</span>
              <div className="bot-approval-foot">
                <button
                  type="button"
                  className="bot-approval-dismiss"
                  onClick={() => setDismissedApprovalId(approvalRequest.approvalId)}
                >
                  不作回答，直接关闭
                </button>
                <div className="bot-approval-actions">
                  <button
                    type="button"
                    className="bot-approval-deny"
                    disabled={approvalBusy}
                    onClick={() => void handleApproval('deny')}
                  >
                    <IconClose className="ico sm" />
                    <span>拒绝</span>
                    <kbd>Esc</kbd>
                  </button>
                  <button
                    type="button"
                    className="bot-approval-allow"
                    disabled={approvalBusy}
                    onClick={() => void handleApproval('allow')}
                  >
                    <span className="bot-approval-btn-ico" aria-hidden="true">✓</span>
                    <span>{approvalBusy ? '提交中…' : '允许一次'}</span>
                  </button>
                  <button
                    type="button"
                    className="bot-approval-always"
                    disabled={approvalBusy || !canAlwaysAllowTool(approvalRequest.tool)}
                    title={
                      canAlwaysAllowTool(approvalRequest.tool)
                        ? '始终允许此工具：后续该工具的审批自动放行（可在右侧设置中移除）'
                        : 'SSH 操作不支持始终允许'
                    }
                    onClick={() => void handleApproval('allow', true)}
                  >
                    <span className="bot-approval-btn-ico" aria-hidden="true">✓</span>
                    <span>始终允许</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {chatError && (
            <p className="wb-error bot-chat-error" role="alert">
              {chatError}
            </p>
          )}

          <div className="bot-composer">
            {draftImages.length > 0 && (
              <div className="bot-draft-images">
                {draftImages.map((img) => (
                  <div key={img.localId} className="bot-draft-image" title={`${img.filename} · ${formatBytes(img.sizeBytes)}`}>
                    <img src={img.previewUrl} alt={img.filename} />
                    <button
                      type="button"
                      onClick={() => setDraftImages((prev) => prev.filter((item) => item.localId !== img.localId))}
                      title="移除图片"
                      aria-label={`移除 ${img.filename}`}
                    >
                      <IconClose className="ico sm" />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              className="bot-composer-input"
              rows={2}
              value={draft}
              disabled={bot.paused}
              placeholder={
                bot.paused
                  ? '该 Bot 已暂停，请先在右侧设置中恢复运行…'
                  : `给 ${bot.name} 发消息（Enter 发送，Shift+Enter 换行，可粘贴图片）…`
              }
              onChange={(e) => setDraft(e.target.value)}
              onPaste={(e) => void handleComposerPaste(e)}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
              }}
              onKeyDown={handleComposerKeyDown}
            />
            <div className="bot-composer-actions">
              <div className="bot-composer-left">
                <button
                  type="button"
                  className="bot-attach-btn"
                  disabled={bot.paused}
                  onClick={() => fileInputRef.current?.click()}
                  title="添加图片（也可以直接粘贴图片）"
                  aria-label="添加图片"
                >
                  <IconImage className="ico sm" />
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  multiple
                  hidden
                  onChange={(e) => {
                    void appendImages(Array.from(e.target.files || []));
                    e.target.value = '';
                  }}
                />
                <div className="bot-perm-anchor" ref={permAnchorRef}>
                  <button
                    type="button"
                    className={`permission-pill bot-perm-pill${activeChatLevel === 'full' ? ' full-access' : ''}`}
                    aria-haspopup="menu"
                    aria-expanded={permMenuOpen}
                    title={`当前权限模式：${botChatModeLabel(activeChatLevel)}，点击切换`}
                    onClick={togglePermMenu}
                  >
                    {botPermIcon(activeChatLevel)}
                    <span>{botChatModeLabel(activeChatLevel)}</span>
                    <IconChevronDown className="ico chevron" />
                  </button>
                  {permMenuOpen && (
                    <div
                      className="popover-card bot-perm-popover"
                      role="menu"
                      aria-label="权限模式"
                      style={permPos ? { position: 'fixed', left: permPos.left, bottom: permPos.bottom, top: 'auto' } : undefined}
                    >
                      <div className="bot-perm-head">
                        <span>权限模式</span>
                        <small>⇧→ 切换模式</small>
                      </div>
                      <div className="bot-perm-list">
                        {BOT_CHAT_MODES.map((opt, idx) => {
                          const chosen = activeChatLevel === opt.id;
                          return (
                            <Fragment key={opt.id}>
                              {opt.id === 'full' && <div className="bot-perm-divider" aria-hidden="true" />}
                              <button
                                type="button"
                                role="menuitemradio"
                                aria-checked={chosen}
                                className={`bot-perm-row${chosen ? ' chosen' : ''}${opt.id === 'full' ? ' danger' : ''}`}
                                onClick={() => void handleChatLevelChange(opt.id)}
                              >
                                <span className="bot-perm-row-icon">{botPermIcon(opt.id)}</span>
                                <span className="bot-perm-row-main">
                                  <strong>{opt.label}</strong>
                                </span>
                                <span className="bot-perm-row-side">
                                  {chosen ? (
                                    <span className="bot-perm-check" aria-hidden="true">
                                      ✓
                                    </span>
                                  ) : (
                                    <kbd>{idx + 1}</kbd>
                                  )}
                                </span>
                              </button>
                            </Fragment>
                          );
                        })}
                      </div>
                      <p className="bot-perm-foot">
                        {botChatModeOption(activeChatLevel).hint}；此模式决定 Bot 在工作区里的操作，派往项目的工作会话不会超过 Bot 的授权范围。
                      </p>
                    </div>
                  )}
                </div>
              </div>
              <div className="bot-composer-right">
                <div className="bot-model-anchor" ref={modelAnchorRef}>
                  <button
                    type="button"
                    className="bot-model-btn"
                    aria-haspopup="menu"
                    aria-expanded={modelMenuOpen}
                    title={`切换模型（当前：${currentModelLabel}）`}
                    disabled={modelSaving}
                    onClick={openModelMenu}
                  >
                    <span className="bot-model-dot" aria-hidden="true" />
                    <span className="bot-model-name">{currentModelLabel}</span>
                    <IconChevronDown className="ico chevron" />
                  </button>
                  {modelMenuOpen && (
                    <div
                      className={`popover-card bot-model-popover${modelGroups.length > 1 ? ' grouped' : ''}`}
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
                                  <span className="bot-model-group-icon" aria-hidden="true">
                                    {group.icon}
                                  </span>
                                  <span className="bot-model-group-name">{group.title}</span>
                                  <span className="bot-model-group-count">{group.models.length}</span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                        <div className="bot-model-list" role={modelGroups.length > 1 ? 'tabpanel' : undefined}>
                          {activeModelGroup ? (
                            activeModelGroup.models.length > 0 ? (
                              activeModelGroup.models.map((m) => renderModelRow(m, activeModelGroup.tone))
                            ) : (
                              <span className="bot-model-empty">该分组暂无可用模型</span>
                            )
                          ) : (
                            <span className="bot-model-empty">当前 Agent 暂无可用模型</span>
                          )}
                        </div>
                      </div>
                      <div className="bot-model-foot">切换后沿用当前对话历史，下一条消息起生效</div>
                    </div>
                  )}
                </div>
                {running ? (
                  <button
                    type="button"
                    className="wb-btn-ghost bot-stop-btn"
                    onClick={() => void handleCancel()}
                  >
                    <IconStop className="ico sm" />
                    <span>停止</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="wb-btn-accent bot-send-btn"
                    disabled={(!draft.trim() && draftImages.length === 0) || sending || bot.paused}
                    onClick={() => void handleSend()}
                  >
                    <IconSend className="ico sm" />
                    <span>{sending ? '发送中…' : '发送'}</span>
                  </button>
                )}
              </div>
            </div>
            {permError && (
              <p className="bot-perm-notice" role="alert">
                {permError}
              </p>
            )}
          </div>
        </div>

        {sideOpen && (
          <>
            <div
              className="bot-side-resizer"
              role="separator"
              aria-orientation="vertical"
              title="拖拽调整右侧面板宽度"
              onPointerDown={startSideResize}
            />
            <aside className="bot-ws-side" style={{ width: sideWidth }}>
            <div className="bot-ws-side-profile">
              <BotAvatarBadge avatar={bot.avatar} name={bot.name} size={46} />
              <strong>{bot.name}</strong>
              <span className="bot-ws-side-status">
                <span className={`status-dot ${statusKey}`} title={statusLabel} />
                <span>{statusLabel} · 本机</span>
              </span>
            </div>
            <div className="bot-ws-side-tabs" role="tablist" aria-label="Bot 右侧面板">
              {RIGHT_TABS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={tab === t.id ? 'active' : ''}
                  onClick={() => setTab(t.id)}
                >
                  {t.label}
                  {t.id === 'work' && works.length > 0 ? ` (${works.length})` : ''}
                  {t.id === 'routines' && botRoutines.length > 0 ? ` (${botRoutines.length})` : ''}
                </button>
              ))}
            </div>

            <div className="bot-ws-side-body">
              {tab === 'work' && (
                <>
                  <div className="bot-side-toolbar">
                    <small>派发给这个 Bot 的工作会话</small>
                    <button
                      type="button"
                      className="wb-btn-ghost"
                      disabled={worksRefreshing}
                      onClick={() => void refreshWorks()}
                      title="刷新任务列表"
                    >
                      <IconRefresh className="ico sm" />
                      <span>{worksRefreshing ? '刷新中…' : '刷新'}</span>
                    </button>
                  </div>
                  {works.length === 0 ? (
                    <div className="wb-empty">
                      <strong>暂无派发任务</strong>
                      当这个 Bot 在项目里启动工作会话后，会汇总在这里。
                    </div>
                  ) : (
                    <>
                      {selectedWork && (
                        <div className="bot-work-detail-card">
                          <div className="bot-work-card-head">
                            <strong>{selectedWork.title}</strong>
                            <button
                              type="button"
                              className="wb-btn-ghost"
                              onClick={() => setSelectedWorkId(null)}
                            >
                              关闭
                            </button>
                          </div>
                          <small className="bot-work-path">
                            {selectedWork.projectPath || '未指定路径'} · {workStatusLabel(selectedWork.status)}
                          </small>
                          <div className="bot-work-summary">
                            {selectedWork.summary ? (
                              <MarkdownView text={selectedWork.summary} />
                            ) : (
                              <span>任务正在执行中，尚未产生摘要。</span>
                            )}
                          </div>
                        </div>
                      )}
                      {works.map((w) => (
                        <button
                          key={w.id}
                          type="button"
                          className={`wb-list-card bot-work-list-btn ${selectedWorkId === w.id ? 'selected' : ''}`}
                          onClick={() => setSelectedWorkId((prev) => (prev === w.id ? null : w.id))}
                        >
                          <div className="wb-list-card-main">
                            <strong>{w.title}</strong>
                            <small>
                              {workStatusLabel(w.status)}
                              {w.projectPath ? ` · ${w.projectPath.split('/').pop()}` : ''}
                            </small>
                          </div>
                          <span className={`status-dot ${w.status === 'running' ? 'running' : w.status === 'done' ? 'done' : 'idle'}`} />
                        </button>
                      ))}
                    </>
                  )}
                </>
              )}

              {tab === 'memory' && (
                <>
                  <div className="bot-memory-doc">
                    <div className="bot-side-toolbar">
                      <small>ROLE.md（角色与长期指令）</small>
                      <button
                        type="button"
                        className="wb-btn-ghost"
                        disabled={!roleDirty || savingRole}
                        onClick={() => void handleSaveRole()}
                      >
                        {savingRole ? '保存中…' : '保存'}
                      </button>
                    </div>
                    <textarea
                      className="bot-memory-textarea"
                      rows={7}
                      value={roleDraft}
                      placeholder="描述这个 Bot 的身份、职责、语气与长期约定…"
                      onChange={(e) => {
                        setRoleDraft(e.target.value);
                        setRoleDirty(true);
                      }}
                    />
                  </div>
                  {memoryNotice && (
                    <small className="bot-side-notice" role="status">{memoryNotice}</small>
                  )}
                  <div className="bot-side-toolbar">
                    <small>记忆条目（{memories.length}）</small>
                  </div>
                  <div className="bot-memory-add-row">
                    <select
                      className="wb-input bot-memory-kind"
                      value={memKind}
                      aria-label="记忆类型"
                      onChange={(e) => setMemKind(e.target.value as BotMemoryRecord['kind'])}
                    >
                      {MEMORY_KIND_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </select>
                    <input
                      type="text"
                      className="wb-input"
                      placeholder="添加一条偏好或事实记忆…"
                      value={memInput}
                      onChange={(e) => setMemInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleAddMemory();
                      }}
                    />
                    <button type="button" className="wb-btn-ghost" onClick={() => void handleAddMemory()}>
                      添加
                    </button>
                  </div>
                  {memories.length === 0 ? (
                    <div className="wb-empty">暂无记忆条目。</div>
                  ) : (
                    memories.map((m) => (
                      <div key={m.id} className="wb-list-card">
                        <div className="wb-list-card-main">
                          <strong>{m.text}</strong>
                          <small>
                            {m.scope === 'global' ? '全局' : '项目'} · {MEMORY_KIND_LABEL[m.kind] || m.kind}
                          </small>
                        </div>
                        <button
                          type="button"
                          className="wb-btn-ghost"
                          onClick={async () => {
                            try {
                              await deleteMemory(m.id);
                              setMemories((prev) => prev.filter((item) => item.id !== m.id));
                            } catch (err) {
                              setMemoryNotice(err instanceof Error ? err.message : '删除记忆失败');
                            }
                          }}
                        >
                          删除
                        </button>
                      </div>
                    ))
                  )}
                </>
              )}

              {tab === 'files' && (
                <>
                  <div className="bot-side-toolbar">
                    <small>私有工作区（仅此 Bot 可见）</small>
                    <button
                      type="button"
                      className="wb-btn-ghost"
                      onClick={() => {
                        setFileCache({});
                        void loadFilesDir('');
                      }}
                      title="刷新根目录"
                    >
                      <IconRefresh className="ico sm" />
                      <span>刷新</span>
                    </button>
                  </div>
                  {fileError && <p className="wb-error">{fileError}</p>}
                  {filePreview ? (
                    <div className="bot-file-preview">
                      <div className="bot-file-preview-head">
                        <strong title={filePreview.path}>{filePreview.path}</strong>
                        <div style={{ display: 'flex', gap: 6 }}>
                          {!filePreview.loading && !filePreview.error && (
                            <button
                              type="button"
                              className="wb-btn-ghost"
                              onClick={() => void copyText(filePreview.content, '文件内容')}
                            >
                              复制
                            </button>
                          )}
                          <button
                            type="button"
                            className="wb-btn-ghost"
                            onClick={() => setFilePreview(null)}
                          >
                            关闭
                          </button>
                        </div>
                      </div>
                      {filePreview.loading ? (
                        <div className="wb-empty">正在读取文件…</div>
                      ) : filePreview.error ? (
                        <p className="wb-error">{filePreview.error}</p>
                      ) : (
                        <pre className="bot-file-preview-body">{filePreview.content}</pre>
                      )}
                    </div>
                  ) : !listFiles ? (
                    <div className="wb-empty">当前环境不支持浏览私有工作区文件。</div>
                  ) : (
                    <div className="bot-file-tree">
                      {(fileCache[''] || []).map((entry) => {
                        const renderDir = (dirPath: string, depth: number): ReactElement[] => {
                          const list = fileCache[dirPath] || [];
                          if (fileLoading[dirPath]) {
                            return [
                              <div key={`${dirPath}:loading`} className="bot-file-empty" style={{ paddingLeft: 10 + depth * 14 }}>
                                读取中…
                              </div>,
                            ];
                          }
                          if (list.length === 0) {
                            return [
                              <div key={`${dirPath}:empty`} className="bot-file-empty" style={{ paddingLeft: 10 + depth * 14 }}>
                                空目录
                              </div>,
                            ];
                          }
                          return list.flatMap((child) => {
                            const childPath = `${dirPath}/${child.name}`;
                            return renderEntry(child.name, childPath, child.kind, depth);
                          });
                        };
                        const renderEntry = (name: string, path: string, kind: string, depth: number): ReactElement[] => {
                          if (kind === 'directory') {
                            const open = fileExpanded.has(path);
                            return [
                              <button
                                key={path}
                                type="button"
                                className="bot-file-row"
                                style={{ paddingLeft: 10 + depth * 14 }}
                                onClick={() => toggleFileDir(path)}
                                title={path}
                              >
                                <IconChevronRight className={`ico sm bot-file-chevron${open ? ' open' : ''}`} />
                                {open ? <IconFolderOpen className="ico sm" /> : <IconFolder className="ico sm" />}
                                <span>{depth === 0 ? (name.startsWith('chat') ? chatDirLabel(name) : name) : name}</span>
                              </button>,
                              ...(open ? renderDir(path, depth + 1) : []),
                            ];
                          }
                          return [
                            <button
                              key={path}
                              type="button"
                              className={`bot-file-row${currentPreviewPath === path ? ' active' : ''}`}
                              style={{ paddingLeft: 10 + depth * 14 + 16 }}
                              onClick={() => void openFilePreview(path)}
                              title={path}
                            >
                              <IconFile className="ico sm" />
                              <span>{name}</span>
                            </button>,
                          ];
                        };
                        return renderEntry(entry.name, entry.name, entry.kind, 0);
                      })}
                      {fileLoading[''] && <div className="bot-file-empty">读取中…</div>}
                      {!fileLoading[''] && (fileCache[''] || []).length === 0 && (
                        <div className="wb-empty">
                          <strong>私有工作区为空</strong>
                          这个 Bot 在私有工作区里创建的文件会显示在这里。
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}

              {tab === 'routines' && (
                <>
                  <div className="bot-side-toolbar">
                    <small>绑定到此 Bot 的定时任务（{botRoutines.length}）</small>
                    {onOpenRoutinesPage && (
                      <button type="button" className="wb-btn-ghost" onClick={onOpenRoutinesPage}>
                        管理全部定时任务
                      </button>
                    )}
                  </div>
                  {routineNotice && <small className="bot-side-notice" role="status">{routineNotice}</small>}
                  {botRoutines.length === 0 ? (
                    <div className="wb-empty">
                      <strong>暂无定时任务</strong>
                      在「定时任务」页新建任务并在目标里选择这个 Bot 后会显示在这里。
                    </div>
                  ) : (
                    botRoutines.map((r) => (
                      <div key={r.id} className="wb-list-card bot-routine-card">
                        <div className="wb-list-card-main">
                          <strong>{r.name || '未命名任务'}</strong>
                          <small>
                            {r.schedule || '按计划运行'} · {r.enabled ? '已启用' : '已停用'}
                            {r.target?.projectNone ? ' · 无项目' : ''}
                          </small>
                        </div>
                        <div className="bot-routine-actions">
                          {onRunRoutine && (
                            <button
                              type="button"
                              className="wb-btn-ghost"
                              onClick={() => void handleRunBotRoutine(r)}
                              title="立即运行一次"
                            >
                              运行
                            </button>
                          )}
                          {onToggleRoutine && (
                            <button
                              type="button"
                              className="wb-btn-ghost"
                              onClick={() => void handleToggleBotRoutine(r)}
                            >
                              {r.enabled ? '停用' : '启用'}
                            </button>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </>
              )}

              {tab === 'channels' && (
                <>
                  <div className="wb-field">
                    <span className="wb-label">Bot 入口</span>
                    <div className="wb-list-card">
                      <div className="wb-list-card-main">
                        <strong>@{bot.handle}</strong>
                        <small>{bot.paused ? '已暂停，不会响应任何触发' : '运行中，可在对话、项目与群聊里触发'}</small>
                        <small>模型：{bot.model || '默认'} · 默认对话权限：{botChatModeLabel(bot.chatLevel)}</small>
                      </div>
                      <BotAvatarBadge avatar={bot.avatar} name={bot.name} size={34} />
                    </div>
                  </div>
                  <div className="wb-field">
                    <span className="wb-label">所在群聊（{botGroups.length}）</span>
                    {botGroups.length === 0 ? (
                      <small style={{ color: 'var(--dimmer)' }}>这个 Bot 还没有加入任何群聊。</small>
                    ) : (
                      botGroups.map((g) => (
                        <button
                          key={g.id}
                          type="button"
                          className="wb-list-card bot-channel-group"
                          onClick={() => onOpenGroup?.(g.id)}
                          disabled={!onOpenGroup}
                        >
                          <div className="wb-list-card-main">
                            <strong>{g.name}</strong>
                            <small>{g.members?.length ?? 0} 位成员 · 在群聊中 @{bot.handle} 可让它参与讨论</small>
                          </div>
                          <IconChevronRight className="ico sm" />
                        </button>
                      ))
                    )}
                  </div>
                  <div className="wb-field">
                    <span className="wb-label">触发方式</span>
                    <div className="wb-list-card">
                      <div className="wb-list-card-main">
                        <small>· 在 Bot 工作台直接对话</small>
                        <small>· 被项目工作会话或群聊 @ 唤醒</small>
                        <small>· 由绑定到此 Bot 的定时任务按计划触发</small>
                      </div>
                    </div>
                    <small style={{ color: 'var(--dimmer)' }}>
                      外部渠道（Webhook、IM 接入）暂未开放，后续接入后会在这里管理。
                    </small>
                  </div>
                </>
              )}

              {tab === 'settings' && (
                <>
                  <div className="wb-field">
                    <span className="wb-label">Bot 资料</span>
                    <div className="wb-list-card">
                      <div className="wb-list-card-main">
                        <strong>{bot.name}</strong>
                        <small>@{bot.handle}</small>
                        <small>
                          {bot.agentId || '未指定 Agent'}
                          {bot.model ? ` · ${bot.model}` : ''}
                        </small>
                        <small>默认对话权限：{botChatModeLabel(bot.chatLevel)}</small>
                      </div>
                      <BotAvatarBadge avatar={bot.avatar} name={bot.name} size={34} />
                    </div>
                    {bot.description && (
                      <small style={{ color: 'var(--dim)', lineHeight: 1.5 }}>{bot.description}</small>
                    )}
                  </div>

                  <div className="wb-field">
                    <label className="wb-label" htmlFor="bot-chat-level">默认对话权限</label>
                    <select
                      id="bot-chat-level"
                      className="wb-select"
                      value={activeChatLevel}
                      disabled={savingChatLevel}
                      onChange={(e) => void handleChatLevelChange(e.target.value as BotChatMode)}
                    >
                      {BOT_CHAT_MODES.map((mode) => (
                        <option key={mode.id} value={mode.id}>
                          {mode.label} — {mode.hint}
                        </option>
                      ))}
                    </select>
                    <small className="bot-chat-level-hint">
                      {activeChatLevel === 'read'
                        ? '只读：只查看与分析，不修改文件也不执行命令。'
                        : activeChatLevel === 'workspace'
                          ? '工作区访问：可读写 Bot 授权目录里的文件；执行命令、越权写入与敏感读取仍需你确认。'
                          : activeChatLevel === 'full'
                            ? '完全访问：授权范围内的操作直接执行，包括删除、强制推送等危险操作；越权、敏感文件、SSH 与电脑/浏览器操控仍会弹出审批条。'
                            : '自动审查：授权范围内的安全操作自动放行，危险命令、敏感读取、越权操作与 SSH 升级为人工审批。'}
                    </small>
                    {chatLevelNotice && <small className="bot-chat-level-notice">{chatLevelNotice}</small>}
                  </div>

                  {alwaysAllowTools.length > 0 && (
                    <div className="wb-field">
                      <span className="wb-label">始终允许的工具（{alwaysAllowTools.length}）</span>
                      <div className="bot-always-tools">
                        {alwaysAllowTools.map((tool) => (
                          <span key={tool} className="bot-always-tool">
                            <code>{tool}</code>
                            <button
                              type="button"
                              aria-label={`移除始终允许 ${tool}`}
                              title="移除后恢复逐项确认"
                              onClick={() => setAlwaysAllowTools(removeAlwaysAllowTool(bot.id, tool))}
                            >
                              <IconClose className="ico sm" />
                            </button>
                          </span>
                        ))}
                      </div>
                      <small className="bot-chat-level-hint">
                        这些工具再次请求审批时会自动允许；移除后恢复逐项确认。SSH 操作始终需要人工确认。
                      </small>
                    </div>
                  )}

                  <div className="wb-field">
                    <span className="wb-label">授权（{bot.grants.length}）</span>
                    {bot.grants.length === 0 ? (
                      <small style={{ color: 'var(--dimmer)' }}>未配置额外项目、文件夹、电脑或 SSH 授权。</small>
                    ) : (
                      bot.grants.map((g, i) => (
                        <div key={`${g.kind}:${g.target}:${i}`} className="wb-list-card">
                          <div className="wb-list-card-main">
                            <strong style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              {g.label || g.target}
                              {g.production && <span className="wb-badge-prod">生产</span>}
                            </strong>
                            <small>
                              {g.kind} · {GRANT_LEVEL_LABELS[g.level]}
                            </small>
                          </div>
                        </div>
                      ))
                    )}
                  </div>

                  <div className="wb-field">
                    <span className="wb-label">运行限额与协作</span>
                    <div className="wb-list-card">
                      <div className="wb-list-card-main">
                        <small>
                          并发 {bot.limits?.maxConcurrent ?? '不限'} · 每日 {bot.limits?.maxDaily ?? '不限'} · 时长{' '}
                          {bot.limits?.timeLimitMinutes ? `${bot.limits.timeLimitMinutes} 分钟` : '不限'} · 无人值守轮次{' '}
                          {bot.limits?.maxUnattendedRounds ?? '不限'}
                        </small>
                        <small>
                          {bot.paused ? '已暂停运行' : '运行中'} ·{' '}
                          {bot.collab?.acceptHandoffs ? '接收交接' : '不接收交接'}
                          {bot.collab?.private ? ' · 私有 Bot' : ''}
                          {bot.showWorkInProjects ? ' · 项目内展示工作会话' : ''}
                        </small>
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button type="button" className="wb-btn-ink" onClick={() => onEditBot(bot.id)}>
                      编辑 Bot
                    </button>
                    <button type="button" className="wb-btn-ghost" onClick={() => void handleTogglePause()}>
                      {bot.paused ? '恢复运行' : '暂停 Bot'}
                    </button>
                    <button
                      type="button"
                      className="wb-btn-ghost"
                      style={{ color: 'var(--red)' }}
                      onClick={() => void handleDelete()}
                    >
                      {confirmDelete ? '确认删除？' : '删除 Bot'}
                    </button>
                  </div>
                  {settingsNotice && <small style={{ color: 'var(--dim)' }}>{settingsNotice}</small>}
                  <div className="wb-footnote">
                    <span>修改头像、@handle、ROLE.md、Agent、授权、限额与协作设置请点「编辑 Bot」。</span>
                  </div>
                </>
              )}
            </div>
            </aside>
          </>
        )}
      </div>

      {renameTarget && (
        <div className="modal-backdrop" onClick={() => setRenameTarget(null)}>
          <div
            className="mini-dialog bot-chat-dialog"
            role="dialog"
            aria-label="重命名对话"
            onClick={(e) => e.stopPropagation()}
          >
            <h3>重命名对话</h3>
            <input
              type="text"
              className="wb-input"
              autoFocus
              maxLength={80}
              value={renameTarget.value}
              placeholder="输入对话名称（1–80 字）"
              onChange={(e) => setRenameTarget({ ...renameTarget, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void applyRenameChat();
                if (e.key === 'Escape') setRenameTarget(null);
              }}
            />
            {menuError && <p className="wb-error">{menuError}</p>}
            <div className="bot-chat-dialog-actions">
              <button type="button" className="wb-btn-ghost" onClick={() => setRenameTarget(null)}>
                取消
              </button>
              <button type="button" className="wb-btn-ink" onClick={() => void applyRenameChat()}>
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteTarget && (
        <div className="modal-backdrop" onClick={() => setDeleteTarget(null)}>
          <div
            className="mini-dialog bot-chat-dialog"
            role="dialog"
            aria-label="删除对话"
            onClick={(e) => e.stopPropagation()}
          >
            <h3>删除对话「{deleteTarget.title || '新对话'}」？</h3>
            <p className="bot-delete-warning">
              对话中的全部消息与图片会被永久删除，无法恢复；正在运行的任务会被取消。
            </p>
            {menuError && <p className="wb-error">{menuError}</p>}
            <div className="bot-chat-dialog-actions">
              <button type="button" className="wb-btn-ghost" onClick={() => setDeleteTarget(null)}>
                取消
              </button>
              <button type="button" className="wb-btn-ghost bot-danger-btn" onClick={() => void applyDeleteChat()}>
                删除对话
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
