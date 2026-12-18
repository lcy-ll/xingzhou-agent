/** 桌面端快捷动作层，监听全局“快问”浮窗唤起事件与每日定时任务触发器。 */

import { useEffect, useRef, useState } from 'react';
import { closeQuick, engineCall } from '../bridge';
import { filesToDraftImages } from '../draftImages';
import type { DraftImage } from '../types';
import type { useEngine } from '../hooks/useEngine';
import './desktopActions.css';

/** 桌面端快捷动作组件属性。 */
type Props = Pick<ReturnType<typeof useEngine>, 'startFresh' | 'raiseNotice'> & { ready: boolean };

/** 承载桌面快问弹窗及定时任务轮询调度的全局组件。 */
export function DesktopActions({ startFresh, raiseNotice, ready }: Props) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [images, setImages] = useState<DraftImage[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(
    () =>
      window.runtime?.EventsOn('desktop:quick', () => {
        setOpen(true);
        input.current?.focus();
      }),
    [],
  );
  useEffect(
    () =>
      window.runtime?.EventsOn('desktop:emergency-stop', () => {
        raiseNotice('warn', '已触发全局急停（⌘⇧Esc），所有桌面操控任务已中止。');
      }),
    [raiseNotice],
  );
  useEffect(() => {
    if (!ready) return;
    const tick = async () => {
      try {
        const jobs = await engineCall<{ prompt: string; projectId: string }[]>('schedule.due');
        for (const job of jobs) {
          try {
            await startFresh(job.prompt, [], job.projectId);
          } catch (err) {
            raiseNotice('warn', String(err));
          }
        }
      } catch (err) {
        raiseNotice('warn', String(err));
      }
    };
    return window.runtime?.EventsOn('desktop:tick', tick);
  }, [ready, startFresh, raiseNotice]);
  if (!open) return null;
  // 关闭快问浮层并通知原生壳收起窗口
  function close() {
    setOpen(false);
    setError('');
    void closeQuick();
  }
  // 将快问文本和截图作为新会话发送给引擎
  async function send() {
    if (busy || (!text.trim() && !images.length)) return;
    setBusy(true);
    try {
      if (await startFresh(text, images)) {
        setText('');
        setImages([]);
        close();
      } else setError('发送失败，请检查模型设置');
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="quick-layer" role="dialog" aria-label="快问">
      <div className="quick-card">
        <header>
          <strong>行舟 · 快问</strong>
          <button className="btn-ghost" onClick={close}>
            关闭 Esc
          </button>
        </header>
        <textarea
          autoFocus
          ref={input}
          placeholder="提个问题，或粘贴截图…"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') close();
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          onPaste={async (e) => {
            const files = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith('image/'));
            if (!files.length) return;
            e.preventDefault();
            const { valid, error } = await filesToDraftImages(files);
            setImages((current) => [...current, ...valid]);
            setError(error || '');
          }}
        />
        <footer>
          {images.map((image) => (
            <button
              key={image.localId}
              title="移除图片"
              onClick={() => setImages(images.filter((i) => i !== image))}
            >
              <img src={image.previewUrl} alt="截图" />
            </button>
          ))}
          <small>{error}</small>
          <button className="btn-primary" disabled={busy} onClick={send}>
            发送 ↵
          </button>
        </footer>
      </div>
    </div>
  );
}
