import { useState } from 'react';
import type { PendingInstruction } from '@xingzhou/protocol';
import { errorText } from './format';

export function PendingInstructions({ instructions, update }: {
  instructions: readonly PendingInstruction[];
  update: (id: string, text?: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState<PendingInstruction>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(id: string, text?: string) {
    setBusy(true);
    setError('');
    try {
      await update(id, text);
      if (editing?.id === id) setEditing(undefined);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!instructions.length && !editing && !error) return null;
  const editingPending = editing && instructions.some(instruction => instruction.id === editing.id);
  return <section className="pending-instructions" aria-label="待处理的补充指令">
    <span className="pending-heading" aria-live="polite">待处理的补充指令 {instructions.length}</span>
    {instructions.map(instruction => <div className="pending-instruction" key={instruction.id}>
      <span title={instruction.text}>{[instruction.text, instruction.imageIds?.length ? `${instruction.imageIds.length} 张图片` : ''].filter(Boolean).join(' · ')}</span>
      <button className="ghost" type="button" disabled={busy} onClick={() => { setError(''); setEditing(instruction); }}>编辑</button>
      <button className="ghost" type="button" disabled={busy} onClick={() => void save(instruction.id)}>移除</button>
    </div>)}
    {editing && <form className="pending-editor" onSubmit={event => { event.preventDefault(); void save(editing.id, editing.text); }}>
      <textarea aria-label="编辑待处理指令" autoFocus rows={2} value={editing.text}
        onChange={event => setEditing({ ...editing, text: event.target.value })} />
      <button type="button" className="ghost" disabled={busy} onClick={() => { setEditing(undefined); setError(''); }}>关闭编辑</button>
      <button className="primary" disabled={busy || !editingPending || (!editing.text.trim() && !editing.imageIds?.length)}>保存</button>
    </form>}
    {editing && !editingPending && <p className="pending-heading">原指令已经发送或移除，可以复制编辑中的文字。</p>}
    {error && <p role="alert" className="bubble error">{error}</p>}
  </section>;
}
