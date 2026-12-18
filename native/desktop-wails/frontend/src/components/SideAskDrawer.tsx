/** 右侧「侧边提问」独立流式抽屉：围绕划词片段多轮追问，不污染主对话与左侧列表，支持一键引用回主输入框。 */

import { useEffect, useRef, useState } from 'react';
import { handleTitlebarDoubleClick } from '../bridge';
import type { MessageRecord, SideQuoteContext, TaskInfo, UiPrefs } from '../types';
import { IconClose, IconQuote, IconSend, IconSideAsk, IconStop, IconTrash } from './Icons';
import { MarkdownView } from './MarkdownView';
import { ScrollToLatestButton, isFarFromBottom, isNearBottom } from './ScrollToLatest';

const QUICK_PROMPTS = ['详细展开讲讲', '举个具体例子', '结合当前代码解释'];

/** 侧边提问抽屉属性。 */
interface SideAskDrawerProps {
  canSend: boolean;
  isRunning: boolean;
  quote: SideQuoteContext | null;
  messages: MessageRecord[];
  tasksById: Record<string, TaskInfo>;
  uiPrefs: UiPrefs;
  focusSeq: number;
  onClearQuote: () => void;
  onClearThread: () => void;
  onSend: (question: string) => void;
  onCancel: () => void;
  onQuoteToMain: (text: string) => void;
  onClose: () => void;
}

/** 右侧独立“侧边提问”抽屉，支持围绕划词片段多轮追问并将结论引用回主输入框。 */
export function SideAskDrawer({
  canSend,
  isRunning,
  quote,
  messages,
  tasksById,
  uiPrefs,
  focusSeq,
  onClearQuote,
  onClearThread,
  onSend,
  onCancel,
  onQuoteToMain,
  onClose,
}: SideAskDrawerProps) {
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const isComposingRef = useRef(false);
  const compositionEndedAtRef = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
  }, [focusSeq, quote]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
    setShowJump(false);
  }, [messages, isRunning]);

  // 清空会话后恢复默认贴底状态
  useEffect(() => {
    if (messages.length > 0) return;
    stickToBottomRef.current = true;
    setShowJump(false);
  }, [messages.length]);

  // 滚动时更新贴底状态并决定是否展示「回到最新消息」按钮
  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = isNearBottom(el);
    setShowJump(isFarFromBottom(el));
  };

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stickToBottomRef.current = true;
    setShowJump(false);
  };

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(120, Math.max(36, el.scrollHeight))}px`;
  }, [draft]);

  // 校验并发送当前草稿或快捷追问语句
  const submit = (textOverride?: string) => {
    const q = (textOverride ?? draft).trim();
    if (!q || !canSend || isRunning) return;
    if (textOverride === undefined) setDraft('');
    onSend(q);
  };

  return (
    <aside className="side-ask-drawer">
      <div className="review-head wails-drag" onDoubleClick={handleTitlebarDoubleClick}>
        <span className="side-ask-title wails-no-drag">
          <IconSideAsk className="ico sm" />
          <strong>侧边提问</strong>
        </span>
        <div className="review-head-actions wails-no-drag">
          {(messages.length > 0 || quote) && (
            <button
              type="button"
              className="icon-btn"
              title="清空侧边提问"
              onClick={onClearThread}
            >
              <IconTrash className="ico sm" />
            </button>
          )}
          <button type="button" className="icon-btn" onClick={onClose} title="关闭侧边提问">
            <IconClose />
          </button>
        </div>
      </div>

      {/* 当前划词引用上下文卡片 */}
      {quote?.text && (
        <div className="side-quote-card">
          <div className="side-quote-head">
            <span>
              <IconQuote className="ico xs" /> 针对选中片段提问
            </span>
            <button type="button" className="icon-btn sm" title="移除引用片段" onClick={onClearQuote}>
              <IconClose className="ico xs" />
            </button>
          </div>
          <div className="side-quote-text">{quote.text}</div>
        </div>
      )}

      {/* 独立多轮流式对话区 */}
      <div className="side-ask-scroll-wrap">
      <div className="side-ask-scroll" ref={scrollRef} onScroll={handleScroll}>
        {messages.length === 0 ? (
          <div className="side-ask-empty">
            <p>
              {quote?.text
                ? '直接在下方追问细节，不会打断或污染左侧主对话。'
                : '在左侧对话中划词点击「侧边提问」，或直接在这里快速追问。'}
            </p>
            {quote?.text && (
              <div className="side-quick-chips">
                {QUICK_PROMPTS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    className="side-quick-chip"
                    disabled={!canSend || isRunning}
                    onClick={() => submit(q)}
                  >
                    {q}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="side-ask-messages">
            {messages.map((msg) => {
              if (msg.role === 'user') {
                // 侧边用户消息去掉自动附带的上下文注释，展示更清爽
                const cleaned = msg.text.replace(/\n\n（以上引用出自当前对话片段，供参考上下文：[\s\S]*$/, '');
                return (
                  <div key={msg.id} className="side-msg user">
                    <div className="side-user-bubble">{cleaned}</div>
                  </div>
                );
              }
              const task = msg.taskId ? tasksById[msg.taskId] : undefined;
              const running = task?.status === 'queued' || task?.status === 'running';
              return (
                <div key={msg.id} className="side-msg assistant">
                  {msg.text ? (
                    <MarkdownView text={msg.text} />
                  ) : running ? (
                    <div className="thinking-dots" aria-label="正在思考">
                      <span />
                      <span />
                      <span />
                    </div>
                  ) : null}
                  {task?.error?.message && <div className="msg-error">{task.error.message}</div>}
                  {msg.text && !running && (
                    <div className="side-msg-foot">
                      <button
                        type="button"
                        className="side-bring-btn"
                        onClick={() => onQuoteToMain(msg.text)}
                        title="把这条结论引用到左侧主输入框"
                      >
                        <IconQuote className="ico xs" />
                        <span>引用到主对话</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      <ScrollToLatestButton show={showJump} onClick={jumpToLatest} placement="side-ask" />
      </div>

      {/* 侧边独立输入框 */}
      <div className="side-ask-composer">
        <textarea
          ref={inputRef}
          rows={1}
          value={draft}
          placeholder="针对选中内容继续追问…"
          onChange={(e) => setDraft(e.target.value)}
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
            if (e.key !== 'Enter' || isImeEvent) return;
            const wantsSend =
              uiPrefs.sendKey === 'mod-enter' ? e.metaKey || e.ctrlKey : !e.shiftKey && !e.metaKey && !e.ctrlKey;
            if (wantsSend) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className="side-ask-composer-foot">
          <span className="side-ask-hint">只读分析 · 不写入主对话</span>
          {isRunning ? (
            <button type="button" className="stop-btn sm" onClick={onCancel}>
              <IconStop />
              <span>停止</span>
            </button>
          ) : (
            <button
              type="button"
              className="send-btn sm"
              disabled={!canSend || !draft.trim()}
              onClick={() => submit()}
            >
              <IconSend />
              <span>发送</span>
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
