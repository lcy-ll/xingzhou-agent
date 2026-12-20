/** 定时任务页面：任务列表与精细化编辑器（计划构建、权限收窄、限制与运行记录侧栏）。 */

import { useEffect, useMemo, useState } from 'react';
import { engineCall } from '../../bridge';
import type { ModelInfo, ProjectRecord } from '../../types';
import { BotAvatarBadge } from './BotAvatarBadge';
import type { AgentDescriptor, BotRecord, RoutineRecord, RoutineRunRecord } from './types';
import {
  buildSchedule,
  defaultScheduleDraft,
  describeSchedule,
  formatUpcoming,
  parseSchedule,
  WEEKDAY_OPTIONS,
  type RoutinePreset,
  type ScheduleDraft,
} from './routineSchedule';
import './routines.css';

interface Props {
  routines: RoutineRecord[];
  bots?: BotRecord[];
  agents?: AgentDescriptor[];
  models?: ModelInfo[];
  projects?: ProjectRecord[];
  onUpsert: (r: Partial<RoutineRecord> & { name: string }) => Promise<RoutineRecord>;
  onDelete: (id: string) => Promise<void>;
  onRun?: (id: string) => Promise<RoutineRecord>;
}

interface NextPreview {
  valid: boolean;
  nextRuns: string[];
  error?: string;
}

const PRESET_OPTIONS: { value: RoutinePreset; label: string }[] = [
  { value: 'once', label: '一次' },
  { value: 'interval', label: '间隔' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'cron', label: 'Cron' },
];

const PERMISSION_OPTIONS: { value: string; label: string; desc: string }[] = [
  { value: 'read', label: '只读', desc: '读取和搜索文件与网页内容；不写入、不运行命令，也不开放浏览器操控。' },
  { value: 'workspace', label: '编辑项目', desc: '可操作浏览器，并在工作区内创建、更改、移动和删除文件；不自动运行命令。' },
  { value: 'commands', label: '编辑并运行命令', desc: '可操作浏览器，还可运行命令。这些命令能做你能做的任何事。' },
];

const PERMISSION_LABEL: Record<string, string> = {
  read: '只读',
  workspace: '编辑项目',
  commands: '编辑并运行命令',
};

const TIME_LIMIT_OPTIONS: { value: string; label: string }[] = [
  { value: '0', label: '不限制' },
  { value: '15', label: '15 分钟' },
  { value: '30', label: '30 分钟' },
  { value: '60', label: '1 小时' },
  { value: '120', label: '2 小时' },
  { value: '240', label: '4 小时' },
  { value: '480', label: '8 小时' },
];

const KEEP_RUNS_OPTIONS = ['10', '50', '100', '200'];

