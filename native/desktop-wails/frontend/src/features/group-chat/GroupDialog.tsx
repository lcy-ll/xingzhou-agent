/** 新建 / 编辑群聊弹窗：选择所属项目（可不绑定项目纯聊天）、群名与至少两个 Bot 成员，支持删除群聊。 */

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { ChatRecord, ModelInfo, ProjectRecord } from '../../types';
import { IconClose, IconTrash } from '../../components/Icons';
import { avatarTone } from './GroupChatView';
import type { GroupInfo } from './types';
import './groupChat.css';

/** 群聊弹窗属性。 */
interface Props {
  mode: 'create' | 'edit';
  projects: ProjectRecord[];
  bots: ChatRecord[];
  models: ModelInfo[];
  initial?: GroupInfo | null;
  defaultProjectId?: string | null;
  onSave: (input: { groupId?: string; projectId: string; name: string; memberIds: string[] }) => Promise<void>;
  onDelete?: () => Promise<void>;
  onClose: () => void;
}

/** 渲染新建或编辑群聊弹窗。 */
export function GroupDialog({ mode, projects, bots, models, initial, defaultProjectId, onSave, onDelete, onClose }: Props) {
  const availableBots = useMemo(
    () => bots.filter((bot) => Boolean(bot.botModelId) && !bot.archived),
    [bots],
  );
  // 优先选当前项目或拥有至少两个 Bot 的项目；都不满足时默认不绑定项目，直接列出全部 Bot 供纯聊天讨论
  const pickDefaultProject = () => {
    if (defaultProjectId) {
      const count = availableBots.filter((bot) => bot.projectId === defaultProjectId).length;
      if (count >= 2) return defaultProjectId;
    }
    const withTwo = projects.find((p) => availableBots.filter((bot) => bot.projectId === p.id).length >= 2);
    if (withTwo) return withTwo.id;
    return '';
  };
  // 编辑模式严格沿用群聊原有项目（null 表示不绑定项目），只有新建时才按现有 Bot 自动预选
  const [projectId, setProjectId] = useState(() => (mode === 'edit' ? initial?.projectId || '' : pickDefaultProject()));
  const [name, setName] = useState(initial?.name || '');
  const [selected, setSelected] = useState<string[]>(() => initial?.memberIds || []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  // 未绑定项目时展示全部可用 Bot；绑定项目时展示该项目下的 Bot，并保留编辑模式下已在群内的其他成员，避免已选数量与列表不一致
  const projectBots = useMemo(() => {
    const scoped = projectId ? availableBots.filter((bot) => bot.projectId === projectId) : availableBots;
    if (mode !== 'edit') return scoped;
    const extras = availableBots.filter(
      (bot) => selected.includes(bot.id) && !scoped.some((item) => item.id === bot.id),
    );
    return extras.length > 0 ? [...scoped, ...extras] : scoped;
  }, [availableBots, projectId, mode, selected]);
  const project = projects.find((p) => p.id === projectId);
  const modelName = (id?: string) => (id ? models.find((m) => m.id === id)?.name || id : '');

  // 切换项目时移除不属于该项目的已选成员
  useEffect(() => {
    if (mode === 'edit') return;
    setSelected((ids) => ids.filter((id) => projectBots.some((bot) => bot.id === id)));
  }, [mode, projectBots]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  function toggleMember(botId: string) {
    setSelected((ids) => (ids.includes(botId) ? ids.filter((id) => id !== botId) : [...ids, botId]));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const clean = name.trim();
    if (!clean) {
      setError('请填写群聊名称。');
      return;
    }
    if (selected.length < 2) {
      setError('请至少选择 2 个 Bot 加入群聊。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onSave({ groupId: initial?.id, projectId, name: clean, memberIds: selected });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function removeGroup() {
    if (!onDelete || busy) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onDelete();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={() => { if (!busy) onClose(); }}>
      <section
        className="group-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={mode === 'edit' ? '编辑群聊' : '新建群聊'}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="group-dialog-head">
          <div>
            <h2>{mode === 'edit' ? '编辑群聊' : '新建群聊'}</h2>
            <small>群聊中的 Bot 共用一个聊天室，共享上下文；@成员名可指定成员回复。可不绑定项目，仅用于讨论</small>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} disabled={busy} aria-label="关闭">
            <IconClose />
          </button>
        </header>
        <form className="group-dialog-body" onSubmit={submit}>
          {mode === 'create' ? (
            <label className="group-field">
              <span>所属项目（可选）</span>
              <select value={projectId} onChange={(event) => { setProjectId(event.target.value); setSelected([]); }}>
                <option value="">不绑定项目（纯聊天）</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>
          ) : (
            <div className="group-field-static">
              <span>所属项目</span>
              <strong>{project?.name || '未绑定项目'}</strong>
            </div>
          )}
          <label className="group-field">
            <span>名称</span>
            <input
              type="text"
              autoFocus
              maxLength={60}
              value={name}
              placeholder="为你的群聊命名"
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <fieldset className="group-members-field">
            <legend>成员（已选择 {selected.length} 个，至少 2 个 Bot）</legend>
            {projectBots.length < 2 ? (
              <p className="group-dialog-hint">
                {projectId
                  ? '该项目下至少需要 2 个可用 Bot 才能创建群聊，请先在 Bot 指挥台创建 Bot，或改为不绑定项目与全部 Bot 讨论。'
                  : '至少需要 2 个可用 Bot 才能创建群聊，请先在 Bot 指挥台创建 Bot。'}
              </p>
            ) : (
              <div className="group-member-options">
                {projectBots.map((bot) => {
                  const checked = selected.includes(bot.id);
                  return (
                    <label key={bot.id} className={`group-member-option ${checked ? 'checked' : ''}`}>
                      <input type="checkbox" checked={checked} onChange={() => toggleMember(bot.id)} />
                      <span className={`group-avatar sm av-${avatarTone(bot.id)}`}>{Array.from(bot.title || '?')[0]?.toUpperCase()}</span>
                      <span className="group-member-option-main">
                        <strong>{bot.title}</strong>
                        <small>{modelName(bot.botModelId)}</small>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </fieldset>
          {error && <p className="bot-error" role="alert">{error}</p>}
          <footer className="group-dialog-foot">
            {mode === 'edit' && onDelete && (
              <button
                type="button"
                className={`btn-ghost sm ${confirmDelete ? 'danger-text' : 'danger-text'}`}
                disabled={busy}
                onClick={() => void removeGroup()}
              >
                <IconTrash className="ico sm" />
                <span>{confirmDelete ? '再次点击确认删除群聊' : '删除群聊'}</span>
              </button>
            )}
            <div className="group-dialog-foot-right">
              <button type="button" className="btn-outline sm" disabled={busy} onClick={onClose}>取消</button>
              <button
                type="submit"
                className="btn-primary sm"
                disabled={busy || !name.trim() || selected.length < 2}
              >
                {mode === 'edit' ? '保存' : '创建群聊'}
              </button>
            </div>
          </footer>
        </form>
      </section>
    </div>
  );
}
