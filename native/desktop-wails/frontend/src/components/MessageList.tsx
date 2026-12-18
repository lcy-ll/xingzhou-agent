/** 居中对话流视图：智能吸底滚动、左侧轮次导航、折叠工具过程、失败重试、HTML/文档一键本地打开与异步图片预览。 */

import { VirtualRow } from "./VirtualRow";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { openExternalUrl } from '../bridge';
import { formatBytes } from '../format';
import type { ImageMeta, MessageRecord, ProjectRecord, TaskActivity, TaskInfo, TaskResult, ToolStepRecord } from '../types';
import {
  IconBoat,
  IconBot,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconExternal,
  IconFile,
  IconLink,
  IconQuote,
  IconRefresh,
  IconSideAsk,
  IconUndo,
} from './Icons';
import { isTeamBriefMessage, parseTeamBrief, splitTeamBrief } from '../teamBrief';
import { MarkdownView } from './MarkdownView';
import { ChangeSummary } from './ChangeSummary';
import { TurnActivity } from './TurnActivity';
import { TurnNav, extractTurnMarkers } from './TurnNav';
import { ReactionBar } from './ReactionBar';
import { ScrollToLatestButton, isFarFromBottom, isNearBottom } from './ScrollToLatest';

/** 远程消息图片缩略图属性。 */
interface RemoteImageThumbProps {
  chatId: string;
  meta: ImageMeta;
  loadRemoteImage: (chatId: string, imageId: string) => Promise<string | null>;
  onPreview: (src: string, meta: ImageMeta) => void;
}

// 按需异步加载历史消息中的图片附件缩略图，点击后触发灯箱放大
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
  edit_file: '编辑文件',
  apply_patch: '批量应用补丁',
  grep_search: '搜索代码',
  find_files: '查找文件',
  explore_codebase: '探索代码库',
  delegate_bot: '委派项目 Bot',
  desktop_inspect: '检查桌面界面',
  desktop_screenshot: '截取桌面画面',
  desktop_action: '操控本机桌面',
  browser_control: '操控本机浏览器',
  computer_use: '委托操作电脑',
  read_image: '查看图片',
  preview_screenshot: '截取页面画面',
  git_status: '查看 Git 状态',
  git_diff: '查看代码差异',
  web_search: '搜索网页',
  run_command: '运行命令',
};

// 计算实时活动条的已耗时字符串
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

// 任务运行期间展示的实时阶段状态条（深度思考/生成工具/执行工具/回复中）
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

/** 主对话消息流组件属性。 */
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
  onForkAt?: (taskId: string, rollback: boolean) => void;
  onRetryMessage: (taskId: string) => void;
  onQuoteSelection: (selectedText: string) => void;
  onSideAskSelection: (selectedText: string, sourceText?: string) => void;
  onCopiedSelection: () => void;
  onReactMessage?: (messageId: string, reaction: string) => void;
}

