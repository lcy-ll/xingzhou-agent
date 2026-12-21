/** Bot 新建与编辑共用完整表单：身份（头像/名称/@handle/Agent）、ROLE.md、资源与授权、限额与协作。 */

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
  BOT_CHAT_MODES,
  BOT_HANDLE_REGEX,
  GRANT_LEVEL_LABELS,
  normalizeBotChatMode,
  MAX_BOT_NAME_LEN,
  MAX_ROLE_MD_LEN,
  type AgentCapabilities,
  type AgentDescriptor,
  type BotAvatar,
  type BotCreateInput,
  type BotGrant,
  type BotLimits,
  type BotRecord,
  type BotUpdateInput,
  type BotChatMode,
  type LocalGrantLevel,
  type SSHGrantLevel,
  type SSHServerRecord,
} from './types';

interface SharedFormProps {
  existingBots: BotRecord[];
  models: ModelInfo[];
  agents: AgentDescriptor[];
  projects: ProjectRecord[];
  sshServers: SSHServerRecord[];
  defaultModelId?: string | null;
  onOpenSettings: () => void;
}

export interface NewBotPageProps extends SharedFormProps {
  onCreate: (input: BotCreateInput) => Promise<BotRecord>;
  onRetryAvatar: (botId: string, avatar: BotAvatar) => Promise<BotRecord>;
  onCreated: (bot: BotRecord) => void;
  onCancel: () => void;
}

export interface EditBotPageProps extends SharedFormProps {
  bot: BotRecord;
  onUpdate: (input: BotUpdateInput) => Promise<BotRecord>;
  onSaved: (bot: BotRecord) => void;
  onCancel: () => void;
}

const CURRENT_AGENT_VALUE = '__current_agent__';

function defaultCapabilities(partial: Partial<AgentCapabilities> = {}): AgentCapabilities {
  return {
    persistent: false, resume: false, planOnly: false, approvals: false,
    images: false, toolEvents: false, usage: false, steering: false, ...partial,
  };
}

function normalizeAgentId(agentId: string, modelId: string): string {
  const id = (agentId || '').trim();
  const model = (modelId || '').trim();
  if (id) {
    if (id.startsWith('model:')) return model === 'gemini-app' ? 'gemini-app' : 'native';
    if (id === 'gemini' || id === 'gemini-app') return 'gemini-app';
    return id;
  }
  if (model === 'gemini-app') return 'gemini-app';
  if (model.startsWith('cli:')) {
    const rest = model.slice(4);
    const idx = rest.indexOf(':');
    if (idx > 0) return `cli:${rest.slice(0, idx)}`;
  }
  return model ? 'native' : '';
}

/** 后端 agents.list 暂不可用时按模型列表推导 Agent 分组，保证旧引擎也能选择 Agent。 */
function deriveAgents(models: ModelInfo[]): AgentDescriptor[] {
  const out: AgentDescriptor[] = [];
  const nativeModels = models.filter((m) => !m.cliEngineId && !m.geminiDock);
  if (nativeModels.length > 0) {
    out.push({
      id: 'native', kind: 'native', name: '行舟内置', available: true, models: nativeModels,
      capabilities: defaultCapabilities({
        persistent: true, resume: true, planOnly: true, approvals: true,
        images: true, toolEvents: true, usage: true, steering: true,
      }),
    });
  }
  const geminiModels = models.filter((m) => m.geminiDock);
  if (geminiModels.length > 0) {
    out.push({
      id: 'gemini-app', kind: 'gemini-app', name: 'Gemini.app', available: true,
      models: geminiModels, capabilities: defaultCapabilities(),
    });
  }
  const cliGroups = new Map<string, ModelInfo[]>();
  models.filter((m) => m.cliEngineId).forEach((m) => {
    const id = `cli:${m.cliEngineId}`;
    const list = cliGroups.get(id) || [];
    list.push(m);
    cliGroups.set(id, list);
  });
  cliGroups.forEach((groupModels, id) => {
    out.push({
      id, kind: 'cli', name: `本地 CLI（${id.slice(4)}）`, available: true, models: groupModels,
      capabilities: defaultCapabilities({ persistent: true, resume: true, planOnly: true, approvals: true, toolEvents: true, steering: true }),
    });
  });
  return out;
}

