import { useEffect, useRef, useState } from 'react';
import type { DesktopProject, FileListing, FileSave, SavePreview, UndoPreview } from '../../shared/desktop';
import { bytesText, errorText } from '../format';
import { DiscardPrompt, Diff, UndoDialog } from '../ui';
import './files.css';

const api = window.desktopTasks;
const openableHtmlPattern = /\.(?:html?|svg)$/i;

type Open = { path: string; text: string; hash: string; bytes: number };
type SaveRef = Pick<FileSave, 'saveId' | 'path'>;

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
  const [save, setSave] = useState<SaveRef>();
  const [saveRevision, setSaveRevision] = useState(0);
  const [saveLookupError, setSaveLookupError] = useState('');
  const [preview, setPreview] = useState<SavePreview>();
  const [undo, setUndo] = useState<{ save: SaveRef; preview: UndoPreview }>();
  const [discard, setDiscard] = useState<(() => void) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // 保存已落盘但回读失败：撤销入口照常可用，编辑器里的指纹已经对不上磁盘，再次保存会按冲突处理。
  const [unverified, setUnverified] = useState(false);
  const listFailed = useRef(false);
  const listedKey = useRef('');
  const seenTasks = useRef(new Map<string, { status: string; seq: number }>());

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
    setUnverified(false);
    setSaveLookupError('');
  }, [projectDir, demo]);

  useEffect(() => {
    if (demo || !projectDir) return;
    let cancelled = false;
    api.latestFileSave({ projectDir })
      .then(latest => {
        if (cancelled) return;
        setSave(latest ?? undefined);
        setSaveLookupError('');
      })
      .catch(error => { if (!cancelled) setSaveLookupError(errorText(error)); });
    return () => { cancelled = true; };
  }, [projectDir, demo, saveRevision]);

  useEffect(() => {
    if (demo || !projectDir) return;
    let cancelled = false;
    // 换目录或换项目才清空目录树；任务改过磁盘后的刷新直接替换，免得树一直闪。
    const key = `${projectDir}|${dir}`;
    if (listedKey.current !== key) { listedKey.current = key; setListing(undefined); }
    api.listFiles({ projectDir, dir })
      .then(result => {
        if (cancelled) return;
        setListing(result);
        // 只清掉列举自己留下的报错，别把保存或读取的报错顺手抹了。
        if (listFailed.current) { listFailed.current = false; setError(''); }
      })
      .catch(error => { if (!cancelled) { listFailed.current = true; setError(errorText(error)); } });
    return () => { cancelled = true; };
  }, [projectDir, dir, demo, revision]);

  // 任务改过磁盘就重列目录：轮询本项目的任务，任务状态变化或出现 file_changed / 结束事件时刷新一次。
  useEffect(() => {
    if (demo || !projectDir) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ended = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
    seenTasks.current.clear();
    async function watch() {
      try {
        const { tasks } = await api.listTasks({ projectDir });
        const alive = new Set(tasks.map(task => task.id));
        for (const id of [...seenTasks.current.keys()]) if (!alive.has(id)) seenTasks.current.delete(id);
        let changed = false;
        for (const task of tasks) {
          const before = seenTasks.current.get(task.id);
          if (!before) {
            // 第一次见到：只记状态；已结束的任务不再拉历史，活跃任务从事件开头拉一次以对齐序号。
            seenTasks.current.set(task.id, { status: task.status, seq: ended.has(task.status) ? Number.MAX_SAFE_INTEGER : 0 });
            continue;
          }
          if (before.status !== task.status) changed = true;
          if (ended.has(task.status)) { seenTasks.current.set(task.id, { status: task.status, seq: before.seq }); continue; }
          const { events, nextSeq } = await api.getEvents({ taskId: task.id, afterSeq: before.seq });
          if (events.some(event => event.type === 'file_changed' || event.type === 'terminal')) changed = true;
          seenTasks.current.set(task.id, { status: task.status, seq: nextSeq });
        }
        if (changed && !cancelled) setRevision(value => value + 1);
      } catch {
        // 轮询失败不打扰用户，下一轮再试。
      }
      if (!cancelled) timer = setTimeout(watch, 1000);
    }
    void watch();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [projectDir, demo]);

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
      setUnverified(false);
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
      setUnverified(false);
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
      const result = await api.saveFile({ projectDir, path: open.path, text: draft, baseHash: open.hash })
        .finally(() => setSaveRevision(value => value + 1));
      // 写入已经落盘，撤销入口必须立刻可用；后面回读失败也不能把它一起吞掉。
      setSave(result);
      setPreview(undefined);
      setNotice('已保存到磁盘。');
      setRevision(value => value + 1);
      try {
        const content = await api.readFile({ projectDir, path: result.path });
        setOpen(content);
        setDraft(content.text);
        setUnverified(false);
      } catch (error) {
        // 文件被删、被换权限或被占用了：内容已经写进去过，编辑器里的指纹对不上磁盘，
        // 不强行恢复（那是撤销该做的事），只把状态说清楚。
        setUnverified(true);
        setError(`已保存到磁盘，但重新读取失败：${errorText(error)}。可以用「撤销上次保存」退回保存前的内容。`);
      }
    });
  }

  function requestUndo() {
    if (!projectDir || !save || busy) return;
    const previewUndo = () => void run(async () => {
      try {
        setUndo({ save, preview: await api.previewFileUndo({ projectDir, saveId: save.saveId }) });
      } catch (error) {
        setUndo({ save, preview: { kind: 'unavailable', reason: errorText(error) } });
      }
    });
    if (open?.path === save.path) guard(previewUndo);
    else previewUndo();
  }

  function confirmUndo() {
    if (!projectDir || !undo || busy) return;
    const { save } = undo;
    void run(async () => {
      const result = await api.undoFileSave({ projectDir, saveId: save.saveId });
      if (!result.undone) {
        setUndo({ save, preview: await api.previewFileUndo({ projectDir, saveId: save.saveId }) });
        throw new Error('复核未通过，撤销已取消。');
      }
      setSave(undefined);
      setUndo(undefined);
      setNotice('已撤销上次保存。');
      setRevision(value => value + 1);
      setSaveRevision(value => value + 1);
      if (open?.path === save.path) {
        try {
          const content = await api.readFile({ projectDir, path: save.path });
          setOpen(content);
          setDraft(content.text);
          setUnverified(false);
        } catch (error) {
          setUnverified(true);
          setError(`已撤销上次保存，但重新读取失败：${errorText(error)}`);
        }
      }
    });
  }

  function openLocally() {
    if (!projectDir || !open || busy) return;
    void run(async () => {
      await api.openHtmlFile({ projectDir, path: open.path });
      setNotice(`已在本地打开 ${open.path}。`);
    });
  }

  if (demo) return <section className="files-layout single" aria-label="项目文件">
    <p className="empty">演示模式不读写真实文件。请切到「真实执行」并绑定一个项目目录。</p>
  </section>;
  if (!project) return <section className="files-layout single" aria-label="项目文件">
    <p className="empty">点左侧「项目」旁的加号绑定目录，就能浏览和编辑项目文件。</p>
  </section>;

  const segments = dir === '.' ? [] : dir.split('/');

  return <div className="files-layout">
    <nav className="files-tree" aria-label="项目文件">
      <div className="files-crumbs" aria-label="路径">
        <button onClick={() => enter('.')} disabled={busy || dir === '.'}>项目根</button>
        {segments.map((segment, index) => {
          const path = segments.slice(0, index + 1).join('/');
          return <button key={path} onClick={() => enter(path)} disabled={busy || path === dir}>{segment}</button>;
        })}
      </div>
      {listing ? <>
        {listing.entries.map(entry => entry.kind === 'directory'
          ? <button key={entry.path} className="files-entry directory" disabled={busy} onClick={() => enter(entry.path)}>{entry.name}</button>
          : <button key={entry.path} className={`files-entry file${open?.path === entry.path ? ' chosen' : ''}`}
            data-size={bytesText(entry.bytes)} disabled={busy} onClick={() => openFile(entry.path)}>{entry.name}</button>)}
        {listing.entries.length === 0 && <p className="empty">这个目录是空的。</p>}
        {listing.truncated && <p className="empty">条目太多，只列出前面一部分。</p>}
      </> : <p className="empty">正在读取目录…</p>}
    </nav>

    <section className="files-editor" aria-label="文件编辑">
      {save && <header className="files-editor-head">
        <p>上次保存：<code>{save.path}</code></p>
        <button className="ghost" onClick={requestUndo} disabled={busy}>撤销上次保存</button>
      </header>}
      {saveLookupError && <p role="alert" className="bubble error">无法读取上次保存：{saveLookupError}</p>}
      {open ? <>
        <header className="files-editor-head">
          <div>
            <h2>{open.path}</h2>
            <p>{bytesText(open.bytes)}{dirty && ' · 有未保存的修改'}{unverified && ' · 磁盘内容未能重新读取，再次保存会按冲突处理'}</p>
          </div>
          <div className="actions">
            {openableHtmlPattern.test(open.path) && (
              <button className="ghost" onClick={openLocally} disabled={busy} title={`用本地浏览器打开 ${open.path}`}>本地打开</button>
            )}
            <button className="ghost" onClick={reload} disabled={busy}>重新载入</button>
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
    {undo && <UndoDialog preview={undo.preview} busy={busy} error={error} title="撤销这次保存"
      close={() => setUndo(undefined)} confirm={confirmUndo} />}
  </div>;
}
