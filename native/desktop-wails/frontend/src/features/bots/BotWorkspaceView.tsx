/** Bot 工作台：顶栏、多对话切换条、完整流式对话区（user/assistant/tool/work_result/system）与右侧 6 标签面板。 */

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { ModelInfo } from '../../types';
import { MarkdownView } from '../../components/MarkdownView';
import { IconSend, IconStop } from '../../components/Icons';
import { BotAvatarBadge } from './BotAvatarBadge';
import {
  GRANT_LEVEL_LABELS,
  type BotGrant,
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
  type LocalGrantLevel,
  type SSHGrantLevel,
  type SSHServerRecord,
  type ThreadEntry,
} from './types';

interface Props {
  bot: BotRecord;
  initialTab?: BotRightTab;
  models: ModelInfo[];
  sshServers: SSHServerRecord[];
  listChats: (botId: string) => Promise<BotChatRecord[]>;
  createChat: (botId: string, title: string) => Promise<BotChatRecord>;
  listWork: (botId: string) => Promise<BotWorkRecord[]>;
  getChatHistory: (botId: string, chatId?: string, afterSeq?: number) => Promise<ChatHistoryResult>;
  sendChat: (botId: string, chatId: string, text: string) => Promise<ChatSendResult>;
  cancelChat: (botId: string, chatId: string) => Promise<ChatCancelResult>;
  subscribeBotEvents: (listener: (ev: BotStreamEvent) => void) => () => void;
  listMemory: (botId: string) => Promise<BotMemoryRecord[]>;
  addMemory: (botId: string, text: string, kind?: BotMemoryRecord['kind']) => Promise<BotMemoryRecord>;
  deleteMemory: (id: string) => Promise<void>;
  onUpdateBot: (input: BotUpdateInput) => Promise<BotRecord>;
  onDeleteBot: (id: string) => Promise<void>;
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

function formatEntryClock(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function BotWorkspaceView({
  bot,
  initialTab = 'work',
  models,
  sshServers,
  listChats,
  createChat,
  listWork,
  getChatHistory,
  sendChat,
  cancelChat,
  subscribeBotEvents,
  listMemory,
  addMemory,
  deleteMemory,
  onUpdateBot,
  onDeleteBot,
  onDeleted,
}: Props) {
  const [sideOpen, setSideOpen] = useState(true);
  const [tab, setTab] = useState<BotRightTab>(initialTab);
  const [chats, setChats] = useState<BotChatRecord[]>([]);
  const [activeChatId, setActiveChatId] = useState<string>(bot.defaultChatId || '');
  const [entries, setEntries] = useState<ThreadEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [liveTool, setLiveTool] = useState<{ name: string; status: string; detail?: string } | null>(null);
  const [chatError, setChatError] = useState('');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [works, setWorks] = useState<BotWorkRecord[]>([]);
  const [selectedWorkId, setSelectedWorkId] = useState<string | null>(null);
  const [memories, setMemories] = useState<BotMemoryRecord[]>([]);
  const [memInput, setMemInput] = useState('');
  const [draftRole, setDraftRole] = useState(bot.roleMd);
  const [draftName, setDraftName] = useState(bot.name);
  const [draftModel, setDraftModel] = useState(bot.model);
  const [draftLevel, setDraftLevel] = useState<LocalGrantLevel>(bot.chatLevel || 'read');
  const [draftGrants, setDraftGrants] = useState<BotGrant[]>(bot.grants || []);
  const [newSshId, setNewSshId] = useState('');
  const [newSshLevel, setNewSshLevel] = useState<SSHGrantLevel>('read');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const isComposingRef = useRef(false);

  // 侧栏子入口切换（主对话 / 设置与授权）时同步右侧面板标签。
  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  // 草稿字段随 Bot 更新同步，但不重置当前对话，也不重复拉取列表。
  useEffect(() => {
    setDraftRole(bot.roleMd);
    setDraftName(bot.name);
    setDraftModel(bot.model);
    setDraftLevel(bot.chatLevel || 'read');
    setDraftGrants(bot.grants || []);
  }, [bot.id, bot.roleMd, bot.name, bot.model, bot.chatLevel, bot.grants]);

  // SSH 服务器列表变化时补选首个可选服务器。
  useEffect(() => {
    const sshGrants = draftGrants.filter((g) => g.kind === 'ssh');
    const candidate = sshServers.find((s) => !sshGrants.some((g) => g.target === s.id));
    if (candidate && !sshServers.some((s) => s.id === newSshId)) {
      setNewSshId(candidate.id);
    }
  }, [sshServers, draftGrants, newSshId]);

  // 切换 Bot 时拉取聊天 / 工作 / 记忆列表并重置默认对话。
  useEffect(() => {
    let alive = true;
    setActiveChatId(bot.defaultChatId || '');
    setSelectedWorkId(null);
    setChatError('');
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
    setStreamingText('');
    setLiveTool(null);
    void getChatHistory(bot.id, targetChatId, 0)
      .then((res) => {
        if (!alive) return;
        setEntries(Array.isArray(res.entries) ? res.entries : []);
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
  }, [bot.id, activeChatId, bot.defaultChatId, getChatHistory]);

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

  const statusKey = bot.paused ? 'paused' : running ? 'running' : bot.runtimeStatus || 'idle';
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
  };

  const handleSend = async () => {
    const text = draft.trim();
    const targetChatId = activeChatId || bot.defaultChatId;
    if (!text || !targetChatId || sending || running || bot.paused) return;
    setSending(true);
    setChatError('');
    setStreamingText('');
    setLiveTool(null);
    try {
      const res = await sendChat(bot.id, targetChatId, text);
      setDraft('');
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
    try {
      await cancelChat(bot.id, targetChatId);
    } catch (err) {
      setChatError(err instanceof Error ? err.message : '停止失败');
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

  const handleSaveSettings = async () => {
    setSaving(true);
    setNotice('');
    try {
      await onUpdateBot({
        id: bot.id,
        name: draftName.trim() || bot.name,
        roleMd: draftRole,
        model: draftModel,
        chatLevel: draftLevel,
        grants: draftGrants,
      });
      setNotice('设置已保存');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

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
              onClick={() => setActiveChatId(c.id)}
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
            ) : entries.length === 0 && !running && !streamingText ? (
              <div className="wb-empty">
                <strong>{bot.name}（@{bot.handle}）已就绪</strong>
                {bot.description || '还没有填写 ROLE.md 简介。直接输入消息开始对话，或让它启动已授权项目的工作会话。'}
              </div>
            ) : (
              <div className="bot-chat-list">
                {entries.map((entry) => {
                  const p = entry.payload || {};
                  if (entry.kind === 'user') {
                    return (
                      <div key={entry.seq} className="bot-entry bot-entry-user">
                        <div className="bot-bubble-user">
                          <div className="bot-entry-text">{String(p.text || '')}</div>
                          <span className="bot-entry-time">{formatEntryClock(entry.createdAt)}</span>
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
                    return (
                      <div key={entry.seq} className="bot-entry bot-entry-tool">
                        <details className="bot-tool-card">
                          <summary>
                            <span className="bot-tool-name">工具 · {String(p.name || 'tool')}</span>
                            <span className="bot-tool-status">{String(p.status || '')}</span>
                          </summary>
                          {Boolean(p.detail) && <div className="bot-tool-detail">{String(p.detail)}</div>}
                          {Boolean(p.output) && <pre className="bot-tool-output">{String(p.output)}</pre>}
                        </details>
                      </div>
                    );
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

          {chatError && (
            <p className="wb-error bot-chat-error" role="alert">
              {chatError}
            </p>
          )}

          <div className="bot-composer">
            <textarea
              className="bot-composer-input"
              rows={2}
              value={draft}
              disabled={bot.paused}
              placeholder={
                bot.paused
                  ? '该 Bot 已暂停，请先在右侧设置中恢复运行…'
                  : `给 ${bot.name} 发消息（Enter 发送，Shift+Enter 换行）…`
              }
              onChange={(e) => setDraft(e.target.value)}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
              }}
              onKeyDown={handleComposerKeyDown}
            />
            <div className="bot-composer-actions">
              <small className="bot-composer-hint">
                {bot.model || '默认模型'} · 权限：{GRANT_LEVEL_LABELS[bot.chatLevel || 'read']}
              </small>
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
                    disabled={!draft.trim() || sending || bot.paused}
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
                    <label>名称</label>
                    <input
                      type="text"
                      className="wb-input"
                      value={draftName}
                      onChange={(e) => setDraftName(e.target.value)}
                    />
                  </div>
                  <div className="wb-field">
                    <label>ROLE.md</label>
                    <textarea
                      className="wb-textarea"
                      style={{ minHeight: 120 }}
                      value={draftRole}
                      onChange={(e) => setDraftRole(e.target.value)}
                    />
                  </div>
                  <div className="wb-field">
                    <label>模型与默认权限</label>
                    <select
                      className="wb-select"
                      value={draftModel}
                      onChange={(e) => setDraftModel(e.target.value)}
                    >
                      {models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name || m.id}
                        </option>
                      ))}
                    </select>
                    <select
                      className="wb-select"
                      value={draftLevel}
                      onChange={(e) => setDraftLevel(e.target.value as LocalGrantLevel)}
                    >
                      <option value="read">只读</option>
                      <option value="write">读写文件</option>
                      <option value="commands">读写 + 命令</option>
                      <option value="full">完全访问</option>
                    </select>
                  </div>
                  <div className="wb-field">
                    <span className="wb-label">授权（{draftGrants.length}）</span>
                    {draftGrants.length === 0 ? (
                      <small style={{ color: 'var(--dimmer)' }}>未配置额外项目或 SSH 授权。</small>
                    ) : (
                      draftGrants.map((g, i) => (
                        <div key={`${g.kind}:${g.target}:${i}`} className="wb-list-card">
                          <div className="wb-list-card-main">
                            <strong style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              {g.label || g.target}
                              {g.production && <span className="wb-badge-prod">生产</span>}
                            </strong>
                            <small>{g.kind} · {GRANT_LEVEL_LABELS[g.level]}</small>
                          </div>
                          {g.kind === 'ssh' && (
                            <button
                              type="button"
                              className="wb-btn-ghost"
                              onClick={() => setDraftGrants((prev) => prev.filter((_, idx) => idx !== i))}
                            >
                              移除
                            </button>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                  <div className="wb-field">
                    <span className="wb-label">添加 SSH 服务器授权</span>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                      <select
                        className="wb-select"
                        value={newSshId}
                        onChange={(e) => setNewSshId(e.target.value)}
                        disabled={sshServers.length === 0}
                      >
                        <option value="">
                          {sshServers.length === 0 ? '暂未配置 SSH 服务器（可在设置 › SSH 服务器添加）' : '选择 SSH 服务器'}
                        </option>
                        {sshServers.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name} ({s.host}){s.production ? ' · 生产' : ''}
                          </option>
                        ))}
                      </select>
                      <select
                        className="wb-select"
                        style={{ maxWidth: 110 }}
                        value={newSshLevel}
                        onChange={(e) => setNewSshLevel(e.target.value as SSHGrantLevel)}
                        disabled={sshServers.length === 0}
                      >
                        <option value="read">只读</option>
                        <option value="exec">可执行</option>
                      </select>
                      <button
                        type="button"
                        className="wb-btn-ghost"
                        disabled={!newSshId}
                        onClick={() => {
                          const server = sshServers.find((s) => s.id === newSshId);
                          if (!server) return;
                          setDraftGrants((prev) => [
                            ...prev.filter((g) => !(g.kind === 'ssh' && g.target === server.id)),
                            {
                              kind: 'ssh',
                              target: server.id,
                              label: server.name,
                              level: newSshLevel,
                              production: server.production,
                            },
                          ]);
                          setNewSshId('');
                        }}
                      >
                        添加
                      </button>
                    </div>
                    <small style={{ color: 'var(--dimmer)' }}>改完 SSH 授权后点击下方「保存设置」生效。</small>
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="wb-btn-ink"
                      disabled={saving}
                      onClick={() => void handleSaveSettings()}
                    >
                      {saving ? '保存中…' : '保存设置'}
                    </button>
                    <button
                      type="button"
                      className="wb-btn-ghost"
                      onClick={() => void onUpdateBot({ id: bot.id, paused: !bot.paused })}
                    >
                      {bot.paused ? '恢复运行' : '暂停 Bot'}
                    </button>
                    <button
                      type="button"
                      className="wb-btn-ghost"
                      style={{ color: 'var(--red)' }}
                      onClick={async () => {
                        await onDeleteBot(bot.id);
                        onDeleted();
                      }}
                    >
                      删除 Bot
                    </button>
                  </div>
                  {notice && <small style={{ color: 'var(--dim)' }}>{notice}</small>}
                  <div className="wb-footnote">
                    <span>删除默认保留其工作会话为项目普通会话。</span>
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
