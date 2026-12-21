/** Bot 引擎与模型选择表单字段，支持切换行舟 API 模型或配置/检测本地 CLI 引擎。 */

import { useEffect, useMemo, useState } from 'react';
import { engineCall } from '../../bridge';
import type { ModelInfo } from '../../types';

/** 本地 CLI 引擎协议类型。 */
type CLIKind = 'codex' | 'pi' | 'acp';

/** 本地 CLI 引擎配置及其探测到的可用模型列表。 */
interface CLIEngine {
  id: string;
  kind: CLIKind;
  name: string;
  executable: string;
  args?: string[];
  models?: { id: string; name: string }[];
}

const defaults: Record<CLIKind, Omit<CLIEngine, 'id'>> = {
  codex: { kind: 'codex', name: 'Codex CLI', executable: 'codex' },
  pi: { kind: 'pi', name: 'Pi CLI', executable: 'pi' },
  acp: { kind: 'acp', name: 'OpenCode', executable: 'opencode', args: ['acp'] },
};

/** Bot 模型与引擎选择字段属性。 */
interface Props {
  projectId: string;
  models: ModelInfo[];
  modelId: string;
  selectModel: (id: string) => void;
  openSettings: () => void;
  onCLIChanged?: () => void;
}

/** 渲染 Bot 的引擎/模型选择器及内嵌的本地 CLI 增删改配置区。 */
export function BotModelFields({ projectId, models, modelId, selectModel, openSettings, onCLIChanged }: Props) {
  const [engineId, setEngineId] = useState('');
  const [engines, setEngines] = useState<CLIEngine[]>([]);
  const [detected, setDetected] = useState<CLIEngine[]>([]);
  const [editing, setEditing] = useState('');
  const [draft, setDraft] = useState(() => ({ ...defaults.codex, argsText: '' }));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const cli = engines.find((engine) => engine.id === engineId);
  const choices = useMemo(() => {
    if (editing) return [];
    if (!engineId) return models.filter((model) => !model.cliEngineId);
    return (cli?.models || []).map((model) => ({ ...model, id: `cli:${engineId}:${model.id}` }));
  }, [cli, editing, engineId, models]);

  useEffect(() => {
    let mounted = true;
    void engineCall<{ engines: CLIEngine[]; detected: CLIEngine[] }>('cli.list').then((result) => {
      if (!mounted || !result) return;
      setEngines(result.engines || []);
      setDetected(result.detected || []);
    }).catch(() => {});
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    if (!choices.some((model) => model.id === modelId)) selectModel(choices[0]?.id || '');
  }, [choices, modelId, selectModel]);

  // 进入新增或编辑指定 CLI 引擎的表单态并回填默认参数
  function edit(id: string) {
    setError('');
    setEditing(id);
    setEngineId(id);
    const info = engines.find((engine) => engine.id === id) || detected.find((engine) => engine.kind === 'codex' && engine.executable) || defaults.codex;
    setDraft({ ...info, argsText: info.args?.join('\n') || '' });
  }

  // 检测并保存本地 CLI 引擎配置，完成后刷新可用模型列表
  async function saveCLI() {
    setLoading(true);
    setError('');
    try {
      const saved = await engineCall<CLIEngine>('cli.save', {
        projectId,
        engine: {
          id: editing === 'new' ? crypto.randomUUID() : editing,
          name: draft.name.trim(),
          kind: draft.kind,
          executable: draft.executable.trim(),
          args: draft.argsText.split('\n').map((arg) => arg.trim()).filter(Boolean),
        },
      });
      setEngines((current) => current.some((engine) => engine.id === saved.id)
        ? current.map((engine) => engine.id === saved.id ? saved : engine)
        : [...current, saved]);
      setEngineId(saved.id);
      setEditing('');
      onCLIChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  // 移除指定本地 CLI 引擎并切回默认行舟 API
  async function removeCLI(id: string) {
    setLoading(true);
    setError('');
    try {
      const remaining = await engineCall<CLIEngine[]>('cli.remove', { id });
      setEngines(remaining || []);
      setEngineId('');
      setEditing('');
      onCLIChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <label>引擎
        <select value={engineId} disabled={loading} onChange={(event) => {
          if (event.target.value === 'new') edit('new');
          else {
            setEngineId(event.target.value);
            setEditing('');
            setError('');
          }
        }}>
          <option value="">行舟 API</option>
          {engines.map((engine) => <option key={engine.id} value={engine.id}>{engine.name}</option>)}
          <option value="new">添加本地 CLI…</option>
        </select>
      </label>
      {editing ? (
        <fieldset className="bot-cli-settings" disabled={loading}>
          <legend>本地 CLI</legend>
          <label>协议
            <select value={draft.kind} onChange={(event) => {
              const kind = event.target.value as CLIKind;
              const info = detected.find((engine) => engine.kind === kind && engine.executable) || defaults[kind];
              setDraft({ ...info, argsText: info.args?.join('\n') || '' });
            }}>
              <option value="codex">Codex App Server</option>
              <option value="pi">Pi RPC</option>
              <option value="acp">ACP（如 OpenCode）</option>
            </select>
          </label>
          <label>显示名称<input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label>
          <label>可执行文件<input value={draft.executable} placeholder="命令名或绝对路径" onChange={(event) => setDraft({ ...draft, executable: event.target.value })} /></label>
          <label>启动参数（每行一个）
            <textarea rows={2} value={draft.argsText} placeholder={draft.kind === 'acp' ? '例如 acp' : '可留空'} onChange={(event) => setDraft({ ...draft, argsText: event.target.value })} />
          </label>
          <small>只添加你信任的程序。检测会从当前项目启动它并读取模型列表。登录与密钥沿用 CLI 自己的配置。</small>
          <div className="bot-cli-actions">
            <button type="button" className="btn-outline sm" disabled={!draft.name.trim() || !draft.executable.trim()} onClick={() => void saveCLI()}>
              {loading ? '正在读取模型…' : '检测并保存'}
            </button>
            {editing !== 'new' && (
              <button type="button" className="btn-ghost sm danger-text" onClick={() => void removeCLI(editing)}>
                移除此 CLI
              </button>
            )}
          </div>
          {error && <p className="bot-error" role="alert">{error}</p>}
        </fieldset>
      ) : (
        <div className="project-bot-model-row">
          <label>模型
            <select value={modelId} onChange={(event) => selectModel(event.target.value)}>
              {!choices.length && <option value="">暂无已配置模型</option>}
              {choices.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
            </select>
          </label>
          <button type="button" className="btn-ghost sm" onClick={cli ? () => edit(cli.id) : openSettings}>
            {cli ? '配置 CLI / 刷新模型' : '模型设置'}
          </button>
        </div>
      )}
      {cli && !editing && <small>{cli.kind === 'codex' ? '支持只读模式，可作为指挥官或协作人员。' : '不支持只读模式，仅可用于单 Bot 会话。'}</small>}
    </>
  );
}
