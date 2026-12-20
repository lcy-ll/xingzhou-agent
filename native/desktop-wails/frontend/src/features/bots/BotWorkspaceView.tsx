/** Bot 工作台：顶栏、多对话切换条、完整流式对话区（user/assistant/tool/work_result/system）与右侧 6 标签面板。 */

import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import { MarkdownView } from '../../components/MarkdownView';
import { IconClose, IconImage, IconSend, IconStop } from '../../components/Icons';
import { filesToDraftImages } from '../../draftImages';
import { formatBytes } from '../../format';
import type { DraftImage } from '../../types';
import { BotAvatarBadge } from './BotAvatarBadge';
import './botImages.css';
import {
  GRANT_LEVEL_LABELS,
  type BotChatImageMeta,
  type BotChatRecord,
  type BotMemoryRecord,
  type BotRecord,
  type BotRightTab,
  type BotStreamEvent,
  type BotUpdateInput,
  type BotWorkRecord,
  type ChatCancelResult,
  type ChatHistoryResult,
  type ChatSendResult,
  type ThreadEntry,
} from './types';

interface Props {
  bot: BotRecord;
  initialTab?: BotRightTab;
  initialChatId?: string;
  listChats: (botId: string) => Promise<BotChatRecord[]>;
  createChat: (botId: string, title: string) => Promise<BotChatRecord>;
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
  onUpdateBot: (input: BotUpdateInput) => Promise<BotRecord>;
  onDeleteBot: (id: string) => Promise<void>;
  onEditBot: (botId: string) => void;
  onDeleted: () => void;
}

const RIGHT_TABS: { id: BotRightTab; label: string }[] = [
  { id: 'work', label: '任务' },
  { id: 'memory', label: '记忆' },
  { id: 'files', label: '文件' },
  { id: 'routines', label: '例行' },
  { id: 'channels', label: '渠道' },
  { id: 'settings', label: '设置' },
];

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

