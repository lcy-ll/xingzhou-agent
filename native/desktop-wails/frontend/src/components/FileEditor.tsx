/** 工作区内置文件浏览器与文本编辑器弹窗，支持保存前 Diff 预览、冲突检测与撤销上次保存。 */

import { useEffect, useRef, useState } from 'react';
import { engineCall, ProtocolError, setEditorDirty } from '../bridge';
import type { EditorTarget, ProjectDirEntry } from '../types';
import { ChangeCount } from './ChangeSummary';
import { DiffViewer } from './DiffViewer';
import { IconClose, IconFile, IconFolder, IconUndo } from './Icons';

/** 后端返回的编辑器文档快照与修订号。 */
interface EditorDocument {
  text: string;
  revision: string;
  undoId?: string;
}

/** 保存前预览返回的差异文本与增删行统计。 */
interface EditorPreview {
  diff: string;
  added: number;
  removed: number;
}

// 提取文件操作异常的可读报错文案
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : '文件操作失败。';
}

/** 文件编辑器弹窗属性。 */
interface FileEditorProps {
  target: EditorTarget;
  onClose: () => void;
}

/** 工作区文件编辑器入口弹窗，未指定路径时先进入目录浏览器。 */
export function FileEditor({ target, onClose }: FileEditorProps) {
  const [path, setPath] = useState(target.path);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);
  return (
      <dialog className="file-editor-dialog" aria-label="工作区文件编辑器" ref={dialog} onCancel={(e) => e.preventDefault()}>
        {path ? (
          <EditDocument
            target={{ ...target, path }}
            onClose={onClose}
            onBack={target.path ? undefined : () => setPath(undefined)}
          />
        ) : <FileBrowser chatId={target.chatId} onPick={setPath} onClose={onClose} />}
      </dialog>
  );
}

