/** 新建 Bot 独立弹窗，可选择是否绑定项目、填写名称、船员头像与模型并打开新 Bot 会话；不绑定项目时仅用于聊天。 */

import { useEffect, useState, type FormEvent } from 'react';
import { IconBot, IconClose } from '../../components/Icons';
import { setBotAvatarId, type CrewAvatarId } from '../crew-avatars/crewAvatars';
import { CrewAvatarInlinePicker } from '../crew-avatars/CrewAvatarPicker';
import type { ChatRecord, ModelInfo, ProjectRecord } from '../../types';
import { BotModelFields } from './BotModelFields';
import './projectBots.css';

/** 新建 Bot 弹窗属性。 */
interface Props {
  projects: ProjectRecord[];
  models: ModelInfo[];
  defaultProjectId?: string | null;
  defaultModelId?: string | null;
  createBot: (input: { projectId: string; modelId: string; name: string }) => Promise<ChatRecord>;
  openBot: (chatId: string) => void;
  openSettings: () => void;
  addProject: () => void;
  close: () => void;
}

/** 侧栏左上角「新建 Bot」入口：选好项目（或选择不绑定项目仅聊天）、名称、船员头像与模型后一步创建并打开会话。 */
export function NewBotDialog({
  projects, models, defaultProjectId, defaultModelId, createBot, openBot, openSettings, addProject, close,
}: Props) {
  const initialProject = projects.some((project) => project.id === defaultProjectId) ? defaultProjectId || '' : '';
  const initialModel = defaultModelId && models.some((model) => model.id === defaultModelId && !model.cliEngineId)
    ? defaultModelId
    : '';
  const [projectId, setProjectId] = useState(initialProject);
  const [name, setName] = useState('新 Bot');
  const [avatarId, setAvatarId] = useState<CrewAvatarId>('captain');
  const [modelId, setModelId] = useState(initialModel);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (projectId && !projects.some((project) => project.id === projectId)) setProjectId('');
  }, [projects, projectId]);

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) close();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [busy, close]);

  // 提交表单创建 Bot 会话、保存船员头像并在成功后立即跳转打开
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !modelId) return;
    setBusy(true);
    setError('');
    try {
      const bot = await createBot({ projectId, name: name.trim() || '新 Bot', modelId });
      setBotAvatarId(bot.id, avatarId);
      openBot(bot.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  const project = projects.find((item) => item.id === projectId);

  return (
    <div className="modal-backdrop" onMouseDown={() => { if (!busy) close(); }}>
      <form
        className="new-bot-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="新建 Bot"
        onMouseDown={(event) => event.stopPropagation()}
        onSubmit={submit}
      >
        <header className="bots-modal-head">
          <div className="bots-head-title">
            <span className="bots-header-icon" aria-hidden="true">
              <IconBot className="ico" />
            </span>
            <div>
              <h2>新建 Bot</h2>
              <small>可绑定项目一起做开发协作，也可不绑定项目只用来聊天</small>
            </div>
          </div>
          <button type="button" className="icon-btn" disabled={busy} onClick={close} title="关闭" aria-label="关闭">
            <IconClose />
          </button>
        </header>
        <div className="new-bot-dialog-body">
          <div className="bot-new">
            <label>所属项目（可选）
              <select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
                <option value="">不绑定项目（纯聊天）</option>
                {projects.map((item) => (
                  <option key={item.id} value={item.id}>{item.name}</option>
                ))}
              </select>
            </label>
            <label>名称
              <input
                autoFocus
                value={name}
                maxLength={80}
                placeholder="例如 代码审查"
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <div className="bot-avatar-field">
              <span>船员头像</span>
              <CrewAvatarInlinePicker value={avatarId} onChange={setAvatarId} />
            </div>
            <BotModelFields
              projectId={projectId}
              models={models}
              modelId={modelId}
              selectModel={setModelId}
              openSettings={openSettings}
            />
            {projects.length === 0 && (
              <small className="bot-new-noproject-hint">
                还没有本地项目。现在创建的是纯聊天 Bot，之后可在指挥台或设置里添加项目文件夹。
                <button type="button" className="btn-ghost sm" onClick={addProject}>添加项目文件夹…</button>
              </small>
            )}
          </div>
          {error && <p className="bot-error" role="alert">{error}</p>}
          <div className="project-bots-row bot-command-foot">
            <small title={project?.path}>
              {project
                ? `创建后显示在「${project.name}」下并展示所选船员头像`
                : '不绑定项目，显示在「最近会话」，仅用于聊天'}
            </small>
            <button
              type="submit"
              className="btn-primary"
              disabled={busy || !modelId || !name.trim()}
            >
              {busy ? '正在创建…' : '创建并打开'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
