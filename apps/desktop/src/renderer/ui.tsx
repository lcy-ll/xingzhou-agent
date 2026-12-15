import { useEffect, useRef, useState } from 'react';
import type { DiffFile } from '@xingzhou/protocol';
import type { UndoPreview } from '../shared/desktop';
import { fileName } from './format';

export function diffStats(diff: string) {
  let added = 0;
  let removed = 0;
  const lines = diff.split('\n');
  const start = lines.findIndex(line => line.startsWith('@@ '));
  if (start < 0) return { added, removed };
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed };
}

/** 改动列表 + 统一 diff。对话结果、保存预览和撤销预览共用。 */
export function Diff({ files, empty = '没有文件改动。', selectedPath, onPathChange }: {
  files: DiffFile[]; empty?: string; selectedPath?: string; onPathChange?: (path: string) => void;
}) {
  const [path, setPath] = useState('');
  const file = files.find(item => item.path === (selectedPath ?? path)) ?? files[0];
  if (!file) return <p className="empty">{empty}</p>;
  return <>
    <div className="files" aria-label="变更文件">
      {files.map(item => {
        const stats = diffStats(item.diff);
        return <button key={item.path} title={item.path} className={item.path === file.path ? 'selected' : ''}
          aria-pressed={item.path === file.path} onClick={() => (onPathChange ?? setPath)(item.path)}>
          <span className="name">{fileName(item.path)}</span>
          <span className="delta"><b>+{stats.added}</b>{stats.removed > 0 && <em>−{stats.removed}</em>}</span>
        </button>;
      })}
    </div>
    <figure className="diff">
      <figcaption>{file.path}</figcaption>
      <pre aria-label={`${file.path} 的差异`}>{file.diff.split('\n').map((line, index) =>
        <code key={index} className={line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : ''}>{line || ' '}{'\n'}</code>
      )}</pre>
    </figure>
  </>;
}

/**
 * 未保存确认：文件编辑器内部（切换文件/目录）与离开或重置编辑器的入口共用同一套按钮和文案。
 * 两个按钮都只做一件事：放弃 = 执行被拦下的动作；继续编辑 = 只关掉提示，什么都不改。
 */
export function DiscardPrompt({ message = '当前文件有未保存的修改。', discard, stay }: {
  message?: string; discard: () => void; stay: () => void;
}) {
  return <div className="files-discard" role="alert">
    <span>{message}</span>
    <button className="ghost danger" onClick={discard}>放弃修改</button>
    <button className="ghost" onClick={stay}>继续编辑</button>
  </div>;
}

/** 撤销确认框：任务撤销与文件保存撤销共用。 */
export function UndoDialog({ preview, busy, error, close, confirm, title = '撤销这次改动' }: {
  preview: UndoPreview; busy: boolean; error: string; close: () => void; confirm: () => void; title?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} aria-labelledby="undo-title" onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <h2 id="undo-title">{title}</h2>
    {preview.kind === 'unavailable' ? <p className="empty">{preview.reason}</p> : <>
      {preview.kind === 'conflict' ? <div className="conflicts"><strong>有文件无法安全撤销</strong>
        <ul>{preview.conflicts.map(conflict => <li key={conflict.path}><code>{conflict.path}</code><p>{conflict.reason}</p></li>)}</ul>
        <p>为避免丢掉你的改动，冲突未解决前不能确认撤销。</p>
      </div> : <p className="empty">下面是撤销后将恢复的内容。</p>}
      <Diff files={preview.files} />
    </>}
    {error && <p role="alert" className="bubble error">{error}</p>}
    <footer>
      <button className="ghost" onClick={close} disabled={busy}>关闭</button>
      {preview.kind !== 'unavailable' && <button className="primary" onClick={confirm} disabled={busy || preview.kind === 'conflict'}>确认撤销</button>}
    </footer>
  </dialog>;
}
