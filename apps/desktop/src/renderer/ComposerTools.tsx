import { useEffect, useRef, useState } from 'react';
import type { FileEntry, FileListing } from '../shared/desktop';
import { errorText } from './format';

type Reference = Pick<FileEntry, 'path' | 'name' | 'kind'>;
export type ComposerContext = { references: Reference[]; goal: string; planOnly: boolean };
export const emptyComposerContext: ComposerContext = { references: [], goal: '', planOnly: false };

export function buildTaskPrompt(prompt: string, { references, goal }: ComposerContext) {
  const parts = [prompt.trim()];
  if (goal) parts.push(`任务目标：${goal}`);
  if (references.length) {
    parts.push(['任务引用（项目相对路径，请按需通过文件工具读取）：', ...references.map(reference =>
      `- ${reference.kind === 'directory' ? '文件夹' : '文件'} ${JSON.stringify(reference.path)}`,
    )].join('\n'));
  }
  return parts.join('\n\n');
}

const maxReferences = 16;

function ReferencePicker({ projectDir, selected, close, confirm }: {
  projectDir: string; selected: Reference[]; close: () => void; confirm: (selected: Reference[]) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [path, setPath] = useState('.');
  const [selection, setSelection] = useState(selected);
  const [listing, setListing] = useState<FileListing>();
  const [failure, setFailure] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    let cancelled = false;
    window.desktopTasks.listFiles({ projectDir, dir: path }).then(response => {
      if (!cancelled) setListing(response);
    }).catch(error => {
      if (!cancelled) setFailure(errorText(error));
    });
    return () => { cancelled = true; };
  }, [projectDir, path, attempt]);

  function navigate(next: string) {
    setFailure('');
    setListing(undefined);
    setPath(next);
  }

  function toggle(entry: FileEntry) {
    setSelection(previous => {
      if (previous.some(reference => reference.path === entry.path)) return previous.filter(reference => reference.path !== entry.path);
      return previous.length === maxReferences ? previous : [...previous, { path: entry.path, name: entry.name, kind: entry.kind }];
    });
  }

  return <dialog ref={dialog} className="reference-picker" aria-labelledby="reference-picker-title"
    onCancel={event => { event.preventDefault(); close(); }}>
    <h2 id="reference-picker-title">添加文件和文件夹</h2>
    <p className="composer-dialog-note">将选中的项目相对路径加入指令，Agent 可按需读取。</p>
    <div className="reference-pick-location">
      <button type="button" className="ghost" disabled={path === '.'} onClick={() => navigate(path.split('/').slice(0, -1).join('/') || '.')}>上一级</button>
      <code>{path === '.' ? '项目根目录' : path}</code>
    </div>
    {failure ? <div role="alert" className="reference-pick-error">
      <p>{failure}</p>
      <button type="button" className="ghost" onClick={() => { setFailure(''); setAttempt(previous => previous + 1); }}>重试</button>
    </div> : listing ? <div className="reference-pick-list">
      {listing.entries.map(entry => {
        const checked = selection.some(reference => reference.path === entry.path);
        return <div key={entry.path} className="reference-pick-row">
          <input type="checkbox" aria-label={`选择 ${entry.path}`} checked={checked} disabled={!checked && selection.length === maxReferences}
            onChange={() => toggle(entry)} />
          {entry.kind === 'directory'
            ? <button type="button" onClick={() => navigate(entry.path)} title={`打开 ${entry.path}`}>{entry.name}<small>文件夹 ›</small></button>
            : <span className="reference-pick-name">{entry.name}</span>}
        </div>;
      })}
      {!listing.entries.length && <p className="empty">此目录没有可选路径。</p>}
      {listing.truncated && <p className="empty">当前目录列表已截断。</p>}
    </div> : <p className="empty" role="status">正在读取项目目录…</p>}
    <footer>
      {selection.length > 0 && <span className="reference-pick-count" role="status">已选 {selection.length} 项{selection.length === maxReferences && ' · 已达上限'}</span>}
      <button type="button" className="ghost" onClick={close}>取消</button>
      <button type="button" className="primary" onClick={() => confirm(selection)}>确认引用</button>
    </footer>
  </dialog>;
}

