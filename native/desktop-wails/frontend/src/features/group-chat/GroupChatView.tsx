/** 多 Bot 群聊主视图：共享上下文消息流、流式回复展示、@ 提及自动补全与回复对象切换。 */

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { MarkdownView } from '../../components/MarkdownView';
import { IconChevronDown, IconSend, IconSidebar, IconStop } from '../../components/Icons';
import type { GroupDetailData, GroupMember, GroupReplyMode, GroupTurn } from './types';
import './groupChat.css';

/** 群聊主视图属性。 */
interface Props {
  detail: GroupDetailData;
  loading: boolean;
  error: string;
  projectName?: string;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  onSend: (text: string) => Promise<unknown>;
  onStop: () => Promise<void>;
  onUpdateReplyMode: (mode: GroupReplyMode) => Promise<unknown>;
  onResolveApproval: (turn: GroupTurn, decision: 'allow_once' | 'deny') => Promise<void>;
  onRetryTurn?: (messageId: string, turnId: string) => void;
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

/** 取 Bot 名称首字符作为头像文字。 */
function avatarInitial(name: string): string {
  const clean = (name || '?').trim();
  return clean ? Array.from(clean)[0].toUpperCase() : '?';
}

/** 群成员头像叠放组件。 */
export function GroupAvatarStack({ members, size = 'md' }: { members: GroupMember[]; size?: 'sm' | 'md' }) {
  const shown = members.slice(0, 2);
  return (
    <span className={`group-avatar-stack ${size}`}>
      {shown.length === 0 && <span className={`group-avatar av-0 ${size}`}>?</span>}
      {shown.map((member, index) => (
        <span
          key={member.botId}
          className={`group-avatar av-${avatarTone(member.botId)} ${size}`}
          style={{ zIndex: 2 - index }}
          title={member.name}
        >
          {avatarInitial(member.name)}
        </span>
      ))}
    </span>
  );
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
      return '排队中';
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
    default:
      return turn.status || '';
  }
}