function capabilitySummary(agent: AgentDescriptor | null): string {
  if (!agent) return '';
  const c = agent.capabilities;
  const parts: string[] = [];
  if (c.persistent) parts.push(c.resume ? '常驻会话可恢复' : '常驻会话');
  else parts.push('一次性执行（外部线程不可恢复）');
  parts.push(c.planOnly ? '支持只读模式' : '不支持只读模式');
  if (c.approvals) parts.push('支持审批');
  return parts.join(' · ');
}

const LIMIT_FIELDS: { key: keyof BotLimits; label: string; placeholder: string }[] = [
  { key: 'maxConcurrent', label: '最大并发会话', placeholder: '不限' },
  { key: 'maxDaily', label: '每日运行上限', placeholder: '不限' },
  { key: 'timeLimitMinutes', label: '单次时长上限（分钟）', placeholder: '不限' },
  { key: 'maxUnattendedRounds', label: '无人值守最大轮次', placeholder: '不限' },
];

function limitToInput(v: number | null | undefined): string {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? String(v) : '';
}

function inputToLimit(v: string): number | null {
  const digits = v.replace(/[^\d]/g, '');
  if (!digits) return null;
  const n = Number(digits);
  return Number.isFinite(n) && n > 0 ? n : null;
}

interface BotFormProps extends SharedFormProps {
  mode: 'create' | 'edit';
  bot?: BotRecord;
  onCreate?: NewBotPageProps['onCreate'];
  onRetryAvatar?: NewBotPageProps['onRetryAvatar'];
  onUpdate?: EditBotPageProps['onUpdate'];
  onDone: (bot: BotRecord) => void;
  onCancel: () => void;
}

