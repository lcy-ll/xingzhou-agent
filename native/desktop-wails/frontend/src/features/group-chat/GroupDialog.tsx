/** 新建 / 编辑群聊弹窗：选择所属项目（可不绑定项目纯聊天）、群名、成员（兼容旧版与新版 Bot）与顺序讨论设置，支持删除群聊。 */

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { ChatRecord, ModelInfo, ProjectRecord } from '../../types';
import { IconClose, IconTrash } from '../../components/Icons';
import { CrewAvatar } from '../crew-avatars/CrewAvatar';
import { BotAvatarBadge } from '../bots/BotAvatarBadge';
import type { BotAvatar, BotRecord } from '../bots/types';
import { GroupAvatarStack } from './GroupChatView';
import type { GroupDiscussion, GroupInfo } from './types';
import './groupChat.css';

interface CandidateBot {
  id: string;
  name: string;
  handle?: string;
  modelId?: string;
  projectId?: string | null;
  avatar?: BotAvatar;
  isNewBot: boolean;
}

/** 群聊弹窗属性。 */
interface Props {
  mode: 'create' | 'edit';
  projects: ProjectRecord[];
  bots: ChatRecord[];
  newBots?: BotRecord[];
  models: ModelInfo[];
  initial?: GroupInfo | null;
  defaultProjectId?: string | null;
  onSave: (input: { groupId?: string; projectId: string; name: string; memberIds: string[]; discussion: GroupDiscussion }) => Promise<void>;
  onDelete?: () => Promise<void>;
  onClose: () => void;
}