function GoalDialog({ initial, close, confirm }: { initial: string; close: () => void; confirm: (goal: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [goal, setGoal] = useState(initial);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="goal-dialog" aria-labelledby="goal-dialog-title"
    onCancel={event => { event.preventDefault(); close(); }}>
    <h2 id="goal-dialog-title">任务目标</h2>
    <p className="composer-dialog-note">继续当前对话时，目标会随指令一同发送。</p>
    <input autoFocus aria-label="任务目标" value={goal} maxLength={300} placeholder="例如：保证已有测试全部通过"
      onChange={event => setGoal(event.target.value)} onKeyDown={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); confirm(goal.trim()); }
      }} />
    <footer>
      <button type="button" className="ghost" onClick={close}>取消</button>
      <button type="button" className="primary" onClick={() => confirm(goal.trim())}>保存目标</button>
    </footer>
  </dialog>;
}

export function ComposerTools({ value, onChange, projectDir, disabled, planLocked }: {
  value: ComposerContext; onChange: (next: ComposerContext) => void; projectDir?: string; disabled: boolean; planLocked?: boolean;
}) {
  const [panel, setPanel] = useState<'add' | 'references' | 'goal'>();
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  function close() {
    setPanel(undefined);
    requestAnimationFrame(() => trigger.current?.focus());
  }

  useEffect(() => {
    if (panel !== 'add') return;
    menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    function outside(event: PointerEvent) {
      if (!container.current?.contains(event.target as Node)) setPanel(undefined);
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [panel]);

  useEffect(() => {
    function onShortcut(event: KeyboardEvent) {
      if (disabled || !projectDir || (panel && panel !== 'add') || !(event.metaKey || event.ctrlKey)
          || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'u' || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      setPanel('references');
    }
    document.addEventListener('keydown', onShortcut);
    return () => document.removeEventListener('keydown', onShortcut);
  }, [disabled, panel, projectDir]);

  return <div className="composer-tools" ref={container} onKeyDown={event => {
    if (event.key === 'Escape' && panel === 'add') { event.preventDefault(); close(); }
  }}>
    <button ref={trigger} type="button" className="composer-add" aria-label="添加" aria-expanded={panel === 'add'}
      aria-controls="composer-add-options" title="添加" disabled={disabled}
      onClick={() => setPanel(panel === 'add' ? undefined : 'add')}>＋</button>
    {panel === 'add' && <div ref={menu} id="composer-add-options" className="composer-add-options" role="group" aria-label="添加到任务">
      <button type="button" disabled={!projectDir} onClick={() => setPanel('references')}>
        <span>文件和文件夹</span><small>引用项目路径</small>
      </button>
      <button type="button" onClick={() => setPanel('goal')}>
        <span>任务目标</span><small>{value.goal ? '编辑目标' : '随指令发送'}</small>
      </button>
      <button type="button" aria-pressed={value.planOnly} disabled={planLocked} onClick={() => { onChange({ ...value, planOnly: !value.planOnly }); close(); }}>
        <span>计划模式</span><small>{planLocked ? '本轮模式已固定' : value.planOnly ? '已启用 · 只读' : '只读分析项目'}</small>
      </button>
    </div>}
    {panel === 'references' && projectDir && <ReferencePicker projectDir={projectDir} selected={value.references} close={close}
      confirm={references => { onChange({ ...value, references }); close(); }} />}
    {panel === 'goal' && <GoalDialog initial={value.goal} close={close} confirm={goal => { onChange({ ...value, goal }); close(); }} />}
  </div>;
}

export function ComposerContextChips({ value, onChange, disabled }: {
  value: ComposerContext; onChange: (next: ComposerContext) => void; disabled: boolean;
}) {
  if (!value.planOnly && !value.goal && !value.references.length) return null;
  return <div className="composer-context" aria-label="当前任务附加项">
    {value.planOnly && <button type="button" className="plan-chip" title="关闭计划模式" disabled={disabled}
      onClick={() => onChange({ ...value, planOnly: false })}><span>计划模式 · 只读</span><i aria-hidden="true">×</i></button>}
    {value.goal && <button type="button" title={`移除任务目标 ${value.goal}`} disabled={disabled}
      onClick={() => onChange({ ...value, goal: '' })}><span>目标 · {value.goal}</span><i aria-hidden="true">×</i></button>}
    {value.references.map(reference => <button type="button" key={reference.path} title={`移除 ${reference.path}`} disabled={disabled}
      onClick={() => onChange({ ...value, references: value.references.filter(item => item.path !== reference.path) })}>
      <span>{reference.name}{reference.kind === 'directory' ? '/' : ''}</span><i aria-hidden="true">×</i>
    </button>)}
  </div>;
}
