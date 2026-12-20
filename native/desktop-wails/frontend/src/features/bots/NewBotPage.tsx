/** 新建 Bot 单页三段式表单：身份区、ROLE.md 区、资源区，含完整校验与头像上传幂等重试。 */

import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import type { ModelInfo, ProjectRecord } from '../../types';
import { BotAvatarBadge } from './BotAvatarBadge';
import {
  BOT_PRESET_AVATARS,
  MONOGRAM_PALETTES,
  ROLE_TEMPLATES,
  deriveDescriptionFromRole,
  slugifyHandle,
  type RoleTemplate,
} from './botPresets';
import {
  BOT_HANDLE_REGEX,
  GRANT_LEVEL_LABELS,
  MAX_BOT_NAME_LEN,
  MAX_ROLE_MD_LEN,
  type BotAvatar,
  type BotCreateInput,
  type BotGrant,
  type BotRecord,
  type LocalGrantLevel,
  type SSHGrantLevel,
  type SSHServerRecord,
} from './types';

interface Props {
  existingBots: BotRecord[];
  models: ModelInfo[];
  projects: ProjectRecord[];
  sshServers: SSHServerRecord[];
  defaultModelId?: string | null;
  onCreate: (input: BotCreateInput) => Promise<BotRecord>;
  onRetryAvatar: (botId: string, avatar: BotAvatar) => Promise<BotRecord>;
  onCreated: (bot: BotRecord) => void;
  onCancel: () => void;
  onOpenSettings: () => void;
}