/** 主对话流列表，负责虚拟化消息渲染、吸底滚动、划词工具条、分叉重试与图片灯箱。 */
export const MessageList = memo(function MessageList({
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
  onForkAt,
  onRetryMessage,
  onQuoteSelection,
  onSideAskSelection,
  onCopiedSelection,
  onReactMessage,
}: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [showJump, setShowJump] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; meta: ImageMeta } | null>(null);
  const [fileMenu, setFileMenu] = useState<{ x: number; y: number; taskId: string; path: string } | null>(null);
  const [selBar, setSelBar] = useState<{ x: number; y: number; text: string; sourceText?: string } | null>(null);

  const turns = useMemo(() => extractTurnMarkers(messages), [messages]);

  // 计算消息区划词选区位置并弹出引用/侧边提问/复制悬浮工具条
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
    setShowJump(false);
  }, [chatId, messages, toolStatus]);

  useEffect(() => {
    stickToBottomRef.current = true;
    setShowJump(false);
    setActiveTurnId(turns.length > 0 ? turns[turns.length - 1].id : null);
  }, [chatId]); // eslint-disable-line react-hooks/exhaustive-deps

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
  }, [chatId]);

  // 监听滚动位置以更新自动吸底状态及当前高亮的左侧轮次锚点
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = isNearBottom(el);
    setShowJump(isFarFromBottom(el));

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

  // 回到最新消息并恢复自动吸底
  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stickToBottomRef.current = true;
    setShowJump(false);
  }, []);

  // 平滑滚动到指定消息节点并临时暂停自动吸底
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
                <IconBoat />
              </div>
              <h2>新聊天</h2>
              <p>
                {project
                  ? `当前在项目「${project.name}」中工作，可直接读写文件、执行命令、引用文件、联网搜索或粘贴截图。`
                  : '直接提问、联网搜索或粘贴截图，也可以随时在底部或左侧绑定本地项目目录。'}
              </p>
            </div>
          ) : (
            messages.map((msg,index) => {
              const pinned = index >= messages.length - 16;
              // 协作步骤的内部简报默认收为一行摘要，点开才看完整指令，不再以大段用户气泡展示。
              if (isTeamBriefMessage(msg)) {
                const brief = parseTeamBrief(msg.text || '');
                const briefSections = splitTeamBrief(msg.text || '');
                return (
                  <VirtualRow key={msg.id} role="team-brief" id={msg.id} pinned={pinned}>
                    <details className="team-brief-card">
                      <summary>
                        <span className="team-brief-chevron"><IconChevronRight className="ico sm" /></span>
                        <IconBot className="ico sm" />
                        <span className="team-brief-label">协作指令</span>
                        <strong className="team-brief-title">{brief.label}</strong>
                        {brief.goal && <span className="team-brief-goal" title={brief.goal}>{brief.goal}</span>}
                        {brief.supplement && (
                          <span className="team-brief-goal" title={brief.supplement}>补充：{brief.supplement}</span>
                        )}
                        <span className="team-brief-hint">给 Bot 的内部指令 · 点击查看</span>
                      </summary>
                      <div className="team-brief-body">
                        {briefSections.length > 0 ? (
                          briefSections.map((section, sectionIndex) => (
                            <div className="team-brief-section" key={`${section.title}-${sectionIndex}`}>
                              {section.title && <div className="team-brief-section-title">{section.title}</div>}
                              {section.body && <pre className="team-brief-section-body">{section.body}</pre>}
                            </div>
                          ))
                        ) : (
                          <pre className="team-brief-section-body">{msg.text}</pre>
                        )}
                      </div>
                    </details>
                  </VirtualRow>
                );
              }
              if (msg.role === 'user') {
                return (
                  <VirtualRow key={msg.id} role="user" id={msg.id} pinned={pinned}>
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
                  </VirtualRow>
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
              const retryTaskId = !isRunning && task &&
                (task.status === 'failed' || task.status === 'interrupted') ? task.id : null;

              const showOutputs =
                result && (result.files.length > 0 || result.sources.length > 0 || result.undo !== 'unavailable');

              return (
                <VirtualRow key={msg.id} role="assistant" id={msg.id} pinned={pinned}>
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
                  {!isRunning && msg.taskId && onForkAt && (
                    <details className="checkpoint">
                      <summary>从此轮分叉</summary>
                      <button className="btn-ghost sm" onClick={() => onForkAt(msg.taskId!,false)}>仅复制对话</button>
                      <button className="btn-outline sm" onClick={() => {
                        if (window.confirm('同时撤销此轮之后可撤销的文件改动？命令产生的改动需另行处理。')) onForkAt(msg.taskId!,true);
                      }}>分叉并回滚文件</button>
                    </details>
                  )}

                  {running && (
                    <LiveActivityBar startedAt={task?.createdAt} activity={activity} toolStatus={toolStatus} />
                  )}

                  {errorText && (
                    <div className="msg-error-row">
                      <div className="msg-error">{errorText}</div>
                      {retryTaskId && (
                        <button
                          type="button"
                          className="btn-outline sm retry-btn"
                          title="恢复到输入框，编辑后再发送"
                          onClick={() => onRetryMessage(retryTaskId)}
                        >
                          <IconRefresh className="ico sm" />
                          <span>重试</span>
                        </button>
                      )}
                    </div>
                  )}

                  {showOutputs && result && (
                    <>
                      {result.files.length > 0 && (
                        <ChangeSummary
                          result={result}
                          onReview={onOpenReviewFile}
                          onOpenFile={onOpenProjectFile}
                          onUndo={onUndoTask}
                          onFileMenu={(e, taskId, path) => {
                            e.preventDefault();
                            setFileMenu({
                              x: Math.min(e.clientX, window.innerWidth - 200),
                              y: Math.min(e.clientY, window.innerHeight - 130),
                              taskId, path,
                            });
                          }}
                        />
                      )}
                      {result.files.length === 0 && result.undo === 'available' && (
                        <button type="button" className="btn-outline sm" onClick={() => onUndoTask(result.taskId)}>
                          <IconUndo className="ico sm" />撤销本轮
                        </button>
                      )}
                      {result.files.length === 0 && result.undo === 'undone' && <span className="chip-undone">已撤销</span>}
                      {result.sources.length > 0 && (
                        <div className="output-chips">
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
                        </div>
                      )}
                    </>
                  )}
                  {msg.text && !running && onReactMessage && (
                    <div className={`msg-reaction-row ${msg.reaction ? 'has-feedback' : ''}`}>
                      <ReactionBar
                        reaction={msg.reaction || ''}
                        onChange={(reaction) => onReactMessage(msg.id, reaction)}
                      />
                    </div>
                  )}
                </VirtualRow>
              );
            })
          )}
        </div>
      </div>

      <ScrollToLatestButton show={showJump} onClick={jumpToLatest} placement="thread" />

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
});