export function BotWorkspaceView({
  bot,
  initialTab = 'work',
  initialChatId,
  listChats,
  createChat,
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
  onUpdateBot,
  onDeleteBot,
  onEditBot,
  onDeleted,
}: Props) {
  const [sideOpen, setSideOpen] = useState(true);
  const [tab, setTab] = useState<BotRightTab>(initialTab);
  const [chats, setChats] = useState<BotChatRecord[]>([]);
  const [activeChatId, setActiveChatId] = useState<string>(bot.defaultChatId || '');
  const [entries, setEntries] = useState<ThreadEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyTick, setHistoryTick] = useState(0);
  const [running, setRunning] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [liveTool, setLiveTool] = useState<{ name: string; status: string; detail?: string } | null>(null);
  const [chatError, setChatError] = useState('');
  const [approvalRequest, setApprovalRequest] = useState<PendingApprovalView | null>(null);
  const [draft, setDraft] = useState('');
  const [draftImages, setDraftImages] = useState<DraftImage[]>([]);
  const [sending, setSending] = useState(false);
  const [works, setWorks] = useState<BotWorkRecord[]>([]);
  const [selectedWorkId, setSelectedWorkId] = useState<string | null>(null);
  const [memories, setMemories] = useState<BotMemoryRecord[]>([]);
  const [memInput, setMemInput] = useState('');
  const [settingsNotice, setSettingsNotice] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);

  // 侧栏子入口切换（主对话 / 设置与授权）时同步右侧面板标签。
  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  // 侧栏切换对话时同步当前对话；同一 Bot 内由外部 chatId 驱动。
  useEffect(() => {
    if (initialChatId) setActiveChatId(initialChatId);
  }, [initialChatId, bot.id]);

  // 切换 Bot 时拉取聊天 / 工作 / 记忆列表并重置默认对话。
  useEffect(() => {
    let alive = true;
    setActiveChatId(initialChatId || bot.defaultChatId || '');
    setSelectedWorkId(null);
    setChatError('');
    setDraftImages([]);
    setSettingsNotice('');
    setConfirmDelete(false);
    setApprovalRequest(null);
    setStreamingText('');
    setLiveTool(null);
    void Promise.all([listChats(bot.id), listWork(bot.id), listMemory(bot.id)]).then(([c, w, m]) => {
      if (!alive) return;
      setChats(c);
      setWorks(w);
      setMemories(m);
      setActiveChatId((prev) => prev || c[0]?.id || '');
    });
    return () => {
      alive = false;
    };
  }, [bot.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // 切换对话时拉取 thread_entries 历史。
  useEffect(() => {
    const targetChatId = activeChatId || bot.defaultChatId;
    if (!targetChatId) return;
    let alive = true;
    setHistoryLoading(true);
    setChatError('');
    setApprovalRequest(null);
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
        if (chunk) setStreamingText((prev) => prev + chunk);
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
        setStreamingText('');
        setLiveTool(null);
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
        setStreamingText('');
        setLiveTool(null);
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

  // 自动滚动至最新消息
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries.length, streamingText, liveTool]);

  const activeChat = chats.find((c) => c.id === (activeChatId || bot.defaultChatId));
  const activeChatLevel = activeChat?.level || bot.chatLevel || 'read';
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
    const created = await createChat(bot.id, `对话 ${chats.length + 1}`);
    setChats((prev) => [...prev, created]);
    setActiveChatId(created.id);
    setDraftImages([]);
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

  const handleApproval = async (decision: 'allow' | 'deny') => {
    const pending = approvalRequest;
    if (!pending) return;
    setChatError('');
    try {
      await resolveApproval(bot.id, pending.approvalId, decision);
      setApprovalRequest((prev) => (prev && prev.approvalId === pending.approvalId ? null : prev));
    } catch (err) {
      setChatError(err instanceof Error ? err.message : '提交审批决策失败');
    }
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposingRef.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const handleAddMemory = async () => {
    const text = memInput.trim();
    if (!text) return;
    const saved = await addMemory(bot.id, text, 'fact');
    setMemories((prev) => [saved, ...prev]);
    setMemInput('');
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

  // 工具调用记录只在引擎内部留痕，不展示在对话线程中。
  const visibleEntries = entries.filter((entry) => entry.kind !== 'tool');
  const selectedWork = selectedWorkId ? works.find((w) => w.id === selectedWorkId) || null : null;

  return (
    <div className="bot-ws-shell">
      <header className="bot-ws-header">
        <div className="bot-ws-identity">
          <BotAvatarBadge avatar={bot.avatar} name={bot.name} size={28} />
          <strong>{bot.name}</strong>
          <small>@{bot.handle}</small>
          <span className={`status-dot ${statusKey}`} title={statusLabel} />
          <small>{statusLabel}</small>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="wb-btn-ghost" onClick={() => onEditBot(bot.id)}>
            编辑 Bot
          </button>
          <button type="button" className="wb-btn-ghost" onClick={() => void handleNewChat()}>
            ＋ 新对话
          </button>
          <button
            type="button"
            className="wb-btn-ghost"
            onClick={() => setSideOpen((v) => !v)}
          >
            {sideOpen ? '收起面板' : '展开面板'}
          </button>
        </div>
      </header>

      <div className="bot-ws-chats-strip" role="tablist" aria-label="Bot 对话列表">
        {chats.length === 0 ? (
          <button type="button" className="bot-ws-chat-pill active">
            主对话
          </button>
        ) : (
          chats.map((c) => (
            <button
              key={c.id}
              type="button"
              className={`bot-ws-chat-pill ${activeChatId === c.id ? 'active' : ''}`}
              onClick={() => {
                setActiveChatId(c.id);
                setDraftImages([]);
              }}
            >
              {c.kind === 'main' ? '主对话' : c.title}
            </button>
          ))
        )}
      </div>

      <div className={`bot-ws-body ${sideOpen ? '' : 'no-side'}`}>
        <div className="bot-ws-main bot-chat-pane">
          <div className="bot-chat-scroll" ref={scrollRef}>
            {historyLoading ? (
              <div className="wb-empty">正在加载对话历史…</div>
            ) : visibleEntries.length === 0 && !running && !streamingText ? (
              <div className="wb-empty">
                <strong>{bot.name}（@{bot.handle}）已就绪</strong>
                {bot.description || '还没有填写 ROLE.md 简介。直接输入消息开始对话，或让它启动已授权项目的工作会话。'}
              </div>
            ) : (
              <div className="bot-chat-list">
                {visibleEntries.map((entry) => {
                  const p = entry.payload || {};
                  if (entry.kind === 'user') {
                    const entryImages = (Array.isArray(p.images) ? p.images : []).filter(
                      (item): item is BotChatImageMeta =>
                        Boolean(item && typeof item === 'object' && typeof (item as BotChatImageMeta).id === 'string'),
                    );
                    return (
                      <div key={entry.seq} className="bot-entry bot-entry-user">
                        <span className="bot-entry-time bot-entry-user-time">{formatEntryClock(entry.createdAt)}</span>
                        <div className={`bot-bubble-user ${entryImages.length > 0 && !String(p.text || '').trim() ? 'has-only-images' : ''}`}>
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
                        <BotAvatarBadge avatar={bot.avatar} name={bot.name} size={24} />
                        <div className="bot-bubble-assistant">
                          <div className="bot-entry-head">
                            <strong>{bot.name}</strong>
                            {Boolean(p.partial) && <span className="bot-entry-badge">已停止（部分输出）</span>}
                            <span className="bot-entry-time">{formatEntryClock(entry.createdAt)}</span>
                          </div>
                          <div className="bot-entry-md">
                            <MarkdownView text={String(p.text || '')} />
                          </div>
                        </div>
                      </div>
                    );
                  }
                  if (entry.kind === 'tool') {
                    return null;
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
                  <div className="bot-entry bot-entry-assistant">
                    <BotAvatarBadge avatar={bot.avatar} name={bot.name} size={24} />
                    <div className="bot-bubble-assistant is-streaming">
                      <div className="bot-entry-head">
                        <strong>{bot.name}</strong>
                        <span className="bot-entry-badge">
                          {liveTool ? `正在调用 ${liveTool.name}…` : '正在思考…'}
                        </span>
                      </div>
                      {streamingText ? (
                        <div className="bot-entry-md">
                          <MarkdownView text={streamingText} />
                        </div>
                      ) : (
                        <div className="bot-thinking-line">等待回复中…</div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {approvalRequest && (
            <div className="bot-approval-bar" role="alert">
              <div className="bot-approval-info">
                <strong>需要你审批：{approvalRequest.tool}</strong>
                <small>
                  {[approvalRequest.action, approvalRequest.target, approvalRequest.reason]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
              </div>
              <div className="bot-approval-actions">
                <button type="button" className="wb-btn-ghost" onClick={() => void handleApproval('deny')}>
                  拒绝
                </button>
                <button type="button" className="wb-btn-ink" onClick={() => void handleApproval('allow')}>
                  允许本次
                </button>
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
                <small className="bot-composer-hint">
                  {bot.model || '默认模型'} · 权限：{GRANT_LEVEL_LABELS[activeChatLevel]}
                </small>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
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
          </div>
        </div>

        {sideOpen && (
          <aside className="bot-ws-side">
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
                </button>
              ))}
            </div>

            <div className="bot-ws-side-body">
              {tab === 'work' &&
                (works.length === 0 ? (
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
                ))}

              {tab === 'memory' && (
                <>
                  <div style={{ display: 'flex', gap: 6 }}>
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
                          <small>{m.scope === 'global' ? '全局' : '项目'} · {m.kind}</small>
                        </div>
                        <button
                          type="button"
                          className="wb-btn-ghost"
                          onClick={async () => {
                            await deleteMemory(m.id);
                            setMemories((prev) => prev.filter((item) => item.id !== m.id));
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
                <div className="wb-empty">
                  <strong>私有工作区</strong>
                  该 Bot 拥有独立私有工作文件夹，后续阶段接入文件浏览与预览。
                </div>
              )}

              {tab === 'routines' && (
                <div className="wb-empty">
                  <strong>例行任务</strong>
                  绑定到此 Bot 的定时任务将在「例行」页统一管理。
                </div>
              )}

              {tab === 'channels' && (
                <div className="wb-empty">
                  <strong>入口与触发</strong>
                  渠道与 Webhook 接入建好后会在这里管理。
                </div>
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
                        <small>默认对话权限：{GRANT_LEVEL_LABELS[bot.chatLevel || 'read']}</small>
                      </div>
                      <BotAvatarBadge avatar={bot.avatar} name={bot.name} size={34} />
                    </div>
                    {bot.description && (
                      <small style={{ color: 'var(--dim)', lineHeight: 1.5 }}>{bot.description}</small>
                    )}
                  </div>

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
        )}
      </div>
    </div>
  );
}
