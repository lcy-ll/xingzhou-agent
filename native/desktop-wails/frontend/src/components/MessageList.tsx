/** 居中对话流视图：智能吸底滚动、左侧轮次导航、折叠工具过程、失败重试、HTML/文档一键本地打开与异步图片预览。 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { openExternalUrl } from '../bridge';
import { countDiffLines, formatBytes, formatOutputPath } from '../format';
import type { ImageMeta, MessageRecord, ProjectRecord, TaskActivity, TaskInfo, TaskResult, ToolStepRecord } from '../types';
import {
  IconClose,
  IconCopy,
  IconExternal,
  IconFile,
  IconLink,
  IconQuote,
  IconRefresh,
  IconSideAsk,
  IconSparkle,
  IconUndo,
} from './Icons';
import { MarkdownView } from './MarkdownView';
import { TurnActivity } from './TurnActivity';
import { TurnNav, extractTurnMarkers } from './TurnNav';

const DIRECT_OPEN_EXT = /\.(html?|svg|pdf|docx?|xlsx?|pptx?|png|jpe?g|webp|gif)$/i;

function isDirectOpenFile(path: string): boolean {
  return DIRECT_OPEN_EXT.test(path);
}

interface RemoteImageThumbProps {
  chatId: string;
  meta: ImageMeta;
  loadRemoteImage: (chatId: string, imageId: string) => Promise<string | null>;
  onPreview: (src: string, meta: ImageMeta) => void;
}

function RemoteImageThumb({ chatId, meta, loadRemoteImage, onPreview }: RemoteImageThumbProps) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    void loadRemoteImage(chatId, meta.id).then((url) => {
      if (!alive) return;
      if (url) setSrc(url);
      else setFailed(true);
    });
    return () => {
      alive = false;
    };
  }, [chatId, loadRemoteImage, meta.id]);

  return (
    <button
      type="button"
      className="msg-image-thumb"
      title={`${meta.mediaType} · ${formatBytes(meta.sizeBytes)}（点击放大）`}
      onClick={() => src && onPreview(src, meta)}
    >
      {src ? <img src={src} alt="消息附件" /> : <span>{failed ? '加载失败' : '加载中…'}</span>}
    </button>
  );
}

const TOOL_ACTION_NAMES: Record<string, string> = {
  list_dir: '列出目录',
  read_file: '读取文件',
  write_file: '写入文件',
  web_search: '搜索网页',
  run_command: '运行命令',
};

function formatLiveDuration(startedIso?: string, nowMs = Date.now()): string {
  if (!startedIso) return '0s';
  const start = Date.parse(startedIso);
  if (Number.isNaN(start)) return '0s';
  const sec = Math.max(0, Math.floor((nowMs - start) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

function LiveActivityBar({
  startedAt,
  activity,
  toolStatus,
}: {
  startedAt?: string;
  activity: TaskActivity | null;
  toolStatus: { name: string; status: string } | null;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);

  let headline = '正在思考中…';
  let sub = '';

  if (activity) {
    const toolLabel = activity.tool ? TOOL_ACTION_NAMES[activity.tool] || activity.tool : '';
    if (activity.phase === 'thinking') {
      headline = '正在深度思考';
      if (activity.bytes && activity.bytes > 0) {
        sub =
          activity.bytes >= 1000
            ? `已思考 ${(activity.bytes / 1000).toFixed(1)}k 字`
            : `已思考 ${activity.bytes} 字`;
      }
    } else if (activity.phase === 'generating_tool') {
      headline = toolLabel ? `正在生成「${toolLabel}」内容` : '正在生成工具内容';
      if (activity.bytes && activity.bytes > 0) {
        sub = `已生成 ${formatBytes(activity.bytes)}`;
      }
    } else if (activity.phase === 'tool') {
      headline = toolLabel ? `正在${toolLabel}` : activity.label || '正在执行工具';
      if (activity.detail) sub = activity.detail;
    } else if (activity.phase === 'responding') {
      headline = '正在输出回复';
    } else {
      headline = activity.label || '正在思考中…';
    }
  } else if (toolStatus && toolStatus.status === 'running') {
    const toolLabel = TOOL_ACTION_NAMES[toolStatus.name] || toolStatus.name;
    headline = `正在${toolLabel}`;
  }

  return (
    <div className="live-activity-bar" role="status" aria-live="polite">
      <span className="live-spinner" aria-hidden="true" />
      <span className="live-activity-text">{headline}</span>
      {sub && <span className="live-activity-sub">{sub}</span>}
      <span className="live-activity-timer">{formatLiveDuration(startedAt, nowMs)}</span>
    </div>
  );
}

interface MessageListProps {
  chatId: string | null;
  project: ProjectRecord | null;
  messages: MessageRecord[];
  tasksById: Record<string, TaskInfo>;
  resultsByTask: Record<string, TaskResult>;
  toolStepsByTask: Record<string, ToolStepRecord[]>;
  loadTaskResult: (taskId: string) => Promise<TaskResult | undefined>;
  toolStatus: { name: string; status: string } | null;
  activity: TaskActivity | null;
  expandToolSteps: boolean;
  isRunning: boolean;
  loadRemoteImage: (chatId: string, imageId: string) => Promise<string | null>;
  onOpenReviewFile: (taskId: string, filePath: string) => void;
  onOpenProjectFile: (taskId: string, filePath: string) => void;
  onRevealProjectFile: (taskId: string, filePath: string) => void;
  onUndoTask: (taskId: string) => void;
  onRetryMessage: (userText: string) => void;
  onQuoteSelection: (selectedText: string) => void;
  onSideAskSelection: (selectedText: string, sourceText?: string) => void;
  onCopiedSelection: () => void;
}

export function MessageList({
  chatId,
  project,
  messages,
  tasksById,
  resultsByTask,
  toolStepsByTask,
  loadTaskResult,
  toolStatus,
  activity,
  expandToolSteps,
  isRunning,
  loadRemoteImage,
  onOpenReviewFile,
  onOpenProjectFile,
  onRevealProjectFile,
  onUndoTask,
  onRetryMessage,
  onQuoteSelection,
  onSideAskSelection,
  onCopiedSelection,
}: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; meta: ImageMeta } | null>(null);
  const [fileMenu, setFileMenu] = useState<{ x: number; y: number; taskId: string; path: string } | null>(null);
  const [selBar, setSelBar] = useState<{ x: number; y: number; text: string; sourceText?: string } | null>(null);

  const turns = useMemo(() => extractTurnMarkers(messages), [messages]);

  const updateSelectionBar = useCallback(() => {
    const container = scrollRef.current;
    const sel = window.getSelection();
    if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelBar(null);
      return;
    }
    const text = sel.toString().trim();
    if (text.length < 2) {
      setSelBar(null);
      return;
    }
    const range = sel.getRangeAt(0);
    const common = range.commonAncestorContainer;
    const el = common.nodeType === Node.ELEMENT_NODE ? (common as HTMLElement) : common.parentElement;
    if (!el || !container.contains(el)) {
      setSelBar(null);
      return;
    }
    const msgRow = el.closest<HTMLElement>('[data-message-id]');
    if (!msgRow) {
      setSelBar(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setSelBar(null);
      return;
    }
    const msgId = msgRow.getAttribute('data-message-id');
    const found = msgId ? messages.find((m) => m.id === msgId) : undefined;
    const x = Math.min(Math.max(rect.left + rect.width / 2, 140), window.innerWidth - 140);
    const y = rect.top > 96 ? rect.top - 10 : rect.bottom + 42;
    setSelBar({ x, y, text, sourceText: found?.text });
  }, [messages]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelBar(null);
    };
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) setSelBar(null);
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, []);

  useEffect(() => {
    if (!fileMenu) return;
    const close = () => setFileMenu(null);
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [fileMenu]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [chatId, messages, toolStatus]);

  useEffect(() => {
    stickToBottomRef.current = true;
    setActiveTurnId(turns.length > 0 ? turns[turns.length - 1].id : null);
  }, [chatId]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distFromBottom < 48;

    const topThreshold = el.scrollTop + 60;
    let current = turns[0]?.id ?? null;
    for (const turn of turns) {
      const node = el.querySelector<HTMLElement>(`[data-message-id="${turn.id}"]`);
      if (node && node.offsetTop <= topThreshold) {
        current = turn.id;
      }
    }
    if (current) setActiveTurnId(current);
  }, [turns]);

  const jumpToMessage = useCallback((messageId: string) => {
    const el = scrollRef.current;
    if (!el) return;
    const node = el.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`);
    if (!node) return;
    stickToBottomRef.current = false;
    el.scrollTo({ top: Math.max(0, node.offsetTop - 18), behavior: 'smooth' });
    setActiveTurnId(messageId);
  }, []);

  return (
    <div className="thread-frame">
      <TurnNav turns={turns} activeTurnId={activeTurnId} onJump={jumpToMessage} />

      <div
        className="thread-scroll"
        ref={scrollRef}
        onScroll={() => {
          setSelBar(null);
          handleScroll();
        }}
        onMouseUp={() => window.setTimeout(updateSelectionBar, 0)}
        onKeyUp={() => window.setTimeout(updateSelectionBar, 0)}
      >
        <div className="thread-column">
          {messages.length === 0 ? (
            <div className="empty-hero">
              <div className="empty-hero-mark">
                <IconSparkle />
              </div>
              <h2>新聊天</h2>
              <p>
                {project
                  ? `当前在项目「${project.name}」中工作，可直接读写文件、执行命令、引用文件、联网搜索或粘贴截图。`
                  : '直接提问、联网搜索或粘贴截图，也可以随时在底部或左侧绑定本地项目目录。'}
              </p>
            </div>
          ) : (
            messages.map((msg, idx) => {
              if (msg.role === 'user') {
                return (
                  <div key={msg.id} data-message-id={msg.id} className="msg-row user">
                    <div className="user-bubble">
                      {msg.images.length > 0 && chatId && (
                        <div className="msg-image-row">
                          {msg.images.map((meta) => (
                            <RemoteImageThumb
                              key={meta.id}
                              chatId={chatId}
                              meta={meta}
                              loadRemoteImage={loadRemoteImage}
                              onPreview={(src, m) => setLightbox({ src, meta: m })}
                            />
                          ))}
                        </div>
                      )}
                      {msg.text && <div className="user-text">{msg.text}</div>}
                    </div>
                  </div>
                );
              }

              const task = msg.taskId ? tasksById[msg.taskId] : undefined;
              const result = msg.taskId ? resultsByTask[msg.taskId] : undefined;
              const liveSteps = msg.taskId ? toolStepsByTask[msg.taskId] : undefined;
              const running = task?.status === 'queued' || task?.status === 'running';
              const steps = running ? liveSteps || result?.toolSteps : result?.toolSteps || liveSteps;
              const hasSteps = Boolean(steps?.length || msg.toolStepCount);
              const errorText =
                task?.error?.message ||
                (task?.status === 'interrupted' ? '上次任务因进程退出而中断，已保留已生成的部分回复。' : null);
              const canRetry =
                !isRunning && (task?.status === 'failed' || task?.status === 'interrupted');
              let retryPrompt = '';
              if (canRetry) {
                for (let j = idx - 1; j >= 0; j -= 1) {
                  if (messages[j].role === 'user' && messages[j].text.trim()) {
                    retryPrompt = messages[j].text;
                    break;
                  }
                }
              }

              const showOutputs =
                result && (result.files.length > 0 || result.sources.length > 0 || result.undo !== 'unavailable');

              return (
                <div key={msg.id} data-message-id={msg.id} className="msg-row assistant">
                  {msg.taskId && (running || hasSteps || msg.durationMs !== undefined) && (
                    <TurnActivity
                      taskId={msg.taskId}
                      status={task?.status}
                      startedAt={task?.createdAt}
                      durationMs={msg.durationMs}
                      hasSteps={hasSteps}
                      steps={steps}
                      expandByDefault={expandToolSteps}
                      loadTaskResult={loadTaskResult}
                      onOpenReviewFile={onOpenReviewFile}
                      onOpenProjectFile={onOpenProjectFile}
                    />
                  )}

                  {msg.text ? <MarkdownView text={msg.text} /> : null}

                  {running && (
                    <LiveActivityBar startedAt={task?.createdAt} activity={activity} toolStatus={toolStatus} />
                  )}

                  {errorText && (
                    <div className="msg-error-row">
                      <div className="msg-error">{errorText}</div>
                      {canRetry && retryPrompt && (
                        <button
                          type="button"
                          className="btn-outline sm retry-btn"
                          onClick={() => onRetryMessage(retryPrompt)}
                        >
                          <IconRefresh className="ico sm" />
                          <span>重试</span>
                        </button>
                      )}
                    </div>
                  )}

                  {showOutputs && result && (
                    <div className="output-chips">
                      {result.files.map((f) => {
                        const { added, removed } = countDiffLines(f.diff);
                        const directOpen = isDirectOpenFile(f.path);
                        return (
                          <div key={f.path} className="chip-file-group">
                            <button
                              type="button"
                              className="chip-file"
                              title={f.absolutePath || f.path}
                              onClick={() => onOpenReviewFile(result.taskId, f.path)}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                setFileMenu({
                                  x: Math.min(e.clientX, window.innerWidth - 200),
                                  y: Math.min(e.clientY, window.innerHeight - 130),
                                  taskId: result.taskId,
                                  path: f.path,
                                });
                              }}
                            >
                              <IconFile />
                              <span className="chip-file-name">{formatOutputPath(f.path)}</span>
                              {(added > 0 || removed > 0) && (
                                <span className="diff-stat">
                                  <em className="add">+{added}</em> <em className="del">−{removed}</em>
                                </span>
                              )}
                            </button>
                            {directOpen && (
                              <button
                                type="button"
                                className="chip-open-local"
                                title={`使用系统默认应用本地打开 ${f.absolutePath || f.path}`}
                                onClick={() => onOpenProjectFile(result.taskId, f.path)}
                              >
                                <IconExternal className="ico sm" />
                                <span>本地打开</span>
                              </button>
                            )}
                          </div>
                        );
                      })}

                      {result.sources.map((src) => (
                        <button
                          key={src.url}
                          type="button"
                          className="chip-source"
                          title={src.url}
                          onClick={() => void openExternalUrl(src.url)}
                        >
                          <IconLink />
                          <span>{src.title || src.url}</span>
                        </button>
                      ))}

                      {result.undo === 'available' && (
                        <button
                          type="button"
                          className="chip-undo"
                          onClick={() => onUndoTask(result.taskId)}
                        >
                          <IconUndo />
                          <span>撤销改动</span>
                        </button>
                      )}
                      {result.undo === 'undone' && <span className="chip-undone">已撤销</span>}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* 划词悬浮工具条：引用 / 侧边提问 / 复制 */}
      {selBar && (
        <div
          className="selection-toolbar"
          style={{ left: `${selBar.x}px`, top: `${selBar.y}px` }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <button
            type="button"
            onClick={() => {
              onQuoteSelection(selBar.text);
              window.getSelection()?.removeAllRanges();
              setSelBar(null);
            }}
          >
            <IconQuote className="ico sm" />
            <span>引用</span>
          </button>
          <span className="sel-sep" />
          <button
            type="button"
            onClick={() => {
              onSideAskSelection(selBar.text, selBar.sourceText);
              window.getSelection()?.removeAllRanges();
              setSelBar(null);
            }}
          >
            <IconSideAsk className="ico sm" />
            <span>侧边提问</span>
          </button>
          <span className="sel-sep" />
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(selBar.text);
              onCopiedSelection();
              window.getSelection()?.removeAllRanges();
              setSelBar(null);
            }}
          >
            <IconCopy className="ico sm" />
            <span>复制</span>
          </button>
        </div>
      )}

      {/* 产物芯片右键快捷菜单 */}
      {fileMenu && (
        <div
          className="context-menu"
          style={{ left: `${fileMenu.x}px`, top: `${fileMenu.y}px` }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => {
              onOpenReviewFile(fileMenu.taskId, fileMenu.path);
              setFileMenu(null);
            }}
          >
            <span>查看差异</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onOpenProjectFile(fileMenu.taskId, fileMenu.path);
              setFileMenu(null);
            }}
          >
            <span>本地打开（浏览器 / 默认应用）</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onRevealProjectFile(fileMenu.taskId, fileMenu.path);
              setFileMenu(null);
            }}
          >
            <span>在 Finder 中显示</span>
          </button>
        </div>
      )}

      {/* 原图放大预览弹窗 */}
      {lightbox && (
        <div className="modal-backdrop" onMouseDown={() => setLightbox(null)}>
          <div className="lightbox-card" onMouseDown={(e) => e.stopPropagation()}>
            <div className="lightbox-head">
              <span>
                图片预览 · {lightbox.meta.mediaType} · {formatBytes(lightbox.meta.sizeBytes)}
              </span>
              <button type="button" className="icon-btn" onClick={() => setLightbox(null)}>
                <IconClose />
              </button>
            </div>
            <img src={lightbox.src} alt="原图预览" />
          </div>
        </div>
      )}
    </div>
  );
}
