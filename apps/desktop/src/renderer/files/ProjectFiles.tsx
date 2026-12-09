import { useEffect, useRef, useState } from 'react';
import type { DesktopProject, FileListing, FileSave, SavePreview, UndoPreview } from '../../shared/desktop';
import { bytesText, errorText } from '../format';
import { DiscardPrompt, Diff, UndoDialog } from '../ui';
import './files.css';

const api = window.desktopTasks;

type Open = { path: string; text: string; hash: string; bytes: number };

function SaveDialog({ preview, busy, error, close, confirm, reload }: {
  preview: SavePreview; busy: boolean; error: string;
  close: () => void; confirm: () => void; reload: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} aria-labelledby="save-title" onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <h2 id="save-title">保存前确认改动</h2>
    {preview.kind === 'conflict'
      ? <div className="conflicts"><strong>磁盘上的文件已经变了</strong><p>{preview.reason}</p></div>
      : <>
        <p className="empty">下面是保存后会写入磁盘的内容（{bytesText(preview.kind === 'ready' ? preview.bytes : 0)}）。</p>
        {preview.kind === 'ready' && <Diff files={preview.files} empty="内容没有变化。" />}
      </>}
    {error && <p role="alert" className="bubble error">{error}</p>}
    <footer>
      <button className="ghost" onClick={close} disabled={busy}>取消</button>
      {preview.kind === 'conflict'
        ? <button className="primary" onClick={reload} disabled={busy}>重新载入</button>
        : <button className="primary" onClick={confirm} disabled={busy}>确认保存</button>}
    </footer>
  </dialog>;
}

/**
 * 项目文件视图：浏览目录、打开文件、编辑保存、保存前预览、保存后撤销。
 * 所有读写都走主进程并限定在已绑定的项目目录内；这里只负责界面与冲突提示。
 *
 * 组件内部的离开（切换文件、进入目录）在这里确认；会卸载或重置本组件的入口
 * （切换视图、项目、模式，解绑项目）在 index.tsx 里确认，它靠 onDirtyChange 得知有没有草稿。
 */