/** 渲染新建或编辑群聊弹窗。 */
export function GroupDialog({ mode, projects, bots, newBots = [], models, initial, defaultProjectId, onSave, onDelete, onClose }: Props) {
  const availableBots = useMemo<CandidateBot[]>(() => {
    const legacyList: CandidateBot[] = bots
      .filter((bot) => Boolean(bot.botModelId) && !bot.archived)
      .map((bot) => ({
        id: bot.id,
        name: bot.title,
        modelId: bot.botModelId,
        projectId: bot.projectId,
        isNewBot: false,
      }));
    const v2List: CandidateBot[] = newBots
      .filter((bot) => !bot.paused)
      .map((bot) => ({
        id: `bot:${bot.id}`,
        name: bot.name,
        handle: bot.handle,
        modelId: bot.model,
        projectId: null,
        avatar: bot.avatar,
        isNewBot: true,
      }));
    return [...v2List, ...legacyList];
  }, [bots, newBots]);

  // 优先选当前项目或拥有至少两个 Bot 的项目；都不满足时默认不绑定项目，直接列出全部 Bot 供纯聊天讨论
  const pickDefaultProject = () => {
    if (defaultProjectId) {
      const count = availableBots.filter((bot) => bot.isNewBot || bot.projectId === defaultProjectId).length;
      if (count >= 2) return defaultProjectId;
    }
    const withTwo = projects.find((p) => availableBots.filter((bot) => bot.isNewBot || bot.projectId === p.id).length >= 2);
    if (withTwo) return withTwo.id;
    return '';
  };
  // 编辑模式严格沿用群聊原有项目（null 表示不绑定项目），只有新建时才按现有 Bot 自动预选
  const [projectId, setProjectId] = useState(() => (mode === 'edit' ? initial?.projectId || '' : pickDefaultProject()));
  const [name, setName] = useState(initial?.name || '');
  const [selected, setSelected] = useState<string[]>(() => initial?.memberIds || []);
  const [discussMode, setDiscussMode] = useState<'default' | 'sequential' | 'independent'>(() => {
    if (!initial?.discussion?.enabled) return 'default';
    return initial.discussion.mode === 'independent' ? 'independent' : 'sequential';
  });
  const discussEnabled = discussMode !== 'default';
  const [discussRounds, setDiscussRounds] = useState(() => initial?.discussion?.rounds || 1);
  // 发言顺序只包含当前已选成员：编辑时沿用已保存的自定义顺序，新建时默认按勾选顺序。
  const [discussOrder, setDiscussOrder] = useState<string[]>(() => {
    const memberIds = initial?.memberIds || [];
    const saved = (initial?.discussion?.order || []).filter((id) => memberIds.includes(id));
    const missing = memberIds.filter((id) => !saved.includes(id));
    return [...saved, ...missing];
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  // 未绑定项目时展示全部可用 Bot；绑定项目时展示全部新版 Bot 与该项目下的旧版 Bot
  const projectBots = useMemo(() => {
    const scoped = projectId
      ? availableBots.filter((bot) => bot.isNewBot || bot.projectId === projectId)
      : availableBots;
    if (mode !== 'edit') return scoped;
    const extras = availableBots.filter(
      (bot) => selected.includes(bot.id) && !scoped.some((item) => item.id === bot.id),
    );
    return extras.length > 0 ? [...scoped, ...extras] : scoped;
  }, [availableBots, projectId, mode, selected]);
  const project = projects.find((p) => p.id === projectId);
  const modelName = (id?: string) => (id ? models.find((m) => m.id === id)?.name || id : '默认模型');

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

  // 成员勾选变化时同步发言顺序：被移除的成员直接去掉，新勾选的成员追加到末尾。
  useEffect(() => {
    setDiscussOrder((prev) => {
      const kept = prev.filter((id) => selected.includes(id));
      const added = selected.filter((id) => !kept.includes(id));
      if (kept.length === prev.length && added.length === 0) return prev;
      return [...kept, ...added];
    });
  }, [selected]);

  function moveSpeaker(botId: string, delta: number) {
    setDiscussOrder((prev) => {
      const index = prev.indexOf(botId);
      const next = index + delta;
      if (index < 0 || next < 0 || next >= prev.length) return prev;
      const copy = [...prev];
      [copy[index], copy[next]] = [copy[next], copy[index]];
      return copy;
    });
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
    const orderedIds = discussOrder.filter((id) => selected.includes(id));
    const finalOrder = [...orderedIds, ...selected.filter((id) => !orderedIds.includes(id))];
    setBusy(true);
    setError('');
    try {
      await onSave({
        groupId: initial?.id, projectId, name: clean, memberIds: selected,
        discussion: {
          enabled: discussEnabled,
          mode: discussMode === 'independent' ? 'independent' : 'sequential',
          order: finalOrder,
          rounds: discussRounds,
        },
      });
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
                  ? '该项目下至少需要 2 个可用 Bot 才能创建群聊，请先新建 Bot，或改为不绑定项目与全部 Bot 讨论。'
                  : '至少需要 2 个可用 Bot 才能创建群聊，请先在侧栏点击「新建 Bot」创建。'}
              </p>
            ) : (
              <div className="group-member-options">
                {projectBots.map((bot) => {
                  const checked = selected.includes(bot.id);
                  return (
                    <label key={bot.id} className={`group-member-option ${checked ? 'checked' : ''}`}>
                      <input type="checkbox" checked={checked} onChange={() => toggleMember(bot.id)} />
                      {bot.avatar ? (
                        <BotAvatarBadge avatar={bot.avatar} name={bot.name} size={22} />
                      ) : (
                        <CrewAvatar botId={bot.id} size={22} />
                      )}
                      <span className="group-member-option-main">
                        <strong>
                          {bot.name}
                          {bot.handle ? ` (@${bot.handle})` : ''}
                        </strong>
                        <small>{modelName(bot.modelId)}</small>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </fieldset>
          <fieldset className="group-discussion-field">
            <legend>讨论方式</legend>
            <select
              className="group-discussion-mode"
              aria-label="讨论方式"
              value={discussMode}
              onChange={(event) => setDiscussMode(event.target.value as 'default' | 'sequential' | 'independent')}
            >
              <option value="default">默认发言</option>
              <option value="sequential">轮流发言</option>
              <option value="independent">独立评议</option>
            </select>
            {discussEnabled && (
              <>
                <div className="group-discussion-order-head">
                  <span>发言顺序</span>
                  <label className="group-discussion-rounds">
                    <span>讨论轮数</span>
                    <select value={discussRounds} onChange={(event) => setDiscussRounds(Number(event.target.value))}>
                      {[1, 2, 3, 4, 5].map((n) => (
                        <option key={n} value={n}>{n} 轮</option>
                      ))}
                    </select>
                  </label>
                </div>
                {discussOrder.length < 2 ? (
                  <p className="group-dialog-hint">请至少勾选 2 个 Bot 后再调整发言顺序。</p>
                ) : (
                  <ol className="group-discussion-order">
                    {discussOrder.map((botId, index) => {
                      const bot = availableBots.find((item) => item.id === botId);
                      const label = bot?.name || botId;
                      return (
                        <li key={botId}>
                          <span className="group-discussion-rank">{index + 1}</span>
                          <GroupAvatarStack members={[{ botId, name: label, avatar: bot?.avatar }]} size="sm" />
                          <strong>{label}</strong>
                          <span className="group-discussion-move">
                            <button
                              type="button"
                              className="icon-btn sm"
                              disabled={index === 0}
                              onClick={() => moveSpeaker(botId, -1)}
                              title={`上移 ${label}`}
                              aria-label={`上移 ${label}`}
                            >↑</button>
                            <button
                              type="button"
                              className="icon-btn sm"
                              disabled={index === discussOrder.length - 1}
                              onClick={() => moveSpeaker(botId, 1)}
                              title={`下移 ${label}`}
                              aria-label={`下移 ${label}`}
                            >↓</button>
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                )}
                <p className="group-dialog-hint">
                  {discussMode === 'independent'
                    ? `独立评议：第 1 轮所有成员各自独立作答（互相看不到），第 2 轮起按此顺序讨论汇总，共 ${discussRounds} 轮；每轮末尾会声明结构化立场，全员同意同一提案可提前结束并生成结论。`
                    : `轮流发言：每次在群里发消息都会按此顺序让成员轮流发言（共 ${discussRounds} 轮）；后一位会看到问题和前面成员的发言，系统自动安排下一位，不再触发 @ 接话；每轮末尾会声明结构化立场，全员同意同一提案可提前结束并生成结论。`}
                </p>
              </>
            )}
            {!discussEnabled && (
              <p className="group-dialog-hint">
                默认发言：按 @ 提及或输入框下方「回复」设置决定谁来回复；需要按顺序讨论时再选择「轮流发言」或「独立评议」。
              </p>
            )}
          </fieldset>
          {error && <p className="bot-error" role="alert">{error}</p>}
          <footer className="group-dialog-foot">
            {mode === 'edit' && onDelete && (
              <button
                type="button"
                className="btn-ghost sm danger-text"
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