export function NewBotPage({
  existingBots,
  models,
  projects,
  sshServers,
  defaultModelId,
  onCreate,
  onRetryAvatar,
  onCreated,
  onCancel,
  onOpenSettings,
}: Props) {
  const [name, setName] = useState('');
  const [nameEdited, setNameEdited] = useState(false);
  const [handle, setHandle] = useState('');
  const [handleEdited, setHandleEdited] = useState(false);

  const [avatarMode, setAvatarMode] = useState<'preset' | 'monogram' | 'upload'>('preset');
  const [avatar, setAvatar] = useState<BotAvatar>({ kind: 'preset', presetId: 'captain' });
  const [avatarEdited, setAvatarEdited] = useState(false);
  const [monogramColor, setMonogramColor] = useState(MONOGRAM_PALETTES[0].colorValue);
  const [monogramText, setMonogramText] = useState('');
  const [uploadedDataUrl, setUploadedDataUrl] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  // 统一 Agent 选项：行舟已有 API 模型和已检测到的本地 CLI Agent 统一列出，不做分叉。
  const agentOptions = useMemo(
    () =>
      models.map((m) => ({
        value: m.id,
        label: m.name || m.id,
        agentId: m.cliEngineId ? `cli:${m.cliEngineId}` : `model:${m.id}`,
        model: m.id,
        effort: m.reasoningEffort || '',
      })),
    [models],
  );
  const initialAgent =
    agentOptions.find((opt) => opt.value === defaultModelId)?.value || agentOptions[0]?.value || '';
  const [selectedAgent, setSelectedAgent] = useState(initialAgent);

  // 模型列表异步到达后自动补选首个可用 Agent，避免冷启动直接创建时误报「没有可用 Agent」。
  useEffect(() => {
    if (!selectedAgent && initialAgent) setSelectedAgent(initialAgent);
  }, [selectedAgent, initialAgent]);

  const [templateId, setTemplateId] = useState<RoleTemplate['id']>('blank');
  const [roleMd, setRoleMd] = useState('');
  const [grants, setGrants] = useState<BotGrant[]>([]);

  const [newGrantKind, setNewGrantKind] = useState<'project' | 'folder' | 'computer'>('project');
  const [newGrantTarget, setNewGrantTarget] = useState(projects[0]?.path || '');
  const [newGrantLevel, setNewGrantLevel] = useState<LocalGrantLevel>('read');
  const [newSshId, setNewSshId] = useState(sshServers[0]?.id || '');
  const [newSshLevel, setNewSshLevel] = useState<SSHGrantLevel>('read');

  // SSH 服务器列表异步到达后补选首项，避免直接点「添加」无反应。
  useEffect(() => {
    if (sshServers.length > 0 && !sshServers.some((s) => s.id === newSshId)) {
      setNewSshId(sshServers[0].id);
    }
  }, [sshServers, newSshId]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // 创建成功后若仅头像上传失败，保留已建 Bot ID，重试只补传头像避免重复创建。
  const [createdBotPendingAvatar, setCreatedBotPendingAvatar] = useState<BotRecord | null>(null);

  const existingHandles = useMemo(
    () => new Set(existingBots.map((b) => b.handle.toLowerCase())),
    [existingBots],
  );

  const effectiveAvatar: BotAvatar = useMemo(() => {
    if (avatarMode === 'upload' && uploadedDataUrl) {
      return { kind: 'upload', dataUrl: uploadedDataUrl };
    }
    if (avatarMode === 'monogram') {
      return {
        kind: 'monogram',
        color: monogramColor,
        text: (monogramText || name || 'B').trim().slice(0, 1).toUpperCase(),
      };
    }
    return avatar.kind === 'preset' ? avatar : { kind: 'preset', presetId: 'captain' };
  }, [avatar, avatarMode, monogramColor, monogramText, name, uploadedDataUrl]);

  const applyTemplate = (id: RoleTemplate['id']) => {
    setTemplateId(id);
    const tpl = ROLE_TEMPLATES.find((item) => item.id === id);
    if (!tpl) return;
    setRoleMd(tpl.roleMd);
    if (tpl.suggestedGrants.length > 0) {
      setGrants(tpl.suggestedGrants.map((g) => ({ ...g })));
    }
    if (!nameEdited && tpl.defaultName) {
      setName(tpl.defaultName);
      if (!handleEdited && tpl.defaultHandle) {
        setHandle(tpl.defaultHandle);
      }
    }
    if (!avatarEdited && tpl.defaultAvatar) {
      setAvatarMode('preset');
      setAvatar(tpl.defaultAvatar);
    }
  };

  const handleNameChange = (val: string) => {
    setName(val.slice(0, MAX_BOT_NAME_LEN));
    setNameEdited(true);
    if (!handleEdited) {
      setHandle(slugifyHandle(val));
    }
  };

  const handleUploadChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 1024 * 1024) {
      setError('头像图片不能超过 1 MB。');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setUploadedDataUrl(reader.result);
        setAvatarMode('upload');
        setAvatarEdited(true);
        setError('');
      }
    };
    reader.readAsDataURL(file);
  };

  const addLocalGrant = () => {
    const target =
      newGrantKind === 'computer'
        ? 'local'
        : newGrantKind === 'project'
          ? newGrantTarget || projects[0]?.path || ''
          : newGrantTarget.trim();
    if (!target) return;
    const proj = projects.find((p) => p.path === target);
    setGrants((prev) => [
      ...prev.filter((g) => !(g.kind === newGrantKind && g.target === target)),
      {
        kind: newGrantKind,
        target,
        label: newGrantKind === 'computer' ? '本机' : proj?.name || target,
        level: newGrantLevel,
      },
    ]);
    if (newGrantKind === 'folder') setNewGrantTarget('');
  };

  const addSshGrant = () => {
    const server = sshServers.find((s) => s.id === newSshId);
    if (!server) return;
    setGrants((prev) => [
      ...prev.filter((g) => !(g.kind === 'ssh' && g.target === server.id)),
      {
        kind: 'ssh',
        target: server.id,
        label: `${server.name} (${server.host})`,
        level: newSshLevel,
        production: server.production,
      },
    ]);
  };

  const removeGrant = (idx: number) => {
    setGrants((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError('');

    if (createdBotPendingAvatar) {
      setBusy(true);
      try {
        const retried = await onRetryAvatar(createdBotPendingAvatar.id, effectiveAvatar);
        setCreatedBotPendingAvatar(null);
        onCreated(retried);
      } catch (err) {
        setError(err instanceof Error ? err.message : '头像上传重试失败');
      } finally {
        setBusy(false);
      }
      return;
    }

    const trimmedName = name.trim();
    const normalizedHandle = handle.trim().toLowerCase();
    if (!trimmedName) {
      setError('请填写 Bot 名称。');
      return;
    }
    if (!BOT_HANDLE_REGEX.test(normalizedHandle)) {
      setError('@handle 须以小写字母或数字开头，仅含小写字母、数字、下划线或短横线，长度 1–32。');
      return;
    }
    if (existingHandles.has(normalizedHandle)) {
      setError(`@${normalizedHandle} 已被其他 Bot 使用，请换一个 handle。`);
      return;
    }
    const chosenAgent = agentOptions.find((opt) => opt.value === selectedAgent);
    if (!chosenAgent) {
      setError('当前没有可用 Agent，请先在设置中配置模型或本地 CLI。');
      return;
    }

    setBusy(true);
    try {
      const baseAvatar: BotAvatar =
        effectiveAvatar.kind === 'upload' ? { kind: 'preset', presetId: 'captain' } : effectiveAvatar;
      const created = await onCreate({
        handle: normalizedHandle,
        name: trimmedName,
        avatar: baseAvatar,
        agentId: chosenAgent.agentId,
        model: chosenAgent.model,
        effort: chosenAgent.effort,
        roleMd,
        grants,
        chatLevel: 'read',
        showWorkInProjects: true,
      });

      if (effectiveAvatar.kind === 'upload' && effectiveAvatar.dataUrl) {
        try {
          const withAvatar = await onRetryAvatar(created.id, effectiveAvatar);
          onCreated(withAvatar);
        } catch (avatarErr) {
          setCreatedBotPendingAvatar(created);
          setError(
            `Bot 已创建成功（@${created.handle}），但头像上传失败：${avatarErr instanceof Error ? avatarErr.message : String(avatarErr)}。点击「重试上传头像」即可补传，不会重复创建。`,
          );
          setBusy(false);
          return;
        }
      } else {
        onCreated(created);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const previewDescription = deriveDescriptionFromRole(roleMd);
  const localGrants = grants.filter((g) => g.kind !== 'ssh');
  const sshGrants = grants.filter((g) => g.kind === 'ssh');

  return (
    <div className="wb-page">
      <form className="wb-page-inner" onSubmit={handleSubmit}>
        <header className="wb-page-head">
          <div>
            <h1>新建 Bot</h1>
            <p>统一配置身份、ROLE.md 与可访问资源；不绑定单一项目，授权范围按项列明。</p>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="wb-btn-ghost" onClick={onCancel} disabled={busy}>
              取消
            </button>
            <button type="submit" className="wb-btn-ink" disabled={busy}>
              {busy ? '处理中…' : createdBotPendingAvatar ? '重试上传头像' : '创建 Bot'}
            </button>
          </div>
        </header>

        {error && (
          <p className="wb-error" role="alert">
            {error}
          </p>
        )}

        {/* 1. 身份区 */}
        <section className="wb-section" aria-label="身份">
          <div className="wb-section-head">
            <div>
              <h2 className="wb-section-title">身份</h2>
              <p className="wb-section-sub">设置头像、名称、唯一 @handle 与默认使用的 Agent。</p>
            </div>
            <BotAvatarBadge avatar={effectiveAvatar} name={name || 'B'} size={40} />
          </div>

          <div className="wb-field">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span className="wb-label">头像</span>
              <div className="wb-seg" role="tablist" aria-label="头像类型">
                <button
                  type="button"
                  className={avatarMode === 'preset' ? 'active' : ''}
                  onClick={() => {
                    setAvatarMode('preset');
                    setAvatarEdited(true);
                  }}
                >
                  预设
                </button>
                <button
                  type="button"
                  className={avatarMode === 'monogram' ? 'active' : ''}
                  onClick={() => {
                    setAvatarMode('monogram');
                    setAvatarEdited(true);
                  }}
                >
                  字母
                </button>
                <button
                  type="button"
                  className={avatarMode === 'upload' ? 'active' : ''}
                  onClick={() => {
                    setAvatarMode('upload');
                    setAvatarEdited(true);
                    fileRef.current?.click();
                  }}
                >
                  上传图片
                </button>
              </div>
            </div>

            {avatarMode === 'preset' && (
              <div className="wb-avatar-grid">
                {BOT_PRESET_AVATARS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`wb-avatar-opt ${avatar.presetId === opt.id ? 'selected' : ''}`}
                    title={opt.name}
                    onClick={() => {
                      setAvatar({ kind: 'preset', presetId: opt.id });
                      setAvatarEdited(true);
                    }}
                  >
                    <BotAvatarBadge avatar={{ kind: 'preset', presetId: opt.id }} name={opt.name} size={28} />
                  </button>
                ))}
              </div>
            )}

            {avatarMode === 'monogram' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <input
                  type="text"
                  className="wb-input"
                  maxLength={2}
                  placeholder="显示字符（默认取名称首字）"
                  value={monogramText}
                  onChange={(e) => setMonogramText(e.target.value)}
                />
                <div className="wb-swatch-row">
                  {MONOGRAM_PALETTES.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={`wb-swatch ${monogramColor === p.colorValue ? 'selected' : ''}`}
                      style={{ background: p.bgVar }}
                      title={p.label}
                      aria-label={p.label}
                      onClick={() => setMonogramColor(p.colorValue)}
                    />
                  ))}
                </div>
              </div>
            )}

            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              hidden
              onChange={handleUploadChange}
            />
          </div>

          <div className="wb-row-2">
            <div className="wb-field">
              <label htmlFor="nb-name">名称</label>
              <input
                id="nb-name"
                type="text"
                className="wb-input"
                maxLength={MAX_BOT_NAME_LEN}
                placeholder="例如 研发管家"
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
              />
            </div>
            <div className="wb-field">
              <label htmlFor="nb-handle">@handle</label>
              <input
                id="nb-handle"
                type="text"
                className="wb-input"
                maxLength={32}
                placeholder="例如 dev-steward"
                value={handle}
                onChange={(e) => {
                  setHandle(e.target.value.toLowerCase());
                  setHandleEdited(true);
                }}
              />
            </div>
          </div>

          <div className="wb-field">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <label htmlFor="nb-agent">Agent 与模型</label>
              {agentOptions.length === 0 && (
                <button type="button" className="wb-btn-ghost" onClick={onOpenSettings}>
                  去设置添加模型
                </button>
              )}
            </div>
            <select
              id="nb-agent"
              className="wb-select"
              value={selectedAgent}
              onChange={(e) => setSelectedAgent(e.target.value)}
              disabled={agentOptions.length === 0}
            >
              {agentOptions.length === 0 ? (
                <option value="">暂无可用 Agent</option>
              ) : (
                agentOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))
              )}
            </select>
          </div>
        </section>

        {/* 2. ROLE.md 区 */}
        <section className="wb-section" aria-label="ROLE.md">
          <div className="wb-section-head">
            <div>
              <h2 className="wb-section-title">ROLE.md</h2>
              <p className="wb-section-sub">
                {previewDescription ? `当前简介预览：${previewDescription}` : '写明职责边界、沟通习惯与工作方法。'}
              </p>
            </div>
            <select
              className="wb-select"
              style={{ width: 164 }}
              aria-label="从示例开始"
              value={templateId}
              onChange={(e) => applyTemplate(e.target.value as RoleTemplate['id'])}
            >
              {ROLE_TEMPLATES.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  从示例开始：{tpl.label}
                </option>
              ))}
            </select>
          </div>

          <textarea
            className="wb-textarea"
            maxLength={MAX_ROLE_MD_LEN}
            placeholder="例如：负责需求拆解与研发协同的管家…"
            value={roleMd}
            onChange={(e) => setRoleMd(e.target.value)}
          />

          <div className="wb-footnote">
            <span>第一句会当作简介 · 它开的每段会话开头都会带上 · Bot 不能直接改 ROLE.md，只能提议、用户确认。</span>
            <span>
              {roleMd.length} / {MAX_ROLE_MD_LEN}
            </span>
          </div>
        </section>

        {/* 3. 资源区 */}
        <section className="wb-section" aria-label="资源与授权">
          <div>
            <h2 className="wb-section-title">资源与授权</h2>
            <p className="wb-section-sub">只有这里列出的，它才能动；缺了会先在对话里问。</p>
          </div>

          <div className="wb-list-card">
            <div className="wb-list-card-main">
              <strong>私有工作区</strong>
              <small>创建后自动为该 Bot 分配独立私有工作文件夹，无需额外授权。</small>
            </div>
            <span className="wb-badge-auto">自动</span>
          </div>

          <div className="wb-field">
            <span className="wb-label">项目和电脑</span>
            <div className="wb-grant-row">
              <select
                className="wb-select"
                value={newGrantKind}
                onChange={(e) => {
                  const k = e.target.value as 'project' | 'folder' | 'computer';
                  setNewGrantKind(k);
                  setNewGrantTarget(k === 'project' ? projects[0]?.path || '' : k === 'computer' ? 'local' : '');
                }}
              >
                <option value="project">项目</option>
                <option value="folder">文件夹</option>
                <option value="computer">电脑</option>
              </select>
              {newGrantKind === 'project' ? (
                <select
                  className="wb-select"
                  value={newGrantTarget}
                  onChange={(e) => setNewGrantTarget(e.target.value)}
                >
                  {projects.length === 0 ? (
                    <option value="">暂无已添加项目</option>
                  ) : (
                    projects.map((p) => (
                      <option key={p.id} value={p.path}>
                        {p.name}
                      </option>
                    ))
                  )}
                </select>
              ) : newGrantKind === 'computer' ? (
                <span className="wb-footnote">本机基础访问</span>
              ) : (
                <input
                  type="text"
                  className="wb-input"
                  placeholder="输入文件夹绝对路径"
                  value={newGrantTarget}
                  onChange={(e) => setNewGrantTarget(e.target.value)}
                />
              )}
              <select
                className="wb-select"
                value={newGrantLevel}
                onChange={(e) => setNewGrantLevel(e.target.value as LocalGrantLevel)}
              >
                <option value="read">只读</option>
                <option value="write">读写文件</option>
                <option value="commands">读写 + 命令</option>
                <option value="full">完全访问</option>
              </select>
              <button type="button" className="wb-btn-ghost" onClick={addLocalGrant}>
                添加
              </button>
            </div>
            {localGrants.length > 0 && (
              <div className="wb-grant-list">
                {localGrants.map((g) => {
                  const idx = grants.indexOf(g);
                  return (
                    <div key={`${g.kind}:${g.target}`} className="wb-list-card">
                      <div className="wb-list-card-main">
                        <strong>{g.label || g.target}</strong>
                        <small>
                          {g.kind === 'project' ? '项目' : g.kind === 'folder' ? '文件夹' : '电脑'} ·{' '}
                          {GRANT_LEVEL_LABELS[g.level]}
                        </small>
                      </div>
                      <button type="button" className="wb-btn-ghost" onClick={() => removeGrant(idx)}>
                        移除
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="wb-field">
            <span className="wb-label">SSH 服务器</span>
            <div className="wb-grant-row">
              <span className="wb-footnote">SSH</span>
              <select
                className="wb-select"
                value={newSshId}
                onChange={(e) => setNewSshId(e.target.value)}
                disabled={sshServers.length === 0}
              >
                {sshServers.length === 0 ? (
                  <option value="">暂未配置 SSH 服务器（可在「设置 › SSH 服务器」添加）</option>
                ) : (
                  sshServers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.host}){s.production ? ' · 生产' : ''}
                    </option>
                  ))
                )}
              </select>
              <select
                className="wb-select"
                value={newSshLevel}
                onChange={(e) => setNewSshLevel(e.target.value as SSHGrantLevel)}
                disabled={sshServers.length === 0}
              >
                <option value="read">只读</option>
                <option value="exec">可执行</option>
              </select>
              <button
                type="button"
                className="wb-btn-ghost"
                onClick={addSshGrant}
                disabled={sshServers.length === 0}
              >
                添加
              </button>
            </div>
            {sshGrants.length > 0 && (
              <div className="wb-grant-list">
                {sshGrants.map((g) => {
                  const idx = grants.indexOf(g);
                  return (
                    <div key={`ssh:${g.target}`} className="wb-list-card">
                      <div className="wb-list-card-main">
                        <strong style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          {g.label || g.target}
                          {g.production && <span className="wb-badge-prod">生产</span>}
                        </strong>
                        <small>SSH · {GRANT_LEVEL_LABELS[g.level]}</small>
                      </div>
                      <button type="button" className="wb-btn-ghost" onClick={() => removeGrant(idx)}>
                        移除
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="wb-footnote">
            <span>渠道与 Webhook 建好后在 Bot 设置 › 入口与触发 里加。</span>
          </div>
        </section>
      </form>
    </div>
  );
}