export function ProjectFiles({ project, demo, onDirtyChange }: {
  project?: DesktopProject; demo: boolean; onDirtyChange?: (dirty: boolean) => void;
}) {
  const [dir, setDir] = useState('.');
  const [revision, setRevision] = useState(0);
  const [listing, setListing] = useState<FileListing>();
  const [open, setOpen] = useState<Open>();
  const [draft, setDraft] = useState('');
  const [save, setSave] = useState<FileSave>();
  const [preview, setPreview] = useState<SavePreview>();
  const [undo, setUndo] = useState<UndoPreview>();
  const [discard, setDiscard] = useState<(() => void) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const projectDir = project?.dir;
  const dirty = !!open && draft !== open.text;

  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  // 卸载即没有草稿了，别让外层还以为有未保存的修改。
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  // 兜底：项目目录或模式变了，旧目录的内容不能再留在编辑器里。
  // 带草稿时的切换已在 index.tsx 里先确认过，走到这里说明没有未保存的修改。
  useEffect(() => {
    setDir('.'); setListing(undefined); setOpen(undefined); setDraft(''); setSave(undefined);
    setPreview(undefined); setUndo(undefined); setDiscard(null); setError(''); setNotice('');
  }, [projectDir, demo]);

  useEffect(() => {
    if (demo || !projectDir) return;
    let cancelled = false;
    setListing(undefined);
    api.listFiles({ projectDir, dir })
      .then(result => { if (!cancelled) { setListing(result); setError(''); } })
      .catch(error => { if (!cancelled) setError(errorText(error)); });
    return () => { cancelled = true; };
  }, [projectDir, dir, demo, revision]);

  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await operation(); } catch (error) { setError(errorText(error)); } finally { setBusy(false); }
  }

  /** 有未保存修改时，先问一句再丢弃。 */
  function guard(action: () => void) {
    if (dirty) setDiscard(() => action);
    else action();
  }

  function enter(next: string) {
    guard(() => { setDir(next); setNotice(''); });
  }

  function openFile(path: string) {
    if (!projectDir) return;
    guard(() => void run(async () => {
      const content = await api.readFile({ projectDir, path });
      setOpen(content);
      setDraft(content.text);
      setSave(undefined);
      setNotice('');
    }));
  }

  function reload() {
    if (!projectDir || !open) return;
    void run(async () => {
      const content = await api.readFile({ projectDir, path: open.path });
      setOpen(content);
      setDraft(content.text);
      setPreview(undefined);
      setNotice('已重新载入磁盘上的内容。');
    });
  }

  function requestSave() {
    if (!projectDir || !open || busy) return;
    void run(async () => {
      const result = await api.previewSave({ projectDir, path: open.path, text: draft, baseHash: open.hash });
      if (result.kind === 'unchanged') { setNotice('内容没有变化，不需要保存。'); return; }
      setPreview(result);
    });
  }

  function confirmSave() {
    if (!projectDir || !open) return;
    void run(async () => {
      const result = await api.saveFile({ projectDir, path: open.path, text: draft, baseHash: open.hash });
      const content = await api.readFile({ projectDir, path: result.path });
      setOpen(content);
      setDraft(content.text);
      setSave(result);
      setPreview(undefined);
      setNotice('已保存到磁盘。');
      setRevision(value => value + 1);
    });
  }

  function requestUndo() {
    if (!projectDir || !save || busy) return;
    void run(async () => { setUndo(await api.previewFileUndo({ projectDir, saveId: save.saveId })); });
  }

  function confirmUndo() {
    if (!projectDir || !save) return;
    void run(async () => {
      const result = await api.undoFileSave({ projectDir, saveId: save.saveId });
      if (!result.undone) throw new Error('文件在预览之后又被改过，撤销已取消。');
      const content = await api.readFile({ projectDir, path: save.path });
      setOpen(content);
      setDraft(content.text);
      setSave(undefined);
      setUndo(undefined);
      setNotice('已撤销上次保存。');
      setRevision(value => value + 1);
    });
  }

  if (demo) return <section className="files-layout single" aria-label="项目文件">
    <p className="empty">演示模式不读写真实文件。请切到「真实执行」并绑定一个项目目录。</p>
  </section>;
  if (!project) return <section className="files-layout single" aria-label="项目文件">
    <p className="empty">先在左侧用「＋ 选择项目目录」绑定一个项目，再浏览和编辑它的文件。</p>
  </section>;

  const segments = dir === '.' ? [] : dir.split('/');

  return <div className="files-layout">
    <nav className="files-tree" aria-label="项目文件">
      <div className="files-crumbs" aria-label="路径">
        <button onClick={() => enter('.')} disabled={dir === '.'}>项目根</button>
        {segments.map((segment, index) => {
          const path = segments.slice(0, index + 1).join('/');
          return <button key={path} onClick={() => enter(path)} disabled={path === dir}>{segment}</button>;
        })}
      </div>
      {listing ? <>
        {listing.entries.map(entry => entry.kind === 'directory'
          ? <button key={entry.path} className="files-entry directory" onClick={() => enter(entry.path)}>{entry.name}</button>
          : <button key={entry.path} className={`files-entry file${open?.path === entry.path ? ' chosen' : ''}`}
            data-size={bytesText(entry.bytes)} onClick={() => openFile(entry.path)}>{entry.name}</button>)}
        {listing.entries.length === 0 && <p className="empty">这个目录是空的。</p>}
        {listing.truncated && <p className="empty">条目太多，只列出前面一部分。</p>}
      </> : <p className="empty">正在读取目录…</p>}
    </nav>

    <section className="files-editor" aria-label="文件编辑">
      {open ? <>
        <header className="files-editor-head">
          <div>
            <h2>{open.path}</h2>
            <p>{bytesText(open.bytes)}{dirty && ' · 有未保存的修改'}</p>
          </div>
          <div className="actions">
            <button className="ghost" onClick={reload} disabled={busy}>重新载入</button>
            <button className="ghost" onClick={requestUndo} disabled={busy || !save}>撤销上次保存</button>
            <button className="primary" onClick={requestSave} disabled={busy || !dirty}>保存</button>
          </div>
        </header>
        <textarea className="files-area" value={draft} spellCheck={false} disabled={busy} aria-label={`${open.path} 的内容`}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') { event.preventDefault(); requestSave(); }
          }} />
      </> : <p className="empty">从左侧打开一个文件就可以直接编辑。保存前会先给你看改动，保存后可以撤销。</p>}
      {discard && <DiscardPrompt stay={() => setDiscard(null)}
        discard={() => { const action = discard; setDiscard(null); action(); }} />}
      {notice && <p className="files-notice">{notice}</p>}
      {error && <p role="alert" className="bubble error">{error}</p>}
    </section>

    {preview && <SaveDialog preview={preview} busy={busy} error={error} close={() => setPreview(undefined)}
      confirm={confirmSave} reload={reload} />}
    {undo && <UndoDialog preview={undo} busy={busy} error={error} title="撤销这次保存"
      close={() => setUndo(undefined)} confirm={confirmUndo} />}
  </div>;
}
