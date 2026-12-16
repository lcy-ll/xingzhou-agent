/** 居中对话流视图：智能吸底滚动、左侧轮次导航、异步图片缩略图与点击预览、极简产出条。 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { openExternalUrl } from '../bridge';
import { countDiffLines, formatBytes } from '../format';
import type { ImageMeta, MessageRecord, ProjectRecord, TaskInfo, TaskResult } from '../types';
import { IconClose, IconFile, IconLink, IconSparkle, IconUndo } from './Icons';
import { MarkdownView } from './MarkdownView';
import { TurnNav, extractTurnMarkers } from './TurnNav';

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

interface MessageListProps {
  chatId: string | null;
  project: ProjectRecord | null;
  messages: MessageRecord[];
  tasksById: Record<string, TaskInfo>;
  resultsByTask: Record<string, TaskResult>;
  toolStatus: { name: string; status: string } | null;
  loadRemoteImage: (chatId: string, imageId: string) => Promise<string | null>;
  onOpenReviewFile: (taskId: string, filePath: string) => void;
  onOpenProjectFile: (taskId: string, filePath: string) => void;
  onRevealProjectFile: (taskId: string, filePath: string) => void;
  onUndoTask: (taskId: string) => void;
}

export function MessageList({
  chatId,
  project,
  messages,
  tasksById,
  resultsByTask,
  toolStatus,
  loadRemoteImage,
  onOpenReviewFile,
  onOpenProjectFile,
  onRevealProjectFile,
  onUndoTask,
}: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; meta: ImageMeta } | null>(null);
  const [fileMenu, setFileMenu] = useState<{ x: number; y: number; taskId: string; path: string } | null>(null);

  const turns = useMemo(() => extractTurnMarkers(messages), [messages]);

  useEffect(() => {
    if (!fileMenu) return;
    const close = () => setFileMenu(null);
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [fileMenu]);

  // 切换会话或新消息到达时，若用户未手动上滑则平滑吸底。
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

    // 同步当前可见的轮次高亮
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

      <div className="thread-scroll" ref={scrollRef} onScroll={handleScroll}>
        <div className="thread-column">
          {messages.length === 0 ? (
            <div className="empty-hero">
              <div className="empty-hero-mark">
                <IconSparkle />
              </div>
              <h2>新聊天</h2>
              <p>
                {project
                  ? `当前在项目「${project.name}」中工作，可直接读写文件、执行命令、搜索或粘贴截图。`
                  : '直接提问、联网搜索或粘贴截图，也可以随时在底部选择本地项目目录。'}
              </p>
            </div>
          ) : (
            messages.map((msg) => {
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
              const errorText =
                task?.error?.message ||
                (task?.status === 'interrupted' ? '上次任务因进程退出而中断，已保留已生成的部分回复。' : null);
              const showOutputs =
                result && (result.files.length > 0 || result.sources.length > 0 || result.undo !== 'unavailable');

              return (
                <div key={msg.id} data-message-id={msg.id} className="msg-row assistant">
                  {msg.text ? (
                    <MarkdownView text={msg.text} />
                  ) : task && (task.status === 'queued' || task.status === 'running') ? (
                    <div className="thinking-dots" aria-label="正在生成回复">
                      <span />
                      <span />
                      <span />
                    </div>
                  ) : null}

                  {errorText && <div className="msg-error">{errorText}</div>}

                  {showOutputs && result && (
                    <div className="output-chips">
                      {result.files.map((f) => {
                        const { added, removed } = countDiffLines(f.diff);
                        return (
                          <button
                            key={f.path}
                            type="button"
                            className="chip-file"
                            title="左键查看差异，右键本地打开或在 Finder 显示"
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
                            <span>{f.path}</span>
                            {(added > 0 || removed > 0) && (
                              <span className="diff-stat">
                                <em className="add">+{added}</em> <em className="del">−{removed}</em>
                              </span>
                            )}
                          </button>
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

          {toolStatus && toolStatus.status === 'running' && (
            <div className="tool-status-pill">
              <i className="running-dot" />
              <span>正在执行工具：{toolStatus.name}…</span>
            </div>
          )}
        </div>
      </div>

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