/** 渲染群聊消息流与底部输入区。 */
export function GroupChatView({
  detail, loading, error, projectName, sidebarCollapsed, onToggleSidebar,
  onSend, onStop, onUpdateReplyMode, onResolveApproval, onRetryTurn, onManageMembers,
}: Props) {
  const { group, messages } = detail;
  const members = group.members || [];
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [localError, setLocalError] = useState('');
  const [mention, setMention] = useState<MentionState | null>(null);
  const [replyMenuOpen, setReplyMenuOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const replyAnchorRef = useRef<HTMLDivElement>(null);
  const prevCountRef = useRef(0);

  const running = useMemo(() => {
    if (group.running) return true;
    return messages.some((message) => (message.turns || []).some((turn) => ['queued', 'running', 'waiting'].includes(turn.status)));
  }, [group.running, messages]);

  const replyLabel = useMemo(() => {
    if (group.replyMode.kind === 'all') return '所有 bots';
    if (group.replyMode.kind === 'mentions') return '仅在被提及时';
    const target = members.find((member) => member.botId === group.replyMode.botId);
    return target ? target.name : '已移除成员';
  }, [group.replyMode, members]);

  const mentionItems = useMemo(() => {
    if (!mention) return [];
    const q = mention.query.toLowerCase();
    const items: Array<{ key: string; label: string; sub: string; botId?: string; everyone?: boolean }> = [];
    for (const member of members) {
      if (!q || member.name.toLowerCase().includes(q)) {
        items.push({ key: member.botId, label: member.name, sub: `@${member.name}`, botId: member.botId });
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

  // 消息数量增加或贴近底部时自动滚动到底部，流式文本增长时不打断向上翻阅
  useEffect(() => {
    const host = scrollRef.current;
    if (!host) return;
    const grew = messages.length > prevCountRef.current;
    prevCountRef.current = messages.length;
    const nearBottom = host.scrollHeight - host.scrollTop - host.clientHeight < 160;
    if (grew || nearBottom) host.scrollTop = host.scrollHeight;
  }, [messages]);

  // 切换群聊时重置草稿与弹层
  useEffect(() => {
    setDraft('');
    setLocalError('');
    setMention(null);
    setReplyMenuOpen(false);
    prevCountRef.current = 0;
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

  async function submit() {
    const text = draft.trim();
    if (!text || sending || running || members.length === 0) return;
    setSending(true);
    setLocalError('');
    try {
      await onSend(text);
      setDraft('');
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
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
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

  return (
    <section className="group-chat" aria-label={`群聊 ${group.name}`}>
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
          <span className="group-member-count">成员 {members.length}</span>
          <button type="button" className="btn-outline sm" onClick={onManageMembers}>管理成员</button>
        </div>
      </header>

      <div className="group-chat-scroll" ref={scrollRef}>
        <div className="group-chat-inner">
          {messages.length === 0 && !loading && (
            <div className="group-empty">
              <GroupAvatarStack members={members} />
              <h3>{group.name}</h3>
              <p>
                这个群聊中的 Bot 共享同一份对话上下文。发消息时用 <code>@名称</code> 或 <code>@everyone</code> 指定成员回复；
                不 @ 时按下方「回复」设置决定谁来回答。Bot 回复中 @ 其他成员也会自动接话。
              </p>
            </div>
          )}
          {messages.map((message) => (
            <div className="group-msg" key={message.id}>
              <div className="group-user-row">
                <div className="group-user-bubble">{message.text}</div>
              </div>
              {Array.isArray(message.turns) && message.turns.length > 0 && (
                <div className="group-turns">
                  {message.turns.map((turn) => (
                    <article className={`group-turn st-${turn.status}`} key={turn.id}>
                      <span className={`group-avatar av-${avatarTone(turn.botId)}`} title={turn.botName}>
                        {avatarInitial(turn.botName)}
                      </span>
                      <div className="group-turn-main">
                        <div className="group-turn-head">
                          <strong>{turn.botName}</strong>
                          <span className="group-turn-meta">{turnStatusLabel(turn)}</span>
                          {turn.mentionedBy && (
                            <small className="group-mention-by">由 {turn.mentionedBy} @ 接话</small>
                          )}
                        </div>
                        {turn.text ? (
                          <div className="group-turn-body">
                            <MarkdownView text={turn.text} />
                          </div>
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
                            <span>{turn.status === 'waiting' ? '等待你的审批…' : '正在思考…'}</span>
                          </div>
                        )}
                        {turn.pendingApproval && turn.taskId && (
                          <div className="group-approval-card">
                            <span>
                              等待确认：{turn.pendingApproval.target || turn.pendingApproval.action || turn.pendingApproval.tool}
                            </span>
                            <div className="group-approval-actions">
                              <button type="button" className="btn-primary sm" onClick={() => void onResolveApproval(turn, 'allow_once')}>
                                允许一次
                              </button>
                              <button type="button" className="btn-ghost sm" onClick={() => void onResolveApproval(turn, 'deny')}>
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
                        {turn.status === 'failed' && turn.text && turn.error && (
                          <p className="group-turn-error">{turn.error}</p>
                        )}
                      </div>
                    </article>
                  ))}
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

      <div className="group-composer-wrap">
        <div className="group-composer">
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
                  ) : (
                    <span className={`group-avatar av-${avatarTone(item.botId || item.key)}`}>{avatarInitial(item.label)}</span>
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
                  ? '群成员正在回复，可点击停止或先输入下一条消息…'
                  : '给群聊发消息，@ 提及 bot'
            }
            onChange={(event) => handleDraftChange(event.target.value, event.target.selectionStart ?? event.target.value.length)}
            onKeyDown={handleKeyDown}
          />
          <div className="group-composer-foot">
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
                      <span className={`group-avatar sm av-${avatarTone(member.botId)}`}>{avatarInitial(member.name)}</span>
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
            <div className="group-composer-right">
              {running && (
                <button type="button" className="btn-outline sm group-stop-btn" onClick={() => void onStop()}>
                  <IconStop className="ico sm" />
                  <span>停止</span>
                </button>
              )}
              <button
                type="button"
                className="send-btn group-send-btn"
                disabled={!draft.trim() || running || sending || members.length === 0}
                onClick={() => void submit()}
                aria-label="发送"
                title="发送（Enter）"
              >
                <IconSend />
              </button>
            </div>
          </div>
        </div>
        {localError && <p className="bot-error" role="alert">{localError}</p>}
      </div>
    </section>
  );
}
