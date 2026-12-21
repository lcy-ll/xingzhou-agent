/** 多 Bot 群聊主视图：共享上下文消息流、流式回复展示、@ 提及自动补全与回复对象切换。 */

import { Fragment, useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import { engineCall } from '../../bridge';
import { MarkdownView } from '../../components/MarkdownView';
import { ReactionBar } from '../../components/ReactionBar';
import { IconChevronDown, IconChevronRight, IconClose, IconCopy, IconPlus, IconQuote, IconSend, IconSidebar, IconStop } from '../../components/Icons';
import { TurnNav, type TurnMarker } from '../../components/TurnNav';
import { filesToDraftImages } from '../../draftImages';
import type { DraftImage, ImageMeta } from '../../types';
import { CrewAvatar } from '../crew-avatars/CrewAvatar';
import { CrewAvatarModal } from '../crew-avatars/CrewAvatarPicker';
import { BotAvatarBadge } from '../bots/BotAvatarBadge';
import { WerewolfPanel } from './WerewolfPanel';
import { MahjongPanel } from './MahjongPanel';
import type { GroupDetailData, GroupDiscussion, GroupInfo, GroupMember, GroupMessage, GroupReplyMode, GroupReplyTo, GroupStance, GroupTurn } from './types';
import './groupChat.css';

/** 群聊主视图属性。 */
interface Props {
  detail: GroupDetailData;
  loading: boolean;
  error: string;
  projectName?: string;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  onSend: (text: string, images: DraftImage[], replyTo: GroupReplyTo | null) => Promise<unknown>;
  onCompactContext: () => Promise<GroupInfo | null>;
  onStop: () => Promise<void>;
  onUpdateReplyMode: (mode: GroupReplyMode) => Promise<unknown>;
  onUpdateDiscussion: (discussion: GroupDiscussion) => Promise<unknown>;
  onResolveApproval: (turn: GroupTurn, decision: 'allow_once' | 'deny') => Promise<void>;
  onRetryTurn?: (messageId: string, turnId: string) => void;
  onReactTurn?: (messageId: string, turnId: string, reaction: string) => void;
  onDiscussionAction?: (messageId: string, action: 'pause' | 'resume' | 'end') => Promise<void> | void;
  onManageMembers: () => void;
}

interface MentionState {
  start: number;
  end: number;
  query: string;
  index: number;
}

/** 根据标识生成稳定的头像配色序号。 */
export function avatarTone(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return hash % 6;
}

/** 群成员宫格头像组件（支持 1～9 人自适应 1/2/3 列宫格，如 4 人 2×2、6 人 3×2、9 人 3×3）。 */
export function GroupAvatarStack({
  members,
  size = 'md',
}: {
  members: GroupMember[];
  size?: 'sm' | 'md' | 'lg';
}) {
  const shown = members.slice(0, 9);
  const cols = shown.length <= 1 ? 1 : shown.length <= 4 ? 2 : 3;
  const cellPx =
    size === 'sm'
      ? cols === 1
        ? 17
        : cols === 2
          ? 9
          : 6
      : size === 'lg'
        ? cols === 1
          ? 42
          : cols === 2
            ? 23
            : 15
        : cols === 1
          ? 26
          : cols === 2
            ? 14
            : 10;
  const label = members.length > 0 ? members.map((m) => m.name).join('、') : '暂无成员';

  return (
    <span
      className={`group-avatar-grid ${size}`}
      data-cols={cols}
      title={label}
      aria-label={`群成员：${label}`}
    >
      {shown.length === 0 ? (
        <span className="group-avatar-empty">?</span>
      ) : (
        shown.map((member) =>
          member.avatar ? (
            <BotAvatarBadge
              key={member.botId}
              avatar={member.avatar}
              name={member.name}
              size={cellPx}
              className="group-avatar-cell"
            />
          ) : (
            <CrewAvatar
              key={member.botId}
              botId={member.botId}
              size={cellPx}
              className="group-avatar-cell"
              title={member.name}
            />
          ),
        )
      )}
    </span>
  );
}

/** 计算用户发言面向的对象：只统计首发轮次，不含 Bot 之间自动接话追加的轮次。 */
function userAddresseeLabel(message: GroupMessage, members: GroupMember[]): string {
  const ids = new Set<string>();
  const names: string[] = [];
  for (const turn of message.turns || []) {
    if (turn.mentionedBy || turn.readFrom || ids.has(turn.botId)) continue;
    ids.add(turn.botId);
    names.push(turn.botName);
  }
  if (ids.size === 0) return '';
  const toAll = members.length > 1 && ids.size === members.length && members.every((member) => ids.has(member.botId));
  if (toAll) return message.discussion ? '你 向 全体成员 发起讨论' : '你 向 全体成员 说';
  return `你 向 ${names.join('、')} 说`;
}

/** 用户消息上方显示这条发言面向的对象。 */
function UserAddresseeLine({ message, members }: { message: GroupMessage; members: GroupMember[] }) {
  const label = userAddresseeLabel(message, members);
  if (!label) return null;
  return <div className="group-user-target">{label}</div>;
}

/** 计算 Bot 这一轮回复面向的对象，并标出它是否继续向其他成员提问。 */
function turnAddressee(turn: GroupTurn, message: GroupMessage): { label: string; ask: boolean } {
  const asks: string[] = [];
  const seen = new Set<string>();
  const lastByBot = new Map<string, string>();
  for (const item of message.turns || []) {
    if (item.mentionedById) {
      const source = lastByBot.get(item.mentionedById);
      if (source === turn.id && item.botId !== turn.botId && !seen.has(item.botId)) {
        seen.add(item.botId);
        asks.push(item.botName);
      }
    }
    lastByBot.set(item.botId, item.id);
  }
  const parts: string[] = [];
  const replyTo = turn.mentionedBy || turn.readFrom;
  if (replyTo) parts.push(`向 ${replyTo} 说`);
  else if (message.discussion) parts.push('向 全体成员 说');
  else parts.push('向 你 说');
  if (asks.length > 0) parts.push(`向 ${asks.join('、')} 提问`);
  return { label: parts.join(' · '), ask: asks.length > 0 };
}

/** 格式化 Bot 回复耗时。 */
function formatDuration(ms?: number): string {
  if (ms == null || !Number.isFinite(ms)) return '';
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1).replace(/\.0$/, '') : Math.round(seconds)}s`;
  return `${Math.floor(seconds / 60)}m${Math.round(seconds % 60)}s`;
}

/** 生成轮次状态文案。 */
function turnStatusLabel(turn: GroupTurn): string {
  switch (turn.status) {
    case 'queued':
      return turn.discussionRound ? '等待发言' : '排队中';
    case 'running':
      return '正在思考…';
    case 'waiting':
      return '等待审批';
    case 'completed': {
      const duration = formatDuration(turn.durationMs);
      return duration ? `工作了 ${duration}` : '已完成';
    }
    case 'failed':
      return '回复失败';
    case 'cancelled':
      return '已停止';
    case 'interrupted':
      return '已中断';
    case 'skipped':
      return '未发言';
    default:
      return turn.status || '';
  }
}

const MAX_GROUP_IMAGES = 4;

/** 将结构化立场转换为简短标签文案。 */
function stanceLabel(stance?: GroupStance): string {
  if (!stance) return '';
  switch (stance.kind) {
    case 'propose':
      return `提议 ${stance.proposalId || ''}`.trim();
    case 'agree':
      return `同意 ${stance.proposalId || ''}`.trim();
    case 'disagree':
      return '反对';
    case 'abstain':
      return '弃权';
    default:
      return '';
  }
}

/** 回到消息顶部 / 回到最新消息使用的小箭头图标。 */
function ArrowIcon({ dir }: { dir: 'up' | 'down' }) {
  return (
    <svg className="ico sm" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {dir === 'up' ? <path d="M10 15.5V4.5M5 9.5l5-5 5 5" /> : <path d="M10 4.5v11M5 10.5l5 5 5-5" />}
    </svg>
  );
}

/** 将时间戳格式化为 HH:mm。 */
function formatClock(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

const groupImageCache = new Map<string, string>();

/** 按需加载群聊消息图片（存储归属群聊 ID），返回 data URL。 */
async function loadGroupImage(groupId: string, imageId: string): Promise<string | null> {
  const key = `${groupId}:${imageId}`;
  const cached = groupImageCache.get(key);
  if (cached) return cached;
  try {
    const res = await engineCall<{ mediaType: string; dataBase64: string }>('image.get', { chatId: groupId, imageId });
    if (!res?.dataBase64) return null;
    const url = `data:${res.mediaType || 'image/png'};base64,${res.dataBase64}`;
    if (groupImageCache.size > 60) {
      const oldest = groupImageCache.keys().next().value;
      if (oldest) groupImageCache.delete(oldest);
    }
    groupImageCache.set(key, url);
    return url;
  } catch {
    return null;
  }
}

/** 群聊历史消息中的图片缩略图，点击可放大查看。 */
function GroupImageThumb({ groupId, meta }: { groupId: string; meta: ImageMeta }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(false);
  useEffect(() => {
    let alive = true;
    void loadGroupImage(groupId, meta.id).then((url) => {
      if (!alive) return;
      if (url) setSrc(url);
      else setFailed(true);
    });
    return () => { alive = false; };
  }, [groupId, meta.id]);
  if (failed) return <span className="group-image-failed">图片不可用</span>;
  if (!src) return <span className="group-image-loading" aria-hidden="true" />;
  return (
    <>
      <button type="button" className="group-image-thumb" onClick={() => setZoom(true)} title="点击放大">
        <img src={src} alt="图片附件" />
      </button>
      {zoom && (
        <div className="group-image-lightbox" role="dialog" aria-label="查看图片" onClick={() => setZoom(false)}>
          <img src={src} alt="图片附件" />
        </div>
      )}
    </>
  );
}

/** 将引用或摘要文本压缩为单行短文本。 */
function plainExcerpt(text: string, limit: number): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

/** 从群聊消息中提取每轮提问与最后一条回复摘要，用于左侧轮次导航条。 */
function extractGroupMarkers(messages: GroupMessage[]): TurnMarker[] {
  const markers: TurnMarker[] = [];
  for (const message of messages) {
    if (message.author !== 'user') continue;
    const parts: string[] = [];
    if (message.quote) parts.push(`引用 ${message.quote.speaker}`);
    if (message.text?.trim()) parts.push(message.text.trim());
    else if (message.images?.length) parts.push(`[${message.images.length} 张图片]`);
    else if (message.quote) parts.push(message.quote.text);
    const answered = [...(message.turns || [])].reverse().find((turn) => turn.text?.trim());
    markers.push({
      id: message.id,
      index: markers.length + 1,
      question: plainExcerpt(parts.join('：'), 60) || '（空消息）',
      answer: answered ? plainExcerpt(answered.text, 76) : '',
    });
  }
  return markers;
}

/** 渲染群聊消息流与底部输入区。 */
export function GroupChatView({
  detail, loading, error, projectName, sidebarCollapsed, onToggleSidebar,
  onSend, onCompactContext, onStop, onUpdateReplyMode, onUpdateDiscussion, onResolveApproval, onRetryTurn, onReactTurn, onDiscussionAction, onManageMembers,
}: Props) {
  const { group, messages } = detail;
  const members = group.members || [];
  const [draft, setDraft] = useState('');
  const [draftImages, setDraftImages] = useState<DraftImage[]>([]);
  const [quoteTarget, setQuoteTarget] = useState<{ messageId: string; turnId?: string; speaker: string; excerpt: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [resolvingTurnId, setResolvingTurnId] = useState<string | null>(null);
  const [localError, setLocalError] = useState('');
  const [mention, setMention] = useState<MentionState | null>(null);
  const [replyMenuOpen, setReplyMenuOpen] = useState(false);
  const [updatingDiscussion, setUpdatingDiscussion] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [compactOpen, setCompactOpen] = useState(false);
  const [collapsedTurns, setCollapsedTurns] = useState<Record<string, boolean>>({});
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const [showJump, setShowJump] = useState(false);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [avatarTarget, setAvatarTarget] = useState<{ id: string; name: string } | null>(null);
  const [werewolfOpen, setWerewolfOpen] = useState(false);
  const [mahjongOpen, setMahjongOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const replyAnchorRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const prevCountRef = useRef(0);
  const stickToBottomRef = useRef(true);
  const isComposingRef = useRef(false);
  const compositionEndedAtRef = useRef(0);
  const turns = useMemo(() => extractGroupMarkers(messages), [messages]);

  const running = useMemo(() => {
    if (group.running) return true;
    return messages.some((message) => (message.turns || []).some((turn) => ['queued', 'running', 'waiting'].includes(turn.status)));
  }, [group.running, messages]);

  // 审批提交中禁止重复点击，避免在轮询刷新前连续发送审批决策。
  const resolveTurnApproval = async (turn: GroupTurn, decision: 'allow_once' | 'deny') => {
    if (resolvingTurnId) return;
    setResolvingTurnId(turn.id);
    try {
      await onResolveApproval(turn, decision);
    } finally {
      setResolvingTurnId(null);
    }
  };

  // 当前可控制（暂停/继续/结束）的讨论消息：取最近一条尚未结束的讨论。
  const activeDiscussionMessage = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (!message.discussion) continue;
      if (message.discussionOutcome === 'consensus' || message.discussionOutcome === 'different_views' || message.discussionOutcome === 'ended') continue;
      const hasActiveTurn = (message.turns || []).some((turn) => ['queued', 'running', 'waiting'].includes(turn.status));
      if (message.discussionPaused || hasActiveTurn) return message;
    }
    return null;
  }, [messages]);

  const replyLabel = useMemo(() => {
    if (group.replyMode.kind === 'all') return '所有 bots';
    if (group.replyMode.kind === 'mentions') return '仅在被提及时';
    const target = members.find((member) => member.botId === group.replyMode.botId);
    return target ? target.name : '已移除成员';
  }, [group.replyMode, members]);

  const discussion = group.discussion;
  const discussionMode = !discussion?.enabled ? 'default' : discussion.mode === 'independent' ? 'independent' : 'sequential';
  const discussionRounds = Math.min(5, Math.max(1, discussion?.rounds || 1));
  const discussionOrderText = useMemo(() => {
    if (!discussion?.enabled) return '';
    const byId = new Map(members.map((member) => [member.botId, member.name]));
    const names: string[] = [];
    for (const id of discussion.order || []) {
      const name = byId.get(id);
      if (name && !names.includes(name)) names.push(name);
    }
    for (const member of members) {
      if (!discussion.order?.includes(member.botId) && !names.includes(member.name)) names.push(member.name);
    }
    return names.join(' → ');
  }, [discussion, members]);

  const mentionItems = useMemo(() => {
    if (!mention) return [];
    const q = mention.query.toLowerCase();
    const items: Array<{ key: string; label: string; sub: string; botId?: string; everyone?: boolean; avatar?: GroupMember['avatar'] }> = [];
    for (const member of members) {
      if (!q || member.name.toLowerCase().includes(q)) {
        items.push({ key: member.botId, label: member.name, sub: `@${member.name}`, botId: member.botId, avatar: member.avatar });
      }
    }
    if (!q || 'everyone'.includes(q) || '所有'.includes(mention.query) || '全部'.includes(mention.query)) {
      items.push({ key: '__everyone__', label: '@everyone', sub: '所有 bots', everyone: true });
    }
    return items;
  }, [mention, members]);

  // 点击外部关闭回复对象菜单
  useEffect(() => {
    if (!replyMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (replyAnchorRef.current && !replyAnchorRef.current.contains(event.target as Node)) {
        setReplyMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [replyMenuOpen]);

  // 首次打开或停留在底部时自动跟随最新消息与流式文本，向上翻阅历史时不强行跳回底部
  useEffect(() => {
    const host = scrollRef.current;
    if (!host) return;
    prevCountRef.current = messages.length;
    if (stickToBottomRef.current) {
      host.scrollTop = host.scrollHeight;
      setShowJump(false);
      setActiveTurnId(turns.length > 0 ? turns[turns.length - 1].id : null);
    }
  }, [messages, turns]);

  // 图片、Markdown 等异步内容撑高消息流时，若用户仍在底部则继续保持贴底
  useEffect(() => {
    const host = scrollRef.current;
    const inner = host?.firstElementChild;
    if (!host || !inner || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current) host.scrollTop = host.scrollHeight;
    });
    observer.observe(inner);
    return () => observer.disconnect();
  }, [group.id]);

  // 监听滚动：更新贴底状态、显示「回到最新消息」按钮并高亮当前轮次锚点
  function handleScroll() {
    const host = scrollRef.current;
    if (!host) return;
    const dist = host.scrollHeight - host.scrollTop - host.clientHeight;
    stickToBottomRef.current = dist < 160;
    setShowJump(dist > 180);
    const hostTop = host.getBoundingClientRect().top;
    const topThreshold = host.scrollTop + 60;
    let current = turns[0]?.id ?? null;
    for (const turn of turns) {
      const el = host.querySelector(`[data-message-id="${turn.id}"]`) as HTMLElement | null;
      if (!el) continue;
      const top = el.getBoundingClientRect().top - hostTop + host.scrollTop;
      if (top <= topThreshold) current = turn.id;
    }
    if (current) setActiveTurnId(current);
  }

  function jumpToLatest() {
    const host = scrollRef.current;
    if (host) host.scrollTop = host.scrollHeight;
    stickToBottomRef.current = true;
    setShowJump(false);
  }

  // 跳转到左侧轮次锚点或某条消息顶部，并暂时暂停自动贴底
  function jumpToMessage(messageId: string) {
    const host = scrollRef.current;
    const el = host?.querySelector(`[data-message-id="${messageId}"]`) as HTMLElement | null;
    if (!host || !el) return;
    stickToBottomRef.current = false;
    const top = el.getBoundingClientRect().top - host.getBoundingClientRect().top + host.scrollTop;
    host.scrollTop = Math.max(0, top - 12);
    setActiveTurnId(messageId);
  }

  function jumpToMessageTop(messageId: string) {
    jumpToMessage(messageId);
  }

  // 折叠/展开单个 Bot 回复正文（保留审批与产物文件）
  function toggleTurnCollapsed(turnId: string) {
    setCollapsedTurns((prev) => ({ ...prev, [turnId]: !prev[turnId] }));
  }

  // 复制 Bot 回复全文并提供短暂「已复制」反馈
  async function copyTurnText(turn: GroupTurn) {
    const text = turn.text || '';
    if (!text) return;
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        document.body.removeChild(area);
      }
      setCopiedTurnId(turn.id);
      window.setTimeout(() => setCopiedTurnId((prev) => (prev === turn.id ? null : prev)), 1200);
    } catch {
      setLocalError('复制失败，请手动选择文本复制。');
    }
  }

  // 切换群聊时重置草稿与弹层
  useEffect(() => {
    setDraft('');
    setDraftImages([]);
    setQuoteTarget(null);
    setLocalError('');
    setMention(null);
    setReplyMenuOpen(false);
    setCollapsedTurns({});
    setCopiedTurnId(null);
    setShowJump(false);
    setActiveTurnId(null);
    prevCountRef.current = 0;
    stickToBottomRef.current = true;
    isComposingRef.current = false;
    compositionEndedAtRef.current = 0;
    const host = scrollRef.current;
    if (host) host.scrollTop = host.scrollHeight;
  }, [group.id]);

  /** 根据光标位置检测 @ 提及输入，返回触发状态或 null。 */
  function detectMention(value: string, caret: number): MentionState | null {
    const before = value.slice(0, caret);
    const at = before.lastIndexOf('@');
    if (at < 0) return null;
    const prev = at > 0 ? before[at - 1] : '';
    if (prev && !/[\s(（,，。:：;；]/.test(prev)) return null;
    const query = before.slice(at + 1);
    if (/[\s@]/.test(query)) return null;
    return { start: at, end: caret, query, index: 0 };
  }

  function handleDraftChange(value: string, caret: number) {
    setDraft(value);
    setLocalError('');
    const next = detectMention(value, caret);
    setMention(next ? { ...next, index: 0 } : null);
  }

  /** 将选中的 @ 成员写回输入框。 */
  function applyMention(item: { label: string; everyone?: boolean }) {
    if (!mention) return;
    const token = item.everyone ? '@everyone ' : `@${item.label} `;
    const next = draft.slice(0, mention.start) + token + draft.slice(mention.end);
    const caret = mention.start + token.length;
    setDraft(next);
    setMention(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  }

  // 将选择或粘贴的图片文件转为待发图片草稿，最多 4 张
  async function appendImages(files: File[]) {
    if (files.length === 0) return;
    const remaining = MAX_GROUP_IMAGES - draftImages.length;
    if (remaining <= 0) {
      setLocalError('一条群聊消息最多发送 4 张图片。');
      return;
    }
    const { valid, error } = await filesToDraftImages(files.slice(0, remaining));
    if (files.length > remaining) setLocalError('一条群聊消息最多发送 4 张图片，已保留前 4 张。');
    else if (error) setLocalError(error);
    if (valid.length > 0) setDraftImages((prev) => [...prev, ...valid].slice(0, MAX_GROUP_IMAGES));
  }

  // 拦截剪贴板图片粘贴
  async function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const items = Array.from(event.clipboardData?.items || []);
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length === 0) return;
    event.preventDefault();
    await appendImages(files);
  }

  // 选择引用某条消息或某个 Bot 回复，在输入区上方展示引用条
  function pickQuote(messageId: string, speaker: string, text: string, turnId?: string) {
    setQuoteTarget({ messageId, turnId, speaker, excerpt: plainExcerpt(text, 90) || '（暂无内容）' });
    setLocalError('');
    textareaRef.current?.focus();
  }

  async function submit() {
    const text = draft.trim();
    if ((!text && draftImages.length === 0) || sending || members.length === 0) return;
    const replyTo: GroupReplyTo | null = quoteTarget
      ? { messageId: quoteTarget.messageId, ...(quoteTarget.turnId ? { turnId: quoteTarget.turnId } : {}) }
      : null;
    setSending(true);
    setLocalError('');
    try {
      await onSend(text, draftImages, replyTo);
      setDraft('');
      setDraftImages([]);
      setQuoteTarget(null);
      setMention(null);
      requestAnimationFrame(() => {
        const host = scrollRef.current;
        if (host) host.scrollTop = host.scrollHeight;
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // 输入法组合输入期间（包括按回车确认候选词）不触发 @ 补全或发送消息。
    const native = event.nativeEvent;
    const isImeEvent =
      native.isComposing ||
      native.keyCode === 229 ||
      event.key === 'Process' ||
      isComposingRef.current ||
      performance.now() - compositionEndedAtRef.current < 80;
    if (isImeEvent) return;
    if (mention && mentionItems.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setMention({ ...mention, index: (mention.index + 1) % mentionItems.length });
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setMention({ ...mention, index: (mention.index - 1 + mentionItems.length) % mentionItems.length });
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const item = mentionItems[Math.min(mention.index, mentionItems.length - 1)];
        if (item) applyMention(item);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setMention(null);
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void submit();
    }
  }

  async function chooseReplyMode(mode: GroupReplyMode) {
    setReplyMenuOpen(false);
    try {
      await onUpdateReplyMode(mode);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  }

  async function chooseDiscussionMode(value: string) {
    if (updatingDiscussion) return;
    const mode = value === 'independent' ? 'independent' : value === 'sequential' ? 'sequential' : 'default';
    const order = discussion?.order?.length ? discussion.order : members.map((member) => member.botId);
    const rounds = discussion?.rounds && discussion.rounds >= 1 ? discussion.rounds : 1;
    setUpdatingDiscussion(true);
    setLocalError('');
    try {
      await onUpdateDiscussion({
        enabled: mode !== 'default',
        mode: mode === 'independent' ? 'independent' : 'sequential',
        order,
        rounds,
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setUpdatingDiscussion(false);
    }
  }

  // 头部直接调整讨论轮数：保留当前讨论方式与发言顺序，新消息立即按新轮数生效。
  async function chooseDiscussionRounds(value: number) {
    if (updatingDiscussion || !discussion?.enabled) return;
    const rounds = Math.min(5, Math.max(1, Math.round(value)));
    if (!Number.isFinite(rounds) || rounds === discussionRounds) return;
    const order = discussion.order?.length ? discussion.order : members.map((member) => member.botId);
    setUpdatingDiscussion(true);
    setLocalError('');
    try {
      await onUpdateDiscussion({
        enabled: true,
        mode: discussion.mode === 'independent' ? 'independent' : 'sequential',
        order,
        rounds,
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setUpdatingDiscussion(false);
    }
  }

  // 强制压缩群聊上下文：已压缩消息只保留摘要，原始消息仍留在界面中可回看。
  const handleCompactContext = async () => {
    if (compacting) return;
    setCompacting(true);
    setLocalError('');
    try {
      await onCompactContext();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setCompacting(false);
    }
  };

  const compactedSummary = group.compactedSummary || '';

  return (
    <section className="group-chat" aria-label={`群聊 ${group.name}`}>
      <TurnNav turns={turns} activeTurnId={activeTurnId} onJump={jumpToMessage} />
      <header className="group-chat-head wails-drag">
        <div className="group-head-left wails-no-drag">
          {sidebarCollapsed && (
            <button type="button" className="icon-btn" onClick={onToggleSidebar} title="展开侧边栏" aria-label="展开侧边栏">
              <IconSidebar />
            </button>
          )}
          <GroupAvatarStack members={members} />
          <div className="group-head-title">
            <h2>{group.name}</h2>
            <small title={members.map((m) => m.name).join('、')}>
              {projectName ? `${projectName} · ` : ''}
              {members.length > 0 ? members.map((m) => m.name).join('、') : '暂无成员'}
            </small>
          </div>
        </div>
        <div className="group-head-actions wails-no-drag">
          <label className="group-discussion-switch" title="切换讨论方式，新消息立即生效">
            <span>讨论方式</span>
            <select
              className={`group-discussion-select ${discussionMode !== 'default' ? 'is-active' : ''}`}
              aria-label="讨论方式"
              value={discussionMode}
              disabled={updatingDiscussion}
              onChange={(event) => void chooseDiscussionMode(event.target.value)}
            >
              <option value="default">默认发言</option>
              <option value="sequential">轮流发言</option>
              <option value="independent">独立评议</option>
            </select>
          </label>
          {discussionMode !== 'default' && (
            <label className="group-discussion-switch group-discussion-rounds-head" title="切换讨论轮数，新消息立即生效">
              <span>轮数</span>
              <select
                className="group-discussion-select group-discussion-rounds-select"
                aria-label="讨论轮数"
                value={discussionRounds}
                disabled={updatingDiscussion}
                onChange={(event) => void chooseDiscussionRounds(Number(event.target.value))}
              >
                {[1, 2, 3, 4, 5].map((n) => (
                  <option key={n} value={n}>{n} 轮</option>
                ))}
              </select>
            </label>
          )}
          {!group.projectId && (
            <button
              type="button"
              className="btn-outline sm ww-entry-btn"
              onClick={() => setWerewolfOpen(true)}
              title="群聊 AI 狼人杀（仅未绑定项目的群聊）"
            >
              狼人杀
            </button>
          )}
          {!group.projectId && (
            <button
              type="button"
              className="btn-outline sm mj-entry-btn"
              onClick={() => setMahjongOpen(true)}
              title="行舟麻将 · 四川麻将血战到底（你 vs 三位 AI，仅未绑定项目的群聊）"
            >
              麻将
            </button>
          )}
          <button
            type="button"
            className="btn-outline sm group-compact-btn"
            disabled={compacting || running || messages.length === 0}
            onClick={() => void handleCompactContext()}
            title="把此前的群聊记录强制压缩为前情摘要，减少后续每次请求的上下文长度；原始消息仍可在界面回看"
          >
            {compacting ? '压缩中…' : '压缩上下文'}
          </button>
          <button type="button" className="btn-outline sm" onClick={onManageMembers}>管理成员</button>
        </div>
      </header>

      <div className="group-chat-scroll" ref={scrollRef} onScroll={handleScroll}>
        <div className="group-chat-inner">
          {messages.length === 0 && !loading && (
            <div className="group-empty">
              <GroupAvatarStack members={members} size="lg" />
              <h3>{group.name}</h3>
              <p>
                这个群聊中的 Bot 共享同一份对话上下文。发消息时用 <code>@名称</code> 或 <code>@everyone</code> 指定成员回复；
                不 @ 时按下方「回复」设置决定谁来回答。Bot 回复中 @ 其他成员也会自动接话。
              </p>
            </div>
          )}
          {compactedSummary && (
            <div className={`group-compact-notice ${compactOpen ? 'open' : ''}`}>
              <button
                type="button"
                className="group-compact-head"
                aria-expanded={compactOpen}
                onClick={() => setCompactOpen((open) => !open)}
              >
                <IconChevronRight className={`ico sm group-turn-chevron ${compactOpen ? 'open' : ''}`} />
                <span className="group-compact-title">
                  上下文已强制压缩 · 覆盖 {group.compactedMessages ?? 0} 条消息
                  {group.compactedAt ? ` · ${formatClock(group.compactedAt)}` : ''}
                </span>
                <em>{compactOpen ? '收起摘要' : '查看摘要'}</em>
              </button>
              {compactOpen && <pre className="group-compact-body">{compactedSummary}</pre>}
            </div>
          )}
          {messages.map((message) => (
            <div className="group-msg" key={message.id} data-message-id={message.id}>
              <div className="group-user-row">
                <div className="group-user-stack">
                  <UserAddresseeLine message={message} members={members} />
                  {message.quote && (
                    <div className="group-msg-quote">
                      <span>引用 {message.quote.speaker}</span>
                      <p>{message.quote.text}</p>
                    </div>
                  )}
                  {Array.isArray(message.images) && message.images.length > 0 && (
                    <div className="group-user-images">
                      {message.images.map((meta) => (
                        <GroupImageThumb key={meta.id} groupId={group.id} meta={meta} />
                      ))}
                    </div>
                  )}
                  {message.text && <div className="group-user-bubble">{message.text}</div>}
                  <button
                    type="button"
                    className="group-quote-btn user"
                    onClick={() => pickQuote(
                      message.id,
                      '你',
                      message.text || (message.images?.length ? `（图片消息 ${message.images.length} 张）` : ''),
                    )}
                  >
                    引用
                  </button>
                </div>
              </div>
              {Array.isArray(message.turns) && message.turns.length > 0 && (
                <div className="group-turns">
                  {message.turns.map((turn) => {
                    const collapsed = Boolean(collapsedTurns[turn.id]);
                    const addressee = turnAddressee(turn, message);
                    return (
                      <Fragment key={turn.id}>
                        {turn.discussionRound && turn.discussionPosition === 1 && (
                          <div className="group-discussion-line" data-discussion-round={turn.discussionRound}>
                            <span>
                              第 {turn.discussionRound} 轮讨论
                              {turn.discussionTotal ? ` · ${turn.discussionTotal} 位按顺序发言` : ''}
                            </span>
                          </div>
                        )}
                        {turn.mentionedBy && (
                          <div className="group-handoff-line" data-handoff="ask">
                            <span>{turn.mentionedBy} 向 {turn.botName} 提问</span>
                          </div>
                        )}
                        {turn.readFrom && (
                          <div className="group-handoff-line" data-handoff="read">
                            <span>{turn.botName} 已读 {turn.readFrom} 的回复</span>
                          </div>
                        )}
                        <article className={`group-turn st-${turn.status} ${collapsed ? 'collapsed' : ''}`}>
                          {(() => {
                            const turnMember = members.find((m) => m.botId === turn.botId);
                            return turnMember?.avatar ? (
                              <BotAvatarBadge
                                avatar={turnMember.avatar}
                                name={turn.botName}
                                size={30}
                                className="group-turn-avatar"
                              />
                            ) : (
                              <CrewAvatar
                                botId={turn.botId}
                                size={30}
                                className="group-turn-avatar"
                                title={`${turn.botName}（点击更换船员头像）`}
                                onClick={() => setAvatarTarget({ id: turn.botId, name: turn.botName })}
                              />
                            );
                          })()}
                          <div className="group-turn-main">
                            <div className="group-turn-head">
                              <strong>{turn.botName}</strong>
                              <span
                                className={`group-turn-target ${addressee.ask ? 'is-ask' : ''}`}
                                title={addressee.label}
                              >
                                {addressee.label}
                              </span>
                              {turn.discussionRound ? (
                                <span className="group-turn-order">
                                  第 {turn.discussionRound} 轮 · {turn.discussionPosition}/{turn.discussionTotal} 位
                                </span>
                              ) : null}
                              {turn.stance && stanceLabel(turn.stance) ? (
                                <span
                                  className={`group-stance-tag st-${turn.stance.kind}`}
                                  title={turn.stance.proposal || turn.stance.summary || ''}
                                >
                                  {stanceLabel(turn.stance)}
                                </span>
                              ) : null}
                              <button
                                type="button"
                                className="group-turn-status-btn"
                                onClick={() => toggleTurnCollapsed(turn.id)}
                                title={collapsed ? '展开回复' : '收起回复'}
                                aria-expanded={!collapsed}
                              >
                                <span className={`group-turn-meta ${turn.status === 'cancelled' || turn.status === 'interrupted' ? 'is-stopped' : ''}`}>{turnStatusLabel(turn)}</span>
                                <IconChevronRight className={`ico sm group-turn-chevron ${collapsed ? '' : 'open'}`} />
                              </button>
                            </div>
                            {!collapsed && (turn.text ? (
                              <div className="group-turn-body">
                                <MarkdownView text={turn.text} />
                              </div>
                            ) : turn.status === 'skipped' ? (
                              // skipped 目前只由引擎共识提前收口写入（finishGroupTurnLocked 收口循环 rest.Status = "skipped"），
                              // 引擎不在 turn.error 里重复原因，文案按消息级 discussionOutcome 取，避免前端替引擎猜原因。
                              <p className="group-turn-skip-note">
                                {message.discussionOutcome === 'consensus'
                                  ? '全员已在此前轮次达成一致，本轮不再重复发言'
                                  : '本轮讨论已收口，本席位无需继续发言'}
                              </p>
                            ) : turn.status === 'failed' || turn.status === 'cancelled' || turn.status === 'interrupted' ? (
                              <div className="group-turn-error-row">
                                <p className="group-turn-error">{turn.error || turnStatusLabel(turn)}</p>
                                {onRetryTurn && (
                                  <button
                                    type="button"
                                    className="btn-ghost sm"
                                    onClick={() => onRetryTurn(message.id, turn.id)}
                                  >
                                    重试
                                  </button>
                                )}
                              </div>
                            ) : (
                              <div className="group-turn-pending">
                                <span className="group-typing-dots" aria-hidden="true"><i /><i /><i /></span>
                                <span>{turn.status === 'waiting'
                                  ? '等待你的审批…'
                                  : turn.status === 'queued'
                                    ? (turn.discussionRound ? '等待轮到发言…' : '排队等待中…')
                                    : (turn.discussionRound ? '正在思考并准备发言…' : '正在思考…')}</span>
                              </div>
                            ))}
                            {turn.pendingApproval && turn.taskId && (
                              <div className="group-approval-card">
                                <span>
                                  等待确认：{turn.pendingApproval.target || turn.pendingApproval.action || turn.pendingApproval.tool}
                                </span>
                                <div className="group-approval-actions">
                                  <button
                                    type="button"
                                    className="btn-primary sm"
                                    disabled={resolvingTurnId === turn.id}
                                    onClick={() => void resolveTurnApproval(turn, 'allow_once')}
                                  >
                                    {resolvingTurnId === turn.id ? '提交中…' : '允许一次'}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-ghost sm"
                                    disabled={resolvingTurnId === turn.id}
                                    onClick={() => void resolveTurnApproval(turn, 'deny')}
                                  >
                                    拒绝
                                  </button>
                                </div>
                              </div>
                            )}
                            {turn.files && turn.files.length > 0 && (
                              <div className="group-turn-files">
                                {turn.files.map((path) => (
                                  <span key={path} className="files-pill" title={path}>{path}</span>
                                ))}
                              </div>
                            )}
                            {!collapsed && turn.status === 'failed' && turn.text && turn.error && (
                              <p className="group-turn-error">{turn.error}</p>
                            )}
                            <div className="group-turn-actions">
                              {turn.text && (
                                <button
                                  type="button"
                                  className="group-turn-action"
                                  onClick={() => void copyTurnText(turn)}
                                  title="复制回复"
                                  aria-label="复制回复"
                                >
                                  <IconCopy className="ico sm" />
                                  {copiedTurnId === turn.id && <span className="group-action-hint">已复制</span>}
                                </button>
                              )}
                              {turn.text && (
                                <button
                                  type="button"
                                  className="group-turn-action group-quote-btn"
                                  onClick={() => pickQuote(message.id, turn.botName, turn.text, turn.id)}
                                  title="引用这条回复"
                                  aria-label="引用"
                                >
                                  <IconQuote className="ico sm" />
                                </button>
                              )}
                              <button
                                type="button"
                                className="group-turn-action"
                                onClick={() => jumpToMessageTop(message.id)}
                                title="回到这条消息顶部"
                                aria-label="回到这条消息顶部"
                              >
                                <ArrowIcon dir="up" />
                              </button>
                              {turn.updatedAt && (
                                <span className="group-turn-time">{formatClock(turn.updatedAt)}</span>
                              )}
                            </div>
                            {onReactTurn && turn.text && (
                              <div className={`group-turn-reactions ${turn.reaction ? 'has-feedback' : ''}`}>
                                <ReactionBar
                                  reaction={turn.reaction || ''}
                                  onChange={(reaction) => onReactTurn(message.id, turn.id, reaction)}
                                />
                              </div>
                            )}
                          </div>
                        </article>
                      </Fragment>
                    );
                  })}
                  {message.discussionPaused && !message.discussionOutcome ? (
                    <div className="group-handoff-line paused" data-discussion-paused="true">
                      <span>讨论已暂停，可在下方继续讨论或结束讨论</span>
                    </div>
                  ) : null}
                  {message.discussionOutcome && message.conclusion ? (
                    <div className="group-discussion-outcome" data-outcome={message.discussionOutcome}>
                      <strong>{message.discussionOutcome === 'consensus' ? '达成共识' : message.discussionOutcome === 'ended' ? '讨论已结束' : '讨论结论'}</strong>
                      <p>{message.conclusion}</p>
                    </div>
                  ) : null}
                  {message.pausedAfter ? (
                    <div className="group-handoff-line paused">
                      <span>已自动接话 {message.pausedAfter} 次，回复可继续</span>
                    </div>
                  ) : null}
                </div>
              )}
              {message.author === 'user' && (!message.turns || message.turns.length === 0) && (
                <div className="group-turn-hint">未提及任何 Bot，本条消息不会触发回复（可切换「回复：所有 bots」或 @ 成员）。</div>
              )}
            </div>
          ))}
          {loading && messages.length === 0 && <div className="group-loading">正在加载群聊…</div>}
        </div>
      </div>

      {error && <p className="group-chat-error" role="alert">{error}</p>}

      {showJump && (
        <button
          type="button"
          className="group-jump-latest"
          onClick={jumpToLatest}
          title="回到最新消息"
          aria-label="回到最新消息"
        >
          <ArrowIcon dir="down" />
        </button>
      )}

      <div className="group-composer-wrap">
        <div className="group-composer">
          {quoteTarget && (
            <div className="group-quote-strip">
              <span className="group-quote-strip-label">引用 {quoteTarget.speaker}</span>
              <span className="group-quote-strip-text">{quoteTarget.excerpt}</span>
              <button
                type="button"
                className="group-quote-remove"
                onClick={() => setQuoteTarget(null)}
                title="取消引用"
                aria-label="取消引用"
              >
                <IconClose className="ico sm" />
              </button>
            </div>
          )}
          {draftImages.length > 0 && (
            <div className="group-composer-images">
              {draftImages.map((img) => (
                <div key={img.localId} className="group-composer-image">
                  <img src={img.previewUrl} alt={img.filename} />
                  <button
                    type="button"
                    onClick={() => setDraftImages((prev) => prev.filter((item) => item.localId !== img.localId))}
                    title="移除图片"
                    aria-label="移除图片"
                  >
                    <IconClose className="ico sm" />
                  </button>
                </div>
              ))}
            </div>
          )}
          {mention && mentionItems.length > 0 && (
            <div className="group-mention-popup" role="listbox" aria-label="提及群成员">
              {mentionItems.map((item, idx) => (
                <button
                  key={item.key}
                  type="button"
                  role="option"
                  aria-selected={idx === mention.index}
                  className={`group-mention-item ${idx === mention.index ? 'active' : ''}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => applyMention(item)}
                >
                  {item.everyone ? (
                    <span className="group-avatar av-4">@</span>
                  ) : item.avatar ? (
                    <BotAvatarBadge avatar={item.avatar} name={item.label} size={22} />
                  ) : (
                    <CrewAvatar botId={item.botId || item.key} size={22} title={item.label} />
                  )}
                  <span className="group-mention-name">{item.label}</span>
                  <small>{item.sub}</small>
                </button>
              ))}
            </div>
          )}
          <textarea
            ref={textareaRef}
            className="group-composer-input"
            rows={2}
            value={draft}
            placeholder={
              members.length === 0
                ? '群聊暂无可用 Bot，请先点右上角「管理成员」添加'
                : running
                  ? (discussion?.enabled
                    ? '顺序讨论进行中，仍可继续发消息或粘贴图片（Enter 发送，Shift+Enter 换行）…'
                    : '群成员正在回复，仍可继续发消息或粘贴图片（Enter 发送，Shift+Enter 换行）…')
                  : (discussion?.enabled
                    ? `抛出一个问题，按顺序讨论：${discussionOrderText}（Enter 发送，Shift+Enter 换行）`
                    : '给群聊发消息，@ 提及 bot，可粘贴图片（Enter 发送，Shift+Enter 换行）')
            }
            onChange={(event) => handleDraftChange(event.target.value, event.target.selectionStart ?? event.target.value.length)}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
              compositionEndedAtRef.current = performance.now();
            }}
            onKeyDown={handleKeyDown}
            onPaste={(event) => void handlePaste(event)}
          />
          <div className="group-composer-foot">
            <div className="group-composer-left">
            <button
              type="button"
              className="group-attach-btn"
              onClick={() => fileInputRef.current?.click()}
              title="添加图片（也可以直接粘贴图片）"
              aria-label="添加图片"
            >
              <IconPlus className="ico sm" />
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              multiple
              hidden
              onChange={(event) => {
                void appendImages(Array.from(event.target.files || []));
                event.target.value = '';
              }}
            />
            {discussion?.enabled ? (
              <span
                className="group-discussion-chip"
                title={`按顺序轮流讨论：${discussionOrderText}${discussion.rounds > 1 ? `，共 ${discussion.rounds} 轮` : ''}（可在顶部选择轮数，或在「管理成员」中调整顺序与轮数）`}
              >
                讨论：{discussionOrderText}{discussion.rounds > 1 ? ` · ${discussion.rounds} 轮` : ''}
              </span>
            ) : (
            <div className="group-reply-anchor" ref={replyAnchorRef}>
              <button
                type="button"
                className="group-reply-btn"
                onClick={() => setReplyMenuOpen((open) => !open)}
                aria-expanded={replyMenuOpen}
              >
                <span>回复：{replyLabel}</span>
                <IconChevronDown className="ico sm" />
              </button>
              {replyMenuOpen && (
                <div className="group-reply-menu" role="menu" aria-label="谁来回复你的消息">
                  <div className="group-reply-head">谁来回复你的消息</div>
                  {members.map((member) => (
                    <button
                      key={member.botId}
                      type="button"
                      role="menuitemradio"
                      aria-checked={group.replyMode.kind === 'bot' && group.replyMode.botId === member.botId}
                      className={`group-reply-option ${group.replyMode.kind === 'bot' && group.replyMode.botId === member.botId ? 'chosen' : ''}`}
                      onClick={() => void chooseReplyMode({ kind: 'bot', botId: member.botId })}
                    >
                      {member.avatar ? (
                        <BotAvatarBadge avatar={member.avatar} name={member.name} size={20} />
                      ) : (
                        <CrewAvatar botId={member.botId} size={20} title={member.name} />
                      )}
                      <span>{member.name}</span>
                      {group.replyMode.kind === 'bot' && group.replyMode.botId === member.botId && <span className="group-check">✓</span>}
                    </button>
                  ))}
                  <div className="menu-divider" />
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={group.replyMode.kind === 'all'}
                    className={`group-reply-option ${group.replyMode.kind === 'all' ? 'chosen' : ''}`}
                    onClick={() => void chooseReplyMode({ kind: 'all' })}
                  >
                    <span>所有 bots</span>
                    {group.replyMode.kind === 'all' && <span className="group-check">✓</span>}
                  </button>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={group.replyMode.kind === 'mentions'}
                    className={`group-reply-option ${group.replyMode.kind === 'mentions' ? 'chosen' : ''}`}
                    onClick={() => void chooseReplyMode({ kind: 'mentions' })}
                  >
                    <span>仅在被提及时</span>
                    {group.replyMode.kind === 'mentions' && <span className="group-check">✓</span>}
                  </button>
                </div>
              )}
            </div>
            )}
            </div>
            <div className="group-composer-right">
              {activeDiscussionMessage && onDiscussionAction && (
                <>
                  {activeDiscussionMessage.discussionPaused ? (
                    <button
                      type="button"
                      className="btn-outline sm group-discussion-control"
                      onClick={() => void onDiscussionAction(activeDiscussionMessage.id, 'resume')}
                    >
                      继续讨论
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn-outline sm group-discussion-control"
                      onClick={() => void onDiscussionAction(activeDiscussionMessage.id, 'pause')}
                    >
                      暂停讨论
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-ghost sm group-discussion-control danger-text"
                    onClick={() => void onDiscussionAction(activeDiscussionMessage.id, 'end')}
                  >
                    结束讨论
                  </button>
                </>
              )}
              {running && (
                <button type="button" className="btn-outline sm group-stop-btn" onClick={() => void onStop()}>
                  <IconStop className="ico sm" />
                  <span>停止</span>
                </button>
              )}
              <button
                type="button"
                className="send-btn group-send-btn"
                disabled={(!draft.trim() && draftImages.length === 0) || sending || members.length === 0}
                onClick={() => void submit()}
                aria-label="发送"
                title="发送（Enter；可粘贴图片）"
              >
                <IconSend />
              </button>
            </div>
          </div>
        </div>
        {localError && <p className="bot-error" role="alert">{localError}</p>}
      </div>
      {avatarTarget && (
        <CrewAvatarModal
          botId={avatarTarget.id}
          botName={avatarTarget.name}
          onClose={() => setAvatarTarget(null)}
        />
      )}
      {werewolfOpen && (
        <WerewolfPanel
          groupId={group.id}
          groupName={group.name}
          projectId={group.projectId ?? null}
          members={members}
          onEditMembers={() => {
            setWerewolfOpen(false);
            onManageMembers();
          }}
          onClose={() => setWerewolfOpen(false)}
        />
      )}
      {mahjongOpen && (
        <MahjongPanel
          groupName={group.name}
          members={members}
          onClose={() => setMahjongOpen(false)}
        />
      )}
    </section>
  );
}