// 工作区目录浏览视图，支持逐级进入目录并选择待编辑文件
function FileBrowser({ chatId, onPick, onClose }: {
  chatId: string;
  onPick: (path: string) => void;
  onClose: () => void;
}) {
  const [dir, setDir] = useState('');
  const [listing, setListing] = useState<{ dir: string; entries: ProjectDirEntry[]; error?: string } | null>(null);
  useEffect(() => {
    let current = true;
    void engineCall<ProjectDirEntry[]>('editor.list', { chatId, path: dir }).then(
      (entries) => { if (current) setListing({ dir, entries }); },
      (error) => { if (current) setListing({ dir, entries: [], error: errorMessage(error) }); },
    );
    return () => { current = false; };
  }, [chatId, dir]);
  const visible = listing?.dir === dir ? listing : null;
  return (
    <div className="file-browser" onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>
      <header className="file-editor-head">
        <div><strong>打开工作区文件</strong><small>{dir || '工作区根目录'}</small></div>
        <button type="button" className="icon-btn" autoFocus onClick={onClose} aria-label="关闭"><IconClose /></button>
      </header>
      <div className="file-browser-content">
        {dir && (
          <button type="button" className="btn-ghost sm" onClick={() => setDir(dir.slice(0, Math.max(0, dir.lastIndexOf('/'))))}>
            返回上级目录
          </button>
        )}
        {!visible && <div className="review-empty">正在读取目录…</div>}
        {visible?.error && <div className="file-editor-error" role="alert">{visible.error}</div>}
        {visible && !visible.error && visible.entries.length === 0 && <div className="review-empty">此目录没有可打开的文件。</div>}
        {visible?.entries.map((entry) => {
          const next = dir ? `${dir}/${entry.name}` : entry.name;
          return (
            <button
              key={entry.name}
              type="button"
              className="file-browser-entry"
              onClick={() => entry.kind === 'directory' ? setDir(next) : onPick(next)}
            >
              {entry.kind === 'directory' ? <IconFolder /> : <IconFile />}
              <span>{entry.name}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// 退出或切换文档前待确认的动作类型
type ExitAction = 'close' | 'back' | 'reload';

// 单文件编辑与保存前差异预览视图
function EditDocument({ target, onClose, onBack }: FileEditorProps & { onBack?: () => void }) {
  const { chatId, taskId, path } = target;
  const [doc, setDoc] = useState<EditorDocument | null>(null);
  const [draft, setDraft] = useState('');
  const [preview, setPreview] = useState<EditorPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [status, setStatus] = useState('');
  const [pendingExit, setPendingExit] = useState<ExitAction | null>(null);
  const [reload, setReload] = useState(0);
  const base = doc?.text.replaceAll('\r\n', '\n') || '';
  const dirty = Boolean(doc && draft !== base);
  const params = { chatId, taskId, path };

  useEffect(() => { void setEditorDirty(dirty).catch(() => {}); }, [dirty]);
  useEffect(() => () => { void setEditorDirty(false).catch(() => {}); }, []);

  // 用最新文档快照重置编辑器基线并清空预览态
  const apply = (document: EditorDocument) => {
    setDoc(document);
    setDraft(document.text.replaceAll('\r\n', '\n'));
    setPreview(null);
  };

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError('');
    setConflict(false);
    void engineCall<EditorDocument>('editor.open', { chatId, taskId, path }).then(
      (document) => { if (current) apply(document); },
      (cause) => { if (current) setError(errorMessage(cause)); },
    ).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [chatId, taskId, path, reload]);

  // 执行实际的关闭、返回列表或重新加载动作
  const exit = (action: ExitAction) => {
    setPendingExit(null);
    if (action === 'close') onClose();
    if (action === 'back') onBack?.();
    if (action === 'reload') setReload((revision) => revision + 1);
  };

  // 有未保存改动时先弹出确认条，否则直接执行退出动作
  const requestExit = (action: ExitAction) => {
    if (busy) return;
    if (dirty) setPendingExit(action);
    else exit(action);
  };

  // 统一处理差异预览、写入保存与撤销上次手动保存请求
  const submit = async (action: 'preview' | 'save' | 'undo') => {
    if (!doc || busy || pendingExit || conflict) return;
    if (action === 'undo' ? dirty || !doc.undoId : !dirty) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      if (action === 'undo') {
        apply(await engineCall<EditorDocument>('editor.undo', { ...params, undoId: doc.undoId }));
        setStatus('已撤销上次手动保存。');
      } else {
        // 文本框内部使用 LF，保存时保留原文件统一的 CRLF 格式。
        const text = doc.text.includes('\r\n') && !base.includes('\r') &&
          !doc.text.replaceAll('\r\n', '').includes('\n')
          ? draft.replaceAll('\n', '\r\n')
          : draft;
        const payload = { ...params, revision: doc.revision, text };
        if (action === 'preview') {
          setPreview(await engineCall<EditorPreview>('editor.preview', payload));
        } else {
          apply(await engineCall<EditorDocument>('editor.save', payload));
          setStatus('已保存到本地文件。');
        }
      }
    } catch (cause) {
      setError(errorMessage(cause));
      setConflict(cause instanceof ProtocolError && cause.code === 'file_conflict');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="file-editor-layout" onKeyDown={(e) => {
      if (e.key === 'Escape') {
        if (pendingExit) setPendingExit(null);
        else requestExit('close');
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void submit('preview');
      }
    }}>
      <header className="file-editor-head">
        <div>
          <strong>{preview ? '保存前预览' : '编辑文件'}</strong>
          <small title={path}>{path}</small>
        </div>
        {dirty && <span className="file-editor-dirty">未保存</span>}
        <button type="button" className="icon-btn" autoFocus onClick={() => requestExit('close')} disabled={busy} aria-label="关闭编辑器">
          <IconClose />
        </button>
      </header>
      {pendingExit && (
        <div className="file-editor-confirm" role="alert">
          <span>放弃当前未保存的改动？</span>
          <button type="button" className="btn-outline sm" onClick={() => setPendingExit(null)}>继续编辑</button>
          <button type="button" className="btn-ghost sm" onClick={() => exit(pendingExit)}>放弃改动</button>
        </div>
      )}
      {error && <div className="file-editor-error" role="alert">{error}</div>}
      {loading && <div className="review-empty">正在读取文件…</div>}
      {!loading && doc && (
        preview ? (
          <div className="file-editor-preview">
            <DiffViewer diff={preview.diff} />
          </div>
        ) : (
          <textarea
            className="file-editor-input"
            aria-label="文件内容"
            spellCheck={false}
            autoFocus
            readOnly={busy || Boolean(pendingExit)}
            value={draft}
            onChange={(e) => { setDraft(e.target.value); setStatus(''); }}
          />
        )
      )}
      <footer className="file-editor-footer">
        {onBack && <button type="button" className="btn-ghost sm" disabled={busy} onClick={() => requestExit('back')}>文件列表</button>}
        <span className="file-editor-status" role="status">
          {status}
          {preview && <ChangeCount added={preview.added} removed={preview.removed} />}
        </span>
        {(conflict || (!doc && error)) && (
          <button type="button" className="btn-outline sm" disabled={busy || loading} onClick={() => requestExit('reload')}>重新读取</button>
        )}
        {!dirty && doc?.undoId && (
          <button type="button" className="btn-ghost sm" disabled={busy || conflict || loading} onClick={() => void submit('undo')}>
            <IconUndo className="ico sm" />撤销上次保存
          </button>
        )}
        {preview ? (
          <>
            <button type="button" className="btn-ghost sm" disabled={busy || Boolean(pendingExit)} onClick={() => setPreview(null)}>返回编辑</button>
            <button type="button" className="btn-primary sm" disabled={busy || conflict || Boolean(pendingExit)} onClick={() => void submit('save')}>保存到文件</button>
          </>
        ) : (
          <button type="button" className="btn-primary sm" disabled={!dirty || busy || loading || conflict || Boolean(pendingExit)} onClick={() => void submit('preview')}>
            预览更改
          </button>
        )}
      </footer>
    </div>
  );
}
