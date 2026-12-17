/** 新建 Bot 独立弹窗，用于从侧栏快速选择项目、名称与模型并打开新 Bot 会话。 */

import { useEffect, useState, type FormEvent } from 'react';
import { IconBot, IconClose } from '../../components/Icons';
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

/** 侧栏左上角「新建 Bot」入口：选好项目、名称与模型后一步创建，自动加入项目并打开会话。 */
export function NewBotDialog({
  projects, models, defaultProjectId, defaultModelId, createBot, openBot, openSettings, addProject, close,
}: Props) {
  const initialProject = projects.find((project) => project.id === defaultProjectId)?.id || projects[0]?.id || '';
  const initialModel = defaultModelId && models.some((model) => model.id === defaultModelId && !model.cliEngineId)
    ? defaultModelId
    : '';
  const [projectId, setProjectId] = useState(initialProject);
  const [name, setName] = useState('新 Bot');
  const [modelId, setModelId] = useState(initialModel);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!projects.some((project) => project.id === projectId)) setProjectId(projects[0]?.id || '');
  }, [projects, projectId]);

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) close();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [busy, close]);

  // 提交表单创建 Bot 会话并在成功后立即跳转打开
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !projectId || !modelId) return;
    setBusy(true);
    setError('');
    try {
      const bot = await createBot({ projectId, name: name.trim() || '新 Bot', modelId });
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
              <small>创建后自动加入项目并打开会话</small>
            </div>
          </div>
          <button type="button" className="icon-btn" disabled={busy} onClick={close} title="关闭" aria-label="关闭">
            <IconClose />
          </button>
        </header>
        <div className="new-bot-dialog-body">
          {projects.length === 0 ? (
            <div className="new-bot-empty">
              <p>Bot 需要加入一个本地项目才能开始工作，请先添加项目文件夹。</p>
              <button type="button" className="btn-primary sm" onClick={addProject}>添加项目文件夹…</button>
            </div>
          ) : (
            <>
              <div className="bot-new">
                <label>所属项目
                  <select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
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
                <BotModelFields
                  projectId={projectId}
                  models={models}
                  modelId={modelId}
                  selectModel={setModelId}
                  openSettings={openSettings}
                />
              </div>
              {error && <p className="bot-error" role="alert">{error}</p>}
              <div className="project-bots-row bot-command-foot">
                <small title={project?.path}>创建后显示在「{project?.name}」下并标记 Bot</small>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={busy || !projectId || !modelId || !name.trim()}
                >
                  {busy ? '正在创建…' : '创建并打开'}
                </button>
              </div>
            </>
          )}
          {projects.length === 0 && error && <p className="bot-error" role="alert">{error}</p>}
        </div>
      </form>
    </div>
  );
}