const PROJECT_CUSTOM = '__custom__';
const PROJECT_NONE = '__none__';

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function formatDateTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatFullTime(iso?: string): string {
  if (!iso) return '尚未触发';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatRunDuration(startAt: string, endAt?: string): string {
  if (!endAt) return '';
  const ms = new Date(endAt).getTime() - new Date(startAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时 ${minutes % 60} 分`;
}

function runStatusLabel(status?: string): string {
  switch (status) {
    case 'triggered':
    case 'running':
      return '已派发';
    case 'failed':
      return '失败';
    case 'done':
      return '已完成';
    case 'queued':
      return '排队中';
    default:
      return status || '未运行';
  }
}

function runsOf(rt: RoutineRecord): RoutineRunRecord[] {
  const raw = rt.target?.runs;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is RoutineRunRecord => Boolean(item && typeof item === 'object'));
}

function normalizeAgents(agents: AgentDescriptor[], models: ModelInfo[]): AgentDescriptor[] {
  if (agents.length > 0) return agents;
  if (models.length === 0) return [];
  return [
    {
      id: 'native',
      kind: 'native',
      name: '行舟内置',
      available: true,
      models,
      capabilities: {
        persistent: false,
        resume: false,
        planOnly: false,
        approvals: false,
        images: false,
        toolEvents: false,
        usage: false,
        steering: false,
      },
    },
  ];
}

function RunRow({ run }: { run: RoutineRunRecord }) {
  return (
    <div className={`rt-history-row ${run.status === 'failed' ? 'failed' : ''}`}>
      <span className={`rt-run-dot ${run.status === 'failed' ? 'failed' : 'ok'}`} />
      <span className="rt-run-trigger">{run.trigger === 'manual' ? '手动' : '定时'}</span>
      <span className="rt-run-status">{runStatusLabel(run.status)}</span>
      <span className="rt-run-time">{formatFullTime(run.startedAt)}</span>
      {run.endedAt && <span className="rt-run-duration">{formatRunDuration(run.startedAt, run.endedAt)}</span>}
      <span className="rt-run-summary">{run.error || run.summary || '—'}</span>
    </div>
  );
}

export function RoutinesPage({
  routines,
  bots = [],
  agents = [],
  models = [],
  projects = [],
  onUpsert,
  onDelete,
  onRun,
}: Props) {
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);

  // 编辑器字段
  const [name, setName] = useState('');
  const [botId, setBotId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [projectPath, setProjectPath] = useState('');
  const [customProject, setCustomProject] = useState(false);
  const [agentId, setAgentId] = useState('');
  const [modelId, setModelId] = useState('');
  const [effort, setEffort] = useState('');
  const [permission, setPermission] = useState('read');
  const [legacyPermission, setLegacyPermission] = useState(false);
  const [network, setNetwork] = useState(true);
  const [unattendedBrowser, setUnattendedBrowser] = useState(false);
  const [extraReadDirs, setExtraReadDirs] = useState<string[]>([]);
  const [addingDir, setAddingDir] = useState(false);
  const [extraDirInput, setExtraDirInput] = useState('');
  const [allowSubSessions, setAllowSubSessions] = useState(true);
  const [timeLimitMinutes, setTimeLimitMinutes] = useState('0');
  const [keepRuns, setKeepRuns] = useState('50');
  const [draft, setDraft] = useState<ScheduleDraft>(defaultScheduleDraft());

  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [pageError, setPageError] = useState('');
  const [search, setSearch] = useState('');
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [previews, setPreviews] = useState<Record<string, NextPreview>>({});
  const [editorPreview, setEditorPreview] = useState<NextPreview | null>(null);

  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const projectByPath = useMemo(() => new Map(projects.map((p) => [p.path, p])), [projects]);
  const resolvedAgents = useMemo(() => normalizeAgents(agents, models), [agents, models]);
  const modelChoices = useMemo(() => {
    const out: { key: string; agentId: string; modelId: string; effort: string; label: string }[] = [];
    const seen = new Set<string>();
    for (const ag of resolvedAgents) {
      if (ag.available === false) continue;
      for (const m of ag.models || []) {
        const levels = m.reasoningLevels && m.reasoningLevels.length > 0 ? m.reasoningLevels : [m.reasoningEffort || ''];
        for (const level of levels) {
          const key = JSON.stringify([ag.id, m.id, level]);
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({
            key,
            agentId: ag.id,
            modelId: m.id,
            effort: level,
            label: `${ag.name} · ${m.name}${level ? ` · ${level}` : ''}`,
          });
        }
      }
    }
    return out;
  }, [resolvedAgents]);

  const schedule = useMemo(() => buildSchedule(draft), [draft]);
  const editingRoutine = editingId ? routines.find((r) => r.id === editingId) : undefined;
  const editorRuns = editingRoutine ? runsOf(editingRoutine) : [];

  // 为卡片批量读取下次触发时间。
  useEffect(() => {
    let alive = true;
    if (routines.length === 0) {
      setPreviews({});
      return;
    }
    void Promise.all(
      routines.map(async (rt) => {
        try {
          const res = await engineCall<NextPreview>('routines.next', { schedule: rt.schedule });
          return [rt.id, res || { valid: false, nextRuns: [], error: '无法解析调度' }] as const;
        } catch (err) {
          return [rt.id, { valid: false, nextRuns: [], error: err instanceof Error ? err.message : '无法解析调度' }] as const;
        }
      }),
    ).then((entries) => {
      if (alive) setPreviews(Object.fromEntries(entries));
    });
    return () => {
      alive = false;
    };
  }, [routines]);

  // 编辑器里的调度表达式实时校验并预览接下来的触发时间（一次性任务只运行一次，显示运行时间）。
  useEffect(() => {
    if (!editorOpen) return;
    let alive = true;
    const timer = window.setTimeout(() => {
      void engineCall<NextPreview>('routines.next', { schedule })
        .then((res) => {
          if (alive) setEditorPreview(res || { valid: false, nextRuns: [], error: '无法解析调度' });
        })
        .catch((err) => {
          if (alive) setEditorPreview({ valid: false, nextRuns: [], error: err instanceof Error ? err.message : '无法解析调度' });
        });
    }, 150);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [editorOpen, schedule]);

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setBotId('');
    setPrompt('');
    setEnabled(true);
    setProjectPath('');
    setCustomProject(false);
    setAgentId('');
    setModelId('');
    setEffort('');
    setPermission('read');
    setLegacyPermission(false);
    setNetwork(true);
    setUnattendedBrowser(false);
    setExtraReadDirs([]);
    setAddingDir(false);
    setExtraDirInput('');
    setAllowSubSessions(true);
    setTimeLimitMinutes('0');
    setKeepRuns('50');
    setDraft(defaultScheduleDraft());
    setFormError('');
    setEditorPreview(null);
    setDirty(false);
  };

  const openCreate = () => {
    resetForm();
    setEditorOpen(true);
  };

  const openEdit = (rt: RoutineRecord) => {
    const target = rt.target || {};
    const path = (target.projectPath || '').trim();
    const none = target.projectNone === true;
    setEditingId(rt.id);
    setName(rt.name);
    setBotId(target.kind === 'bot' ? target.botId || target.id || '' : '');
    setPrompt(rt.prompt);
    setEnabled(rt.enabled);
    setProjectPath(none ? PROJECT_NONE : path);
    setCustomProject(Boolean(!none && path && !projectByPath.has(path)));
    setAgentId(target.agentId || '');
    setModelId(target.modelId || '');
    setEffort(target.effort || '');
    const perm = (target.permission || '').trim();
    setPermission(perm);
    setLegacyPermission(perm === '');
    setNetwork(target.network !== false);
    setUnattendedBrowser(target.unattendedBrowser === true);
    setExtraReadDirs(Array.isArray(target.extraReadDirs) ? target.extraReadDirs.filter(Boolean) : []);
    setAddingDir(false);
    setExtraDirInput('');
    setAllowSubSessions(target.allowSubSessions !== false);
    setTimeLimitMinutes(String(target.timeLimitMinutes || 0));
    setKeepRuns(String(target.keepRuns || 50));
    setDraft(parseSchedule(rt.schedule));
    setFormError('');
    setEditorPreview(null);
    setDirty(false);
    setEditorOpen(true);
  };

  const closeEditor = () => {
    setEditorOpen(false);
    resetForm();
  };

  const updateDraft = (patch: Partial<ScheduleDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setDirty(true);
  };

  const toggleWeekday = (day: number) => {
    setDraft((prev) => {
      const has = prev.weekdays.includes(day);
      const next = has ? prev.weekdays.filter((d) => d !== day) : [...prev.weekdays, day];
      return { ...prev, weekdays: next.length > 0 ? next : [day] };
    });
    setDirty(true);
  };

  const addExtraDir = () => {
    const dir = extraDirInput.trim();
    if (!dir) return;
    setExtraReadDirs((prev) => (prev.includes(dir) ? prev : [...prev, dir]));
    setExtraDirInput('');
    setAddingDir(false);
    setDirty(true);
  };

  const removeExtraDir = (dir: string) => {
    setExtraReadDirs((prev) => prev.filter((d) => d !== dir));
    setDirty(true);
  };

  const handleSave = async () => {
    const text = prompt.trim();
    if (!text) {
      setFormError('请填写提示词');
      return;
    }
    if (editorPreview && !editorPreview.valid) {
      setFormError(editorPreview.error || '调度表达式不合法');
      return;
    }
    if (draft.preset === 'once' && !draft.onceDate.trim()) {
      setFormError('请选择一次性运行的日期');
      return;
    }
    if (draft.preset === 'cron' && !schedule) {
      setFormError('请填写 Cron 表达式');
      return;
    }
    const derivedName = text.split('\n')[0].trim().slice(0, 30) || '定时任务';
    const finalName = name.trim() || derivedName;
    const existing = editingId ? routines.find((r) => r.id === editingId) : undefined;
    const keep = KEEP_RUNS_OPTIONS.includes(keepRuns) ? Number(keepRuns) : Math.min(200, Math.max(1, Number(keepRuns) || 50));
    const limit = Math.min(480, Math.max(0, Number(timeLimitMinutes) || 0));
    const target: RoutineRecord['target'] = {
      ...(existing?.target || {}),
      kind: botId ? 'bot' : '',
      keepRuns: keep,
      network,
      allowSubSessions,
      sessionMode: 'inherit',
      timeLimitMinutes: limit,
      permission,
    };
    if (botId) target.botId = botId;
    else delete target.botId;
    if (projectPath === PROJECT_NONE) {
      target.projectNone = true;
      delete target.projectPath;
    } else if (projectPath.trim()) {
      target.projectPath = projectPath.trim();
      delete target.projectNone;
    } else {
      delete target.projectPath;
      delete target.projectNone;
    }
    if (unattendedBrowser) target.unattendedBrowser = true;
    else delete target.unattendedBrowser;
    if (agentId && modelId) {
      target.agentId = agentId;
      target.modelId = modelId;
      if (effort) target.effort = effort;
      else delete target.effort;
    } else {
      delete target.agentId;
      delete target.modelId;
      delete target.effort;
    }
    if (!permission) delete target.permission;
    if (extraReadDirs.length > 0) target.extraReadDirs = extraReadDirs;
    else delete target.extraReadDirs;
    setSaving(true);
    setFormError('');
    try {
      await onUpsert({
        ...(existing || {}),
        ...(editingId ? { id: editingId } : {}),
        name: finalName,
        schedule,
        target,
        prompt: text,
        enabled,
      });
      closeEditor();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (rt: RoutineRecord) => {
    setPageError('');
    try {
      await onUpsert({ ...rt, enabled: !rt.enabled });
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '切换失败');
    }
  };

  const handleDelete = async (rt: RoutineRecord) => {
    if (deleteConfirmId !== rt.id) {
      setDeleteConfirmId(rt.id);
      return;
    }
    setPageError('');
    try {
      await onDelete(rt.id);
      setDeleteConfirmId(null);
      if (expandedId === rt.id) setExpandedId(null);
      if (editingId === rt.id) closeEditor();
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleRun = async (rt: RoutineRecord) => {
    if (!onRun || runningId) return;
    setRunningId(rt.id);
    setPageError('');
    try {
      await onRun(rt.id);
    } catch (err) {
      setPageError(err instanceof Error ? err.message : '运行失败');
    } finally {
      setRunningId(null);
    }
  };

  const selectedBot = botId ? botById.get(botId) : undefined;
  const filtered = useMemo(() => {
    const kw = search.trim().toLowerCase();
    if (!kw) return routines;
    return routines.filter((rt) => {
      const b = rt.target?.kind === 'bot' ? botById.get(rt.target.botId || rt.target.id || '') : undefined;
      const proj = rt.target?.projectNone
        ? '无项目'
        : rt.target?.projectPath
          ? projectByPath.get(rt.target.projectPath)?.name || rt.target.projectPath
          : '';
      return [rt.name, rt.prompt, rt.schedule, b?.name || '', proj].some((s) => s.toLowerCase().includes(kw));
    });
  }, [routines, search, botById, projectByPath]);

  const editingModelKey = agentId && modelId ? JSON.stringify([agentId, modelId, effort]) : '';
  const editingModelKnown = !editingModelKey || modelChoices.some((c) => c.key === editingModelKey);
  const projectSelectValue = customProject
    ? PROJECT_CUSTOM
    : projectPath === PROJECT_NONE
      ? PROJECT_NONE
      : projectPath
        ? projectByPath.has(projectPath)
          ? projectPath
          : PROJECT_CUSTOM
        : '';
  const modelSelectValue = editingModelKey;
  const legacyBotId = botId && !botById.has(botId) ? botId : '';
  const editorNextLabel =
    editorPreview?.valid && editorPreview.nextRuns.length > 0
      ? formatUpcoming(editorPreview.nextRuns[0])
      : '';
  const editorIsOnce = /^once\s/i.test(schedule.trim());
  const editorPreviewCount = editorPreview?.valid ? editorPreview.nextRuns.length : 0;
  const editorNextRunsTitle = editorIsOnce
    ? '运行时间'
    : editorPreviewCount > 0 && editorPreviewCount < 3
      ? `接下来${editorPreviewCount === 2 ? '两' : '一'}次`
      : '接下来三次';
  const editorNextRunsLimit = editorIsOnce ? 1 : 3;
  const editorRunsCount = editorRuns.length;

  // ---------- 编辑器视图（对齐整页详情：左侧任务/计划/权限/限制，右侧运行记录） ----------
  if (editorOpen) {
    const botOptions = [
      <option key="__none" value="">不指定 Bot（仅记录，不派发）</option>,
      ...bots.map((b) => (
        <option key={b.id} value={b.id}>
          {b.name}（@{b.handle}）
        </option>
      )),
    ];
    if (legacyBotId) {
      botOptions.push(
        <option key="__legacy" value={legacyBotId}>
          未知 Bot（{legacyBotId}）
        </option>,
      );
    }
    return (
      <div className="wb-page rt-editor">
        <div className="wb-page-inner rt-detail">
          <header className="rt-detail-head">
            <div className="rt-detail-title">
              <button type="button" className="rt-back-btn" onClick={closeEditor}>
                <span aria-hidden="true">‹</span> 定时任务
              </button>
              <input
                type="text"
                className="rt-name-input"
                aria-label="任务名称"
                placeholder="未命名定时任务"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setDirty(true);
                }}
              />
              <span className={`rt-save-state ${dirty ? 'dirty' : ''}`}>{dirty ? '尚未保存' : editingId ? '已保存' : '尚未保存'}</span>
            </div>
            <div className="rt-editor-actions">
              <button type="button" className="wb-btn-ghost" onClick={closeEditor}>
                取消
              </button>
              <button type="button" className="wb-btn-ink" disabled={saving} onClick={() => void handleSave()}>
                {saving ? '保存中…' : editingId ? '保存修改' : '创建定时任务'}
              </button>
            </div>
          </header>

          {formError && (
            <div className="wb-error" role="alert">
              {formError}
            </div>
          )}

          <div className="rt-detail-grid">
            <div className="rt-detail-main">
              {/* 任务 */}
              <section className="rt-panel">
                <h2 className="rt-panel-title">任务</h2>
                <div className="rt-prompt-field">
                  <label htmlFor="rt-prompt">提示词</label>
                  <p className="rt-field-hint">定时任务每次运行时原样发送。</p>
                  <textarea
                    id="rt-prompt"
                    className="wb-textarea rt-prompt-input"
                    placeholder={
                      selectedBot
                        ? `每次运行时，让 ${selectedBot.name} 做什么？`
                        : '每次运行时，智能体要做什么？'
                    }
                    value={prompt}
                    onChange={(e) => {
                      setPrompt(e.target.value);
                      setDirty(true);
                    }}
                  />
                  <small className="wb-footnote">支持 Markdown。</small>
                </div>

                <div className="rt-row">
                  <div className="rt-row-label">
                    <span>项目</span>
                    <small>选择任务运行所在的项目。</small>
                  </div>
                  <div className="rt-row-control">
                    <select
                      id="rt-project"
                      className="wb-select"
                      aria-label="项目"
                      value={projectSelectValue}
                      onChange={(e) => {
                        const value = e.target.value;
                        if (value === PROJECT_CUSTOM) {
                          setCustomProject(true);
                          if (projectPath === PROJECT_NONE) setProjectPath('');
                        } else if (value === PROJECT_NONE) {
                          setCustomProject(false);
                          setProjectPath(PROJECT_NONE);
                        } else {
                          setCustomProject(false);
                          setProjectPath(value);
                        }
                        setDirty(true);
                      }}
                    >
                      <option value="">跟随 Bot 的工作区</option>
                      <option value={PROJECT_NONE}>无项目</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.path}>
                          {p.name}
                        </option>
                      ))}
                      <option value={PROJECT_CUSTOM}>自定义路径…</option>
                    </select>
                    {projectSelectValue === PROJECT_NONE && (
                      <p className="rt-field-hint rt-project-none-hint">
                        不绑定任何项目，在独立的空白空间运行；适合只用浏览器、联网搜索或查询网页的任务。
                      </p>
                    )}
                    {projectSelectValue === PROJECT_CUSTOM && (
                      <input
                        type="text"
                        className="wb-input"
                        aria-label="自定义项目路径"
                        placeholder="/path/to/project"
                        value={projectPath}
                        onChange={(e) => {
                          setProjectPath(e.target.value);
                          setDirty(true);
                        }}
                      />
                    )}
                  </div>
                </div>

                <div className="rt-row">
                  <div className="rt-row-label">
                    <span>智能体和模型</span>
                    <small>它的运行使用的智能体、模型和选项。</small>
                  </div>
                  <div className="rt-row-control">
                    <select
                      id="rt-model"
                      className="wb-select"
                      aria-label="智能体和模型"
                      value={modelSelectValue}
                      onChange={(e) => {
                        const value = e.target.value;
                        if (!value) {
                          setAgentId('');
                          setModelId('');
                          setEffort('');
                        } else {
                          try {
                            const parsed = JSON.parse(value) as [string, string, string?];
                            setAgentId(parsed[0] || '');
                            setModelId(parsed[1] || '');
                            setEffort(parsed[2] || '');
                          } catch {
                            setAgentId('');
                            setModelId('');
                            setEffort('');
                          }
                        }
                        setDirty(true);
                      }}
                    >
                      <option value="">跟随 Bot 的智能体和模型</option>
                      {!editingModelKnown && (
                        <option value={editingModelKey}>
                          当前：{agentId} · {modelId}
                          {effort ? ` · ${effort}` : ''}
                        </option>
                      )}
                      {resolvedAgents.map((ag) => {
                        const items = modelChoices.filter((c) => c.agentId === ag.id);
                        if (items.length === 0) return null;
                        return (
                          <optgroup key={ag.id} label={ag.name}>
                            {items.map((c) => (
                              <option key={c.key} value={c.key}>
                                {c.label}
                              </option>
                            ))}
                          </optgroup>
                        );
                      })}
                    </select>
                  </div>
                </div>

                <div className="rt-row">
                  <div className="rt-row-label">
                    <span>Bot</span>
                    <small>
                      到点的运行是这个 Bot 的一段会话，带着它的人格、记忆和授权；级别是 Bot 的授权，可以在这里收窄。运行记录留在这个定时任务下，也进 Bot 的任务。
                    </small>
                  </div>
                  <div className="rt-row-control">
                    <select
                      id="rt-bot"
                      className="wb-select"
                      aria-label="执行 Bot"
                      value={botId}
                      onChange={(e) => {
                        setBotId(e.target.value);
                        setDirty(true);
                      }}
                    >
                      {botOptions}
                    </select>
                  </div>
                </div>
                {selectedBot && (
                  <div className="rt-bot-preview">
                    <BotAvatarBadge avatar={selectedBot.avatar} name={selectedBot.name} size={26} />
                    <div>
                      <strong>{selectedBot.name}</strong>
                      <span>@{selectedBot.handle}</span>
                    </div>
                    <span className="rt-field-hint">每次触发会自动附带它的 ROLE.md 与长期记忆。</span>
                  </div>
                )}
              </section>

              {/* 计划 */}
              <section className="rt-panel">
                <div className="rt-panel-head">
                  <h2 className="rt-panel-title">计划</h2>
                  <span className="rt-panel-sub">按本地时间</span>
                </div>
                <div className="rt-plan-row">
                  <span className="rt-plan-label">运行</span>
                  <div className="rt-preset-tabs" role="tablist" aria-label="调度频率">
                    {PRESET_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        role="tab"
                        aria-selected={draft.preset === opt.value}
                        className={`rt-preset-btn ${draft.preset === opt.value ? 'active' : ''}`}
                        onClick={() => updateDraft({ preset: opt.value })}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {draft.preset === 'once' && (
                  <div className="rt-plan-row">
                    <span className="rt-plan-label">日期与时间</span>
                    <div className="rt-schedule-controls">
                      <input
                        type="date"
                        className="wb-input rt-date-input"
                        aria-label="一次性日期"
                        value={draft.onceDate}
                        onChange={(e) => updateDraft({ onceDate: e.target.value })}
                      />
                      <input
                        type="time"
                        className="wb-input rt-time-input"
                        aria-label="一次性时间"
                        value={draft.time}
                        onChange={(e) => updateDraft({ time: e.target.value })}
                      />
                    </div>
                  </div>
                )}

                {draft.preset === 'interval' && (
                  <div className="rt-plan-row">
                    <span className="rt-plan-label">间隔</span>
                    <div className="rt-schedule-controls">
                      <div className="rt-inline-field">
                        <span>每</span>
                        <input
                          type="number"
                          min={1}
                          className="wb-input rt-interval-input"
                          aria-label="间隔数值"
                          value={draft.intervalValue}
                          onChange={(e) => updateDraft({ intervalValue: e.target.value })}
                        />
                        <select
                          className="wb-select rt-unit-select"
                          aria-label="间隔单位"
                          value={draft.intervalUnit}
                          onChange={(e) => updateDraft({ intervalUnit: e.target.value as ScheduleDraft['intervalUnit'] })}
                        >
                          <option value="minutes">分钟</option>
                          <option value="hours">小时</option>
                        </select>
                      </div>
                    </div>
                  </div>
                )}

                {draft.preset === 'daily' && (
                  <div className="rt-plan-row">
                    <span className="rt-plan-label">时间</span>
                    <div className="rt-schedule-controls">
                      <input
                        type="time"
                        className="wb-input rt-time-input"
                        aria-label="每天触发时间"
                        value={draft.time}
                        onChange={(e) => updateDraft({ time: e.target.value })}
                      />
                    </div>
                  </div>
                )}

                {draft.preset === 'weekly' && (
                  <>
                    <div className="rt-plan-row">
                      <span className="rt-plan-label">星期</span>
                      <div className="rt-weekday-picker" role="group" aria-label="选择星期">
                        {WEEKDAY_OPTIONS.map((day) => (
                          <button
                            key={day.value}
                            type="button"
                            className={`rt-weekday-btn ${draft.weekdays.includes(day.value) ? 'active' : ''}`}
                            aria-pressed={draft.weekdays.includes(day.value)}
                            aria-label={`周${day.label}`}
                            onClick={() => toggleWeekday(day.value)}
                          >
                            {day.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="rt-plan-row">
                      <span className="rt-plan-label">时间</span>
                      <div className="rt-schedule-controls">
                        <input
                          type="time"
                          className="wb-input rt-time-input"
                          aria-label="每周触发时间"
                          value={draft.time}
                          onChange={(e) => updateDraft({ time: e.target.value })}
                        />
                      </div>
                    </div>
                  </>
                )}

                {draft.preset === 'cron' && (
                  <div className="rt-plan-row">
                    <span className="rt-plan-label">表达式</span>
                    <div className="rt-schedule-controls">
                      <input
                        type="text"
                        className="wb-input rt-cron-input"
                        aria-label="Cron 表达式"
                        placeholder="0 9 * * 1-5 或 @hourly / daily 09:00 / @every 30m"
                        value={draft.cron}
                        onChange={(e) => updateDraft({ cron: e.target.value })}
                      />
                    </div>
                  </div>
                )}

                <div className="rt-next-runs">
                  <div className="rt-next-runs-head">
                    <span className="rt-next-runs-title">{editorNextRunsTitle}</span>
                    <span className={`rt-schedule-preview ${editorPreview && !editorPreview.valid ? 'err' : ''}`}>
                      {editorPreview && !editorPreview.valid
                        ? editorPreview.error || '调度表达式不合法'
                        : `表达式 ${schedule || '—'}`}
                    </span>
                  </div>
                  {editorPreview && editorPreview.valid ? (
                    editorPreview.nextRuns.length > 0 ? (
                      <ul className="rt-next-run-list">
                        {editorPreview.nextRuns.slice(0, editorNextRunsLimit).map((iso) => (
                          <li key={iso} className="rt-next-run">
                            {formatUpcoming(iso)}
                            <span>{formatDateTime(iso)}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="rt-next-run-empty">该时间已过，不会再触发。</p>
                    )
                  ) : (
                    <p className="rt-next-run-empty">
                      {editorPreview ? editorPreview.error || '调度表达式不合法' : '正在校验调度…'}
                    </p>
                  )}
                </div>
              </section>

              {/* 权限 */}
              <section className="rt-panel">
                <div className="rt-panel-head">
                  <h2 className="rt-panel-title">权限</h2>
                  <span className="rt-panel-sub">它的运行可以不询问就做什么</span>
                </div>
                <div className="rt-perm-list" role="radiogroup" aria-label="权限级别">
                  {PERMISSION_OPTIONS.map((opt) => (
                    <label key={opt.value} className={`rt-perm-card ${permission === opt.value ? 'selected' : ''}`}>
                      <span className="rt-perm-text">
                        <strong>{opt.label}</strong>
                        <small>{opt.desc}</small>
                      </span>
                      <input
                        type="radio"
                        name="rt-permission"
                        value={opt.value}
                        aria-label={opt.label}
                        checked={permission === opt.value}
                        onChange={() => {
                          setPermission(opt.value);
                          setDirty(true);
                        }}
                      />
                    </label>
                  ))}
                  {legacyPermission && (
                    <label className={`rt-perm-card ${permission === '' ? 'selected' : ''}`}>
                      <span className="rt-perm-text">
                        <strong>沿用 Bot 授权</strong>
                        <small>不额外收窄，按 Bot 自身的权限与授权范围运行。</small>
                      </span>
                      <input
                        type="radio"
                        name="rt-permission"
                        value=""
                        aria-label="沿用 Bot 授权"
                        checked={permission === ''}
                        onChange={() => {
                          setPermission('');
                          setDirty(true);
                        }}
                      />
                    </label>
                  )}
                </div>

                <div className="rt-row rt-row-compact">
                  <div className="rt-row-label">
                    <span>使用网络</span>
                    <small>在任何级别下获取网页和搜索网络。</small>
                  </div>
                  <div className="rt-row-control rt-row-control-end">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={network}
                      aria-label="使用网络"
                      className={`rt-toggle ${network ? 'on' : ''}`}
                      onClick={() => {
                        setNetwork((v) => !v);
                        setDirty(true);
                      }}
                    >
                      <span />
                    </button>
                  </div>
                </div>

                <div className="rt-row rt-row-compact">
                  <div className="rt-row-label">
                    <span>无人值守操作浏览器</span>
                    <small>
                      到点运行时自动允许打开网页、点击、填写等页面操作，不再等待人工确认；需先在 Agent 设置中开启浏览器操控。页面脚本 eval 仍需人工确认，只读权限不开放浏览器操控。
                    </small>
                  </div>
                  <div className="rt-row-control rt-row-control-end">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={unattendedBrowser}
                      aria-label="无人值守操作浏览器"
                      className={`rt-toggle ${unattendedBrowser ? 'on' : ''}`}
                      onClick={() => {
                        setUnattendedBrowser((v) => !v);
                        setDirty(true);
                      }}
                    >
                      <span />
                    </button>
                  </div>
                </div>
                {unattendedBrowser && permission === 'read' && (
                  <p className="rt-inline-warn" role="status">
                    当前权限为「只读」，浏览器操控不会开放；请把上方权限切换为「编辑项目」或「编辑并运行命令」。
                  </p>
                )}

                <div className="rt-row">
                  <div className="rt-row-label">
                    <span>额外可读文件夹</span>
                    <small>指定时任务已指派给 Bot，除项目外还允许读取这些文件夹；仍受已绑定 Bot 的授权范围约束。</small>
                  </div>
                  <div className="rt-row-control rt-extra-dirs">
                    {extraReadDirs.map((dir) => (
                      <span key={dir} className="rt-dir-chip" title={dir}>
                        <span>{dir}</span>
                        <button type="button" aria-label={`移除 ${dir}`} onClick={() => removeExtraDir(dir)}>
                          ×
                        </button>
                      </span>
                    ))}
                    {addingDir ? (
                      <div className="rt-dir-add-row">
                        <input
                          type="text"
                          className="wb-input"
                          aria-label="额外可读文件夹路径"
                          placeholder="/path/to/folder"
                          value={extraDirInput}
                          autoFocus
                          onChange={(e) => setExtraDirInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              addExtraDir();
                            }
                            if (e.key === 'Escape') {
                              setAddingDir(false);
                              setExtraDirInput('');
                            }
                          }}
                        />
                        <button type="button" className="wb-btn-ghost" onClick={addExtraDir}>
                          添加
                        </button>
                        <button
                          type="button"
                          className="wb-btn-ghost"
                          onClick={() => {
                            setAddingDir(false);
                            setExtraDirInput('');
                          }}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button type="button" className="wb-btn-ghost rt-add-dir-btn" onClick={() => setAddingDir(true)}>
                        ＋ 添加文件夹
                      </button>
                    )}
                  </div>
                </div>

                <div className="rt-row">
                  <div className="rt-row-label">
                    <span>会话权限模式</span>
                    <small>已指派给 Bot 的定时任务，会话权限模式将锁定为遵循 Bot 的权限范围上限。</small>
                  </div>
                  <div className="rt-row-control">
                    <select className="wb-select" aria-label="会话权限模式" value="inherit" onChange={() => undefined}>
                      <option value="inherit">由已绑定 Bot 接管</option>
                    </select>
                  </div>
                </div>

                <div className="rt-row rt-row-compact">
                  <div className="rt-row-label">
                    <span>允许派生子会话</span>
                    <small>开启后允许定时任务调用 start_work 派生子会话；子会话权限上限不会超过本次定时任务设定。</small>
                  </div>
                  <div className="rt-row-control rt-row-control-end">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={allowSubSessions}
                      aria-label="允许派生子会话"
                      className={`rt-toggle ${allowSubSessions ? 'on' : ''}`}
                      onClick={() => {
                        setAllowSubSessions((v) => !v);
                        setDirty(true);
                      }}
                    >
                      <span />
                    </button>
                  </div>
                </div>

                <p className="rt-note">
                  定时任务运行在所选权限级别内：只读不会写入或运行命令；编辑项目不会自动批准命令执行；编辑并运行命令仍受已绑定 Bot 的授权范围约束；关闭「使用网络」后不会提供联网工具。
                </p>
              </section>

              {/* 限制 */}
              <section className="rt-panel">
                <h2 className="rt-panel-title">限制</h2>
                <div className="rt-row">
                  <div className="rt-row-label">
                    <span>时间限制</span>
                    <small>运行到达这个时间后自动中止，等待批准的时间一并计入。</small>
                  </div>
                  <div className="rt-row-control">
                    <select
                      className="wb-select"
                      aria-label="时间限制"
                      value={timeLimitMinutes}
                      onChange={(e) => {
                        setTimeLimitMinutes(e.target.value);
                        setDirty(true);
                      }}
                    >
                      {!TIME_LIMIT_OPTIONS.some((opt) => opt.value === timeLimitMinutes) && (
                        <option value={timeLimitMinutes}>{timeLimitMinutes} 分钟</option>
                      )}
                      {TIME_LIMIT_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="rt-row">
                  <div className="rt-row-label">
                    <span>保留的运行记录</span>
                    <small>更早的运行记录会被移除，仅保留最近设置的条数。</small>
                  </div>
                  <div className="rt-row-control">
                    <select
                      className="wb-select"
                      aria-label="保留的运行记录"
                      value={keepRuns}
                      onChange={(e) => {
                        setKeepRuns(e.target.value);
                        setDirty(true);
                      }}
                    >
                      {!KEEP_RUNS_OPTIONS.includes(keepRuns) && (
                        <option value={keepRuns}>最近 {keepRuns} 次</option>
                      )}
                      {KEEP_RUNS_OPTIONS.map((value) => (
                        <option key={value} value={value}>
                          最近 {value} 次
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="rt-row rt-row-compact">
                  <div className="rt-row-label">
                    <span>启用此定时任务</span>
                    <small>暂停后不会按计划触发，但仍可手动立即运行。</small>
                  </div>
                  <div className="rt-row-control rt-row-control-end">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={enabled}
                      aria-label="启用此定时任务"
                      className={`rt-toggle ${enabled ? 'on' : ''}`}
                      onClick={() => {
                        setEnabled((v) => !v);
                        setDirty(true);
                      }}
                    >
                      <span />
                    </button>
                  </div>
                </div>
              </section>
            </div>

            {/* 右侧运行记录 */}
            <aside className="rt-detail-side">
              <div className="rt-side-panel">
                <div className="rt-side-head">
                  <h2>运行记录</h2>
                  <span className="rt-side-count">{editorRunsCount}</span>
                </div>
                {editorRunsCount === 0 ? (
                  <div className="rt-side-empty">
                    <strong>还没有运行</strong>
                    <p>
                      创建之后，立即运行可以先试一次，或等第一次运行
                      {editorNextLabel ? `：${editorNextLabel}` : ''}。
                    </p>
                  </div>
                ) : (
                  <div className="rt-side-runs">
                    {editorRuns.map((run) => (
                      <RunRow key={run.id} run={run} />
                    ))}
                  </div>
                )}
              </div>
            </aside>
          </div>
        </div>
      </div>
    );
  }

  // ---------- 列表视图 ----------
  return (
    <div className="wb-page">
      <div className="wb-page-inner">
        <header className="wb-page-head">
          <div>
            <h1>定时任务</h1>
            <p>管理定时运行的巡检、日报与自动化提醒任务，可指定由某个 Bot 自动执行；支持立即运行并保留触发记录。</p>
          </div>
          <button type="button" className="wb-btn-ink" onClick={openCreate}>
            ＋ 新建定时任务
          </button>
        </header>

        {pageError && (
          <div className="wb-error" role="alert">
            {pageError}
          </div>
        )}

        <section className="wb-section">
          <div className="wb-section-head">
            <h2 className="wb-section-title">已配置定时任务（{routines.length}）</h2>
            {routines.length > 2 && (
              <label className="rt-search">
                <input
                  type="text"
                  className="wb-input"
                  placeholder="搜索任务、指令或 Bot…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </label>
            )}
          </div>

          {routines.length === 0 ? (
            <div className="wb-empty rt-empty">
              <strong>暂无定时任务</strong>
              点击右上角「新建定时任务」添加一个定时巡检、日报或提醒任务。
            </div>
          ) : filtered.length === 0 ? (
            <div className="wb-empty">没有匹配的定时任务。</div>
          ) : (
            <div className="rt-list">
              {filtered.map((rt) => {
                const targetBot = rt.target?.kind === 'bot'
                  ? botById.get(rt.target.botId || rt.target.id || '')
                  : undefined;
                const runs = runsOf(rt);
                const preview = previews[rt.id];
                const lastStatus = rt.target?.lastStatus;
                const expanded = expandedId === rt.id;
                const proj = rt.target?.projectPath ? projectByPath.get(rt.target.projectPath) : undefined;
                const perm = rt.target?.permission || '';
                return (
                  <article key={rt.id} className={`rt-card ${rt.enabled ? '' : 'paused'}`}>
                    <div className="rt-card-head">
                      <div className="rt-card-identity">
                        {targetBot ? (
                          <BotAvatarBadge avatar={targetBot.avatar} name={targetBot.name} size={30} />
                        ) : (
                          <span className="rt-card-avatar-fallback">定</span>
                        )}
                        <div className="rt-card-title-wrap">
                          <strong>{rt.name}</strong>
                          <div className="rt-card-sub">
                            {targetBot ? (
                              <span>@{targetBot.handle} · {targetBot.name}</span>
                            ) : (
                              <span>未指定 Bot（仅记录）</span>
                            )}
                            <span className={`rt-status-badge ${lastStatus === 'failed' ? 'failed' : lastStatus === 'triggered' ? 'ok' : ''}`}>
                              {rt.enabled ? runStatusLabel(lastStatus) : '已暂停'}
                            </span>
                          </div>
                        </div>
                      </div>
                      <div className="rt-card-head-actions">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={rt.enabled}
                          aria-label={rt.enabled ? `暂停 ${rt.name}` : `启用 ${rt.name}`}
                          className={`mac-switch rt-switch ${rt.enabled ? 'on' : ''}`}
                          onClick={() => void handleToggle(rt)}
                        >
                          <span />
                        </button>
                      </div>
                    </div>

                    <p className="rt-card-prompt">{rt.prompt}</p>

                    <div className="rt-card-meta">
                      <span className="rt-meta-pill">调度：{describeSchedule(rt.schedule)}</span>
                      <span className="rt-meta-pill">
                        {rt.enabled
                          ? `下次运行 ${preview?.valid && preview.nextRuns[0] ? formatDateTime(preview.nextRuns[0]) : preview?.error ? '无法解析' : '计算中…'}`
                          : '下次运行 已暂停'}
                      </span>
                      <span className="rt-meta-pill">最近触发 {formatFullTime(rt.target?.lastTriggeredAt)}</span>
                      {proj && <span className="rt-meta-pill">项目：{proj.name}</span>}
                      {!proj && rt.target?.projectPath && <span className="rt-meta-pill">项目：{rt.target.projectPath}</span>}
                      {rt.target?.projectNone && <span className="rt-meta-pill">无项目</span>}
                      {perm && <span className="rt-meta-pill">权限：{PERMISSION_LABEL[perm] || perm}</span>}
                      {rt.target?.network === false && <span className="rt-meta-pill">无网络</span>}
                      {rt.target?.unattendedBrowser && <span className="rt-meta-pill">可操作浏览器</span>}
                      {rt.target?.allowSubSessions === false && <span className="rt-meta-pill">禁止子会话</span>}
                      {rt.target?.timeLimitMinutes ? <span className="rt-meta-pill">限时 {rt.target.timeLimitMinutes} 分钟</span> : null}
                      {rt.target?.lastError && <span className="rt-meta-pill err">最近失败：{rt.target.lastError}</span>}
                    </div>

                    <div className="rt-card-actions">
                      <button
                        type="button"
                        className="wb-btn-accent"
                        disabled={!onRun || runningId === rt.id || !targetBot}
                        title={!targetBot ? '请先指定执行 Bot' : undefined}
                        onClick={() => void handleRun(rt)}
                      >
                        {runningId === rt.id ? '运行中…' : '立即运行'}
                      </button>
                      <button type="button" className="wb-btn-ghost" onClick={() => openEdit(rt)}>
                        编辑
                      </button>
                      <button
                        type="button"
                        className="wb-btn-ghost"
                        onClick={() => setExpandedId(expanded ? null : rt.id)}
                      >
                        {expanded ? '收起记录' : `运行记录（${runs.length}）`}
                      </button>
                      <button
                        type="button"
                        className={deleteConfirmId === rt.id ? 'wb-btn-accent' : 'wb-btn-ghost'}
                        onClick={() => void handleDelete(rt)}
                        onBlur={() => setDeleteConfirmId((cur) => (cur === rt.id ? null : cur))}
                      >
                        {deleteConfirmId === rt.id ? '确认删除' : '删除'}
                      </button>
                    </div>

                    {expanded && (
                      <div className="rt-history">
                        {runs.length === 0 ? (
                          <div className="rt-history-empty">还没有运行记录。</div>
                        ) : (
                          runs.map((run) => <RunRow key={run.id} run={run} />)
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