function BotFormPage({
  mode,
  bot,
  existingBots,
  models,
  agents,
  projects,
  sshServers,
  defaultModelId,
  onCreate,
  onRetryAvatar,
  onUpdate,
  onDone,
  onCancel,
  onOpenSettings,
}: BotFormProps) {
  const editing = mode === 'edit' && Boolean(bot);

  const [name, setName] = useState(bot?.name || '');
  const [nameEdited, setNameEdited] = useState(Boolean(bot));
  const [handle, setHandle] = useState(bot?.handle || '');
  const [handleEdited, setHandleEdited] = useState(Boolean(bot));

  const initialAvatarMode: 'preset' | 'monogram' | 'upload' =
    bot?.avatar?.kind === 'monogram' || bot?.avatar?.kind === 'upload' ? bot.avatar.kind : 'preset';
  const [avatarMode, setAvatarMode] = useState<'preset' | 'monogram' | 'upload'>(initialAvatarMode);
  const [avatar, setAvatar] = useState<BotAvatar>({
    kind: 'preset',
    presetId: bot?.avatar?.kind === 'preset' && bot.avatar.presetId ? bot.avatar.presetId : 'captain',
  });
  const [avatarEdited, setAvatarEdited] = useState(Boolean(bot));
  const [monogramColor, setMonogramColor] = useState(
    bot?.avatar?.kind === 'monogram' && bot.avatar.color ? bot.avatar.color : MONOGRAM_PALETTES[0].colorValue,
  );
  const [monogramText, setMonogramText] = useState(bot?.avatar?.kind === 'monogram' ? bot.avatar.text || '' : '');
  const [uploadedDataUrl, setUploadedDataUrl] = useState(
    bot?.avatar?.kind === 'upload' ? bot.avatar.dataUrl || '' : '',
  );
  const fileRef = useRef<HTMLInputElement>(null);

  const availableAgents = useMemo(() => (agents.length > 0 ? agents : deriveAgents(models)), [agents, models]);
  const resolvedBotAgent = useMemo(() => {
    if (!bot) return undefined;
    const normalized = normalizeAgentId(bot.agentId, bot.model);
    return availableAgents.find((agent) => agent.id === normalized)
      || availableAgents.find((agent) => agent.models.some((m) => m.id === bot.model));
  }, [availableAgents, bot]);
  const initialAgentId = useMemo(() => {
    if (availableAgents.length === 0) return bot ? CURRENT_AGENT_VALUE : '';
    if (bot) {
      return resolvedBotAgent?.id
        || availableAgents.find((agent) => agent.available)?.id
        || availableAgents[0]?.id
        || CURRENT_AGENT_VALUE;
    }
    return availableAgents.find((agent) => agent.models.some((m) => m.id === defaultModelId))?.id
      || availableAgents.find((agent) => agent.available)?.id
      || availableAgents[0]?.id
      || '';
  }, [availableAgents, bot, defaultModelId, resolvedBotAgent]);
  const initialModelId = useMemo(() => {
    if (bot) return bot.model || '';
    const agent = availableAgents.find((item) => item.id === initialAgentId);
    return agent?.models.find((m) => m.id === defaultModelId)?.id || agent?.models[0]?.id || '';
  }, [availableAgents, bot, defaultModelId, initialAgentId]);
  const [selectedAgentId, setSelectedAgentId] = useState(initialAgentId);
  const [selectedModelId, setSelectedModelId] = useState(initialModelId);

  // Agent 目录或模型列表异步到达后补齐选择，避免下拉为空导致无法创建或保存。
  useEffect(() => {
    if (availableAgents.length === 0) return;
    if (!selectedAgentId || selectedAgentId === CURRENT_AGENT_VALUE) {
      const target = bot
        ? resolvedBotAgent || availableAgents.find((agent) => agent.available) || availableAgents[0]
        : availableAgents.find((agent) => agent.models.some((m) => m.id === defaultModelId))
          || availableAgents.find((agent) => agent.available) || availableAgents[0];
      if (!target) return;
      setSelectedAgentId(target.id);
      setSelectedModelId(
        bot && target.models.some((m) => m.id === bot.model)
          ? bot.model
          : target.models.find((m) => m.id === defaultModelId)?.id || target.models[0]?.id || '',
      );
      return;
    }
    const agent = availableAgents.find((item) => item.id === selectedAgentId);
    if (!agent) {
      const fallback = availableAgents.find((item) => item.available) || availableAgents[0];
      if (fallback) {
        setSelectedAgentId(fallback.id);
        setSelectedModelId(fallback.models[0]?.id || '');
      }
      return;
    }
    const keepsExistingModel = Boolean(bot)
      && selectedAgentId === initialAgentId
      && selectedModelId === bot?.model;
    if (!selectedModelId || (!keepsExistingModel && !agent.models.some((m) => m.id === selectedModelId))) {
      setSelectedModelId(agent.models.find((m) => m.id === defaultModelId)?.id || agent.models[0]?.id || '');
    }
  }, [availableAgents, bot, defaultModelId, initialAgentId, resolvedBotAgent, selectedAgentId, selectedModelId]);

  const selectedAgent = availableAgents.find((agent) => agent.id === selectedAgentId) || null;
  const agentSelectOptions = useMemo(() => {
    const list = availableAgents.map((agent) => ({ value: agent.id, label: agent.name }));
    if (bot && selectedAgentId === CURRENT_AGENT_VALUE) {
      return [
        { value: CURRENT_AGENT_VALUE, label: `当前：${bot.agentId || '未设置'} / ${bot.model || '未设置'}` },
        ...list,
      ];
    }
    return list;
  }, [availableAgents, bot, selectedAgentId]);
  const modelSelectOptions = useMemo(() => {
    const list = selectedAgent?.models || [];
    if (
      bot?.model
      && selectedAgentId === initialAgentId
      && !list.some((m) => m.id === bot.model)
    ) {
      return [...list, { id: bot.model, name: `${bot.model}（当前）`, supportsImage: false } as ModelInfo];
    }
    return list;
  }, [bot, initialAgentId, selectedAgent, selectedAgentId]);

  const [templateId, setTemplateId] = useState<RoleTemplate['id']>('blank');
  const [roleMd, setRoleMd] = useState(bot?.roleMd || '');
  const [grants, setGrants] = useState<BotGrant[]>(bot?.grants ? bot.grants.map((g) => ({ ...g })) : []);

  const [newGrantKind, setNewGrantKind] = useState<'project' | 'folder' | 'computer'>('project');
  const [newGrantTarget, setNewGrantTarget] = useState(projects[0]?.path || '');
  const [newGrantLevel, setNewGrantLevel] = useState<LocalGrantLevel>('read');
  const [newSshId, setNewSshId] = useState(sshServers[0]?.id || '');
  const [newSshLevel, setNewSshLevel] = useState<SSHGrantLevel>('read');

  // 项目列表异步到达后补选首项，避免直接点「添加」无反应。
  useEffect(() => {
    if (newGrantKind === 'project' && !newGrantTarget && projects[0]?.path) {
      setNewGrantTarget(projects[0].path);
    }
  }, [newGrantKind, newGrantTarget, projects]);

  // SSH 服务器列表异步到达后补选首项，避免直接点「添加」无反应。
  useEffect(() => {
    if (sshServers.length > 0 && !sshServers.some((s) => s.id === newSshId)) {
      setNewSshId(sshServers[0].id);
    }
  }, [sshServers, newSshId]);

  // 编辑模式额外字段：默认权限、限额、协作策略与运行状态。
  const [chatLevel, setChatLevel] = useState<BotChatMode>(() => normalizeBotChatMode(bot?.chatLevel || 'read'));
  const [limitInputs, setLimitInputs] = useState<Record<keyof BotLimits, string>>({
    maxConcurrent: limitToInput(bot?.limits?.maxConcurrent),
    maxDaily: limitToInput(bot?.limits?.maxDaily),
    timeLimitMinutes: limitToInput(bot?.limits?.timeLimitMinutes),
    maxUnattendedRounds: limitToInput(bot?.limits?.maxUnattendedRounds),
  });
  const [acceptHandoffs, setAcceptHandoffs] = useState(bot?.collab?.acceptHandoffs ?? true);
  const [collabPrivate, setCollabPrivate] = useState(bot?.collab?.private ?? false);
  const [showWorkInProjects, setShowWorkInProjects] = useState(bot?.showWorkInProjects ?? true);
  const [paused, setPaused] = useState(bot?.paused ?? false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // 创建成功后若仅头像上传失败，保留已建 Bot ID，重试只补传头像避免重复创建。
  const [createdBotPendingAvatar, setCreatedBotPendingAvatar] = useState<BotRecord | null>(null);

  const effectiveAvatar: BotAvatar = useMemo(() => {
    if (avatarMode === 'upload') {
      if (uploadedDataUrl) return { kind: 'upload', dataUrl: uploadedDataUrl };
      return bot?.avatar || { kind: 'preset', presetId: 'captain' };
    }
    if (avatarMode === 'monogram') {
      return {
        kind: 'monogram',
        color: monogramColor,
        text: (monogramText || name || 'B').trim().slice(0, 1).toUpperCase(),
      };
    }
    return avatar.kind === 'preset' ? avatar : bot?.avatar || { kind: 'preset', presetId: 'captain' };
  }, [avatar, avatarMode, bot, monogramColor, monogramText, name, uploadedDataUrl]);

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
    if (!handleEdited && !editing) {
      setHandle(slugifyHandle(val));
    } else if (!handleEdited && editing && !handle) {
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

  const updateGrantLevel = (idx: number, level: LocalGrantLevel | SSHGrantLevel) => {
    setGrants((prev) => prev.map((g, i) => (i === idx ? { ...g, level } : g)));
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

  const validateIdentity = (): { trimmedName: string; normalizedHandle: string } | null => {
    const trimmedName = name.trim();
    const normalizedHandle = handle.trim().toLowerCase();
    if (!trimmedName) {
      setError('请填写 Bot 名称。');
      return null;
    }
    if (!BOT_HANDLE_REGEX.test(normalizedHandle)) {
      setError('@handle 须以小写字母或数字开头，仅含小写字母、数字、下划线或短横线，长度 1–32。');
      return null;
    }
    if (existingBots.some((b) => b.id !== bot?.id && b.handle.toLowerCase() === normalizedHandle)) {
      setError(`@${normalizedHandle} 已被其他 Bot 使用，请换一个 handle。`);
      return null;
    }
    return { trimmedName, normalizedHandle };
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError('');

    if (!editing && createdBotPendingAvatar) {
      if (!onRetryAvatar) return;
      setBusy(true);
      try {
        const retried = await onRetryAvatar(createdBotPendingAvatar.id, effectiveAvatar);
        setCreatedBotPendingAvatar(null);
        onDone(retried);
      } catch (err) {
        setError(err instanceof Error ? err.message : '头像上传重试失败');
      } finally {
        setBusy(false);
      }
      return;
    }

    const identity = validateIdentity();
    if (!identity) return;

    let chosenAgent: { agentId: string; model: string; effort: string } | null = null;
    if (selectedAgentId === CURRENT_AGENT_VALUE && bot) {
      chosenAgent = { agentId: bot.agentId, model: selectedModelId || bot.model, effort: bot.effort };
    } else {
      const agent = availableAgents.find((item) => item.id === selectedAgentId);
      const pickedModel = agent?.models.find((m) => m.id === selectedModelId) || agent?.models[0];
      const keepsExisting = Boolean(bot)
        && agent
        && selectedAgentId === initialAgentId
        && selectedModelId === bot?.model
        && !agent.models.some((m) => m.id === bot?.model);
      if (agent && keepsExisting && bot) {
        chosenAgent = { agentId: agent.id, model: bot.model, effort: bot.effort };
      } else if (agent && pickedModel) {
        chosenAgent = { agentId: agent.id, model: pickedModel.id, effort: pickedModel.reasoningEffort || '' };
      }
    }
    if (!chosenAgent) {
      setError('当前没有可用 Agent，请先在设置中配置模型或本地 CLI。');
      return;
    }

    setBusy(true);
    try {
      if (editing && bot && onUpdate) {
        const saved = await onUpdate({
          id: bot.id,
          handle: identity.normalizedHandle,
          name: identity.trimmedName,
          avatar: effectiveAvatar,
          agentId: chosenAgent.agentId,
          model: chosenAgent.model,
          effort: chosenAgent.effort,
          roleMd,
          grants,
          limits: {
            maxConcurrent: inputToLimit(limitInputs.maxConcurrent),
            maxDaily: inputToLimit(limitInputs.maxDaily),
            timeLimitMinutes: inputToLimit(limitInputs.timeLimitMinutes),
            maxUnattendedRounds: inputToLimit(limitInputs.maxUnattendedRounds),
          },
          chatLevel,
          collab: {
            acceptHandoffs,
            private: collabPrivate,
            exceptions: bot.collab?.exceptions || [],
          },
          showWorkInProjects,
          paused,
        });
        onDone(saved);
        return;
      }

      if (!onCreate) return;
      const baseAvatar: BotAvatar =
        effectiveAvatar.kind === 'upload' ? { kind: 'preset', presetId: 'captain' } : effectiveAvatar;
      const created = await onCreate({
        handle: identity.normalizedHandle,
        name: identity.trimmedName,
        avatar: baseAvatar,
        agentId: chosenAgent.agentId,
        model: chosenAgent.model,
        effort: chosenAgent.effort,
        roleMd,
        grants,
        chatLevel: 'read',
        showWorkInProjects: true,
      });

      if (effectiveAvatar.kind === 'upload' && effectiveAvatar.dataUrl && onRetryAvatar) {
        try {
          const withAvatar = await onRetryAvatar(created.id, effectiveAvatar);
          onDone(withAvatar);
        } catch (avatarErr) {
          setCreatedBotPendingAvatar(created);
          setError(
            `Bot 已创建成功（@${created.handle}），但头像上传失败：${avatarErr instanceof Error ? avatarErr.message : String(avatarErr)}。点击「重试上传头像」即可补传，不会重复创建。`,
          );
        }
      } else {
        onDone(created);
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
            <h1>{editing ? '编辑 Bot' : '新建 Bot'}</h1>
            <p>
              {editing
                ? `修改 @${bot?.handle} 的头像、身份、ROLE.md、Agent、资源授权与运行限额。`
                : '统一配置身份、ROLE.md 与可访问资源；不绑定单一项目，授权范围按项列明。'}
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="wb-btn-ghost" onClick={onCancel} disabled={busy}>
              取消
            </button>
            <button type="submit" className="wb-btn-ink" disabled={busy}>
              {busy
                ? '处理中…'
                : editing
                  ? '保存修改'
                  : createdBotPendingAvatar
                    ? '重试上传头像'
                    : '创建 Bot'}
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

            {avatarMode === 'upload' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <small style={{ color: 'var(--dimmer)' }}>
                  {uploadedDataUrl ? '已选择图片，点击右侧可重新选择。' : '尚未选择图片，最多 1 MB。'}
                </small>
                <button
                  type="button"
                  className="wb-btn-ghost"
                  onClick={() => fileRef.current?.click()}
                >
                  选择图片
                </button>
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

          <div className="wb-row-2">
            <div className="wb-field">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <label htmlFor="nb-agent">Agent</label>
                {availableAgents.length === 0 && (
                  <button type="button" className="wb-btn-ghost" onClick={onOpenSettings}>
                    去设置添加模型
                  </button>
                )}
              </div>
              <select
                id="nb-agent"
                className="wb-select"
                value={selectedAgentId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setSelectedAgentId(nextId);
                  const nextAgent = availableAgents.find((item) => item.id === nextId);
                  setSelectedModelId(
                    nextAgent?.models.find((m) => m.id === defaultModelId)?.id || nextAgent?.models[0]?.id || '',
                  );
                }}
                disabled={agentSelectOptions.length === 0}
              >
                {agentSelectOptions.length === 0 ? (
                  <option value="">暂无可用 Agent</option>
                ) : (
                  agentSelectOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))
                )}
              </select>
            </div>
            <div className="wb-field">
              <label htmlFor="nb-model">模型</label>
              <select
                id="nb-model"
                className="wb-select"
                value={selectedModelId}
                onChange={(e) => setSelectedModelId(e.target.value)}
                disabled={modelSelectOptions.length === 0}
              >
                {modelSelectOptions.length === 0 ? (
                  <option value="">暂无可用模型</option>
                ) : (
                  modelSelectOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.name || opt.id}
                    </option>
                  ))
                )}
              </select>
            </div>
          </div>
          {selectedAgent && (
            <small style={{ color: 'var(--dimmer)' }}>
              {selectedAgent.name}：{capabilitySummary(selectedAgent)}
            </small>
          )}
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
            {!editing && (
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
            )}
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

          {editing && (
            <div className="wb-field">
              <label htmlFor="nb-chat-level">默认对话权限</label>
              <select
                id="nb-chat-level"
                className="wb-select"
                value={chatLevel}
                onChange={(e) => setChatLevel(e.target.value as BotChatMode)}
              >
                {BOT_CHAT_MODES.map((mode) => (
                  <option key={mode.id} value={mode.id}>
                    {mode.label} — {mode.hint}
                  </option>
                ))}
              </select>
              <small style={{ color: 'var(--dimmer)', lineHeight: 1.5 }}>
                {chatLevel === 'read'
                  ? '只读：只查看与分析，不修改文件也不执行命令。'
                  : chatLevel === 'workspace'
                    ? '工作区访问：可读写授权目录里的文件；执行命令、越权写入与敏感读取仍需你确认。'
                    : chatLevel === 'full'
                      ? '完全访问：授权范围内的操作直接执行（含删除等危险操作）；越权、敏感文件、SSH 与电脑/浏览器操控仍需你审批。'
                      : '自动审查：授权范围内的安全操作自动放行，危险命令、敏感读取、越权操作与 SSH 升级为人工审批。'}
              </small>
            </div>
          )}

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
                      <div className="wb-list-card-main" style={{ flex: 1 }}>
                        <strong>{g.label || g.target}</strong>
                        <small>
                          {g.kind === 'project' ? '项目' : g.kind === 'folder' ? '文件夹' : '电脑'} ·{' '}
                          {GRANT_LEVEL_LABELS[g.level]}
                        </small>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <select
                          className="wb-select"
                          style={{ width: 118 }}
                          aria-label={`${g.label || g.target} 权限`}
                          value={g.level}
                          onChange={(e) => updateGrantLevel(idx, e.target.value as LocalGrantLevel)}
                        >
                          <option value="read">只读</option>
                          <option value="write">读写文件</option>
                          <option value="commands">读写 + 命令</option>
                          <option value="full">完全访问</option>
                        </select>
                        <button type="button" className="wb-btn-ghost" onClick={() => removeGrant(idx)}>
                          移除
                        </button>
                      </div>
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
                      <div className="wb-list-card-main" style={{ flex: 1 }}>
                        <strong style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          {g.label || g.target}
                          {g.production && <span className="wb-badge-prod">生产</span>}
                        </strong>
                        <small>SSH · {GRANT_LEVEL_LABELS[g.level]}</small>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <select
                          className="wb-select"
                          style={{ width: 118 }}
                          aria-label={`${g.label || g.target} SSH 权限`}
                          value={g.level}
                          onChange={(e) => updateGrantLevel(idx, e.target.value as SSHGrantLevel)}
                        >
                          <option value="read">只读</option>
                          <option value="exec">可执行</option>
                        </select>
                        <button type="button" className="wb-btn-ghost" onClick={() => removeGrant(idx)}>
                          移除
                        </button>
                      </div>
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

        {/* 4. 限额与协作（编辑模式） */}
        {editing && (
          <section className="wb-section" aria-label="限额与协作">
            <div>
              <h2 className="wb-section-title">限额与协作</h2>
              <p className="wb-section-sub">留空表示不限；限额只影响之后新发起的任务。</p>
            </div>

            <div className="wb-grid-4">
              {LIMIT_FIELDS.map((field) => (
                <div key={field.key} className="wb-field">
                  <label htmlFor={`nb-limit-${field.key}`}>{field.label}</label>
                  <input
                    id={`nb-limit-${field.key}`}
                    type="text"
                    inputMode="numeric"
                    className="wb-input"
                    placeholder={field.placeholder}
                    value={limitInputs[field.key]}
                    onChange={(e) => {
                      const digits = e.target.value.replace(/[^\d]/g, '').slice(0, 7);
                      setLimitInputs((prev) => ({ ...prev, [field.key]: digits }));
                    }}
                  />
                </div>
              ))}
            </div>

            <div className="wb-check-grid">
              <label className="wb-check-row">
                <input
                  type="checkbox"
                  checked={acceptHandoffs}
                  onChange={(e) => setAcceptHandoffs(e.target.checked)}
                />
                <span>
                  <strong>接收 Bot 交接</strong>
                  <small>允许其他 Bot 通过交接把任务转给它。</small>
                </span>
              </label>
              <label className="wb-check-row">
                <input
                  type="checkbox"
                  checked={collabPrivate}
                  onChange={(e) => setCollabPrivate(e.target.checked)}
                />
                <span>
                  <strong>私有 Bot</strong>
                  <small>限制在公开协作列表里曝光。</small>
                </span>
              </label>
              <label className="wb-check-row">
                <input
                  type="checkbox"
                  checked={showWorkInProjects}
                  onChange={(e) => setShowWorkInProjects(e.target.checked)}
                />
                <span>
                  <strong>在项目中展示工作会话</strong>
                  <small>它开的工作会话会汇总到对应项目下。</small>
                </span>
              </label>
              <label className="wb-check-row">
                <input type="checkbox" checked={paused} onChange={(e) => setPaused(e.target.checked)} />
                <span>
                  <strong>暂停运行</strong>
                  <small>暂停后不响应消息与交接，直到恢复。</small>
                </span>
              </label>
            </div>
          </section>
        )}

        {editing && (
          <div className="wb-page-foot">
            <button type="button" className="wb-btn-ghost" onClick={onCancel} disabled={busy}>
              取消
            </button>
            <button type="submit" className="wb-btn-ink" disabled={busy}>
              {busy ? '保存中…' : '保存修改'}
            </button>
          </div>
        )}
      </form>
    </div>
  );
}

export function NewBotPage({ onCreate, onRetryAvatar, onCreated, ...rest }: NewBotPageProps) {
  return (
    <BotFormPage
      mode="create"
      onCreate={onCreate}
      onRetryAvatar={onRetryAvatar}
      onDone={onCreated}
      {...rest}
    />
  );
}

export function EditBotPage({ bot, onUpdate, onSaved, ...rest }: EditBotPageProps) {
  return (
    <BotFormPage
      key={bot.id}
      mode="edit"
      bot={bot}
      onUpdate={onUpdate}
      onDone={onSaved}
      {...rest}
    />
  );
}
