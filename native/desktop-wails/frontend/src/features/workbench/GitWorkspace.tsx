/** Git 变更与工作树工作区：支持分支切换、快进合并、新建工作树、暂存、生成提交说明与提交。 */

import { useCallback, useEffect, useState } from 'react';
import { engineCall } from '../../bridge';
import type { ProjectRecord } from '../../types';
import { IconBranch, IconRefresh } from '../../components/Icons';
import '../../components/gitPanel.css';

/** 后端返回的仓库当前分支、变更列表与差异视图；notRepository 表示项目尚未初始化 Git。 */
interface View {
  branch: string;
  branches: string[];
  changes: Array<{ path: string; status: string }>;
  diff: string;
  suggestion?: string;
  notRepository?: boolean;
}

const NOT_REPOSITORY_VIEW: View = {
  branch: '',
  branches: [],
  changes: [],
  diff: '',
  notRepository: true,
};

/** 兼容旧版引擎：底层 fatal 属于「项目不是 Git 仓库」时转为引导态而不是红色报错。 */
const looksLikeNotRepository = (value: unknown) => /not a git repository/i.test(String(value));

interface GitWorkspaceProps {
  project: ProjectRecord;
  onWorktree: (project: ProjectRecord) => void;
  embedded?: boolean;
  onClose?: () => void;
}

/** Git 操作内容区，既可嵌入右侧工作台，也可作为顶栏弹窗打开。 */
export function GitWorkspace({ project, onWorktree, embedded = false, onClose }: GitWorkspaceProps) {
  const [view, setView] = useState<View>();
  const [branch, setBranch] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // 调用引擎 git.workspace 接口执行各类 Git 操作并同步视图状态
  const run = useCallback(
    async (action: string, params: Record<string, string> = {}) => {
      setBusy(true);
      setError('');
      const input = { action, projectId: project.id, ...params };
      try {
        if (action === 'worktree') {
          const created = await engineCall<ProjectRecord>('git.workspace', input);
          onWorktree(created);
          if (!embedded) onClose?.();
          return;
        }
        const result = await engineCall<View>('git.workspace', input);
        setView(result);
        if (action === 'suggest') setMessage(result.suggestion || '');
        if (action === 'commit') setMessage('');
      } catch (e) {
        if (looksLikeNotRepository(e)) {
          if (action === 'status') {
            setView(NOT_REPOSITORY_VIEW);
            setError('');
          } else {
            setError('当前项目还没有初始化 Git 仓库，请先点击「初始化 Git 仓库」。');
          }
        } else {
          setError(String(e));
        }
      } finally {
        setBusy(false);
      }
    },
    [project.id, onWorktree, embedded, onClose],
  );

  useEffect(() => {
    void run('status');
    // 切换项目时重置表单与差异视图并拉取最新状态
    setBranch('');
    setMessage('');
    setView(undefined);
  }, [run]);

  const staged = view?.changes.some((c) => ![' ', '?'].includes(c.status[0]));
  const notRepository = Boolean(view?.notRepository);
  const branchLabel = notRepository ? '未初始化' : view?.branch || 'HEAD';

  const body = (
    <>
      {error && (
        <p className="git-error" role="alert">
          {error}
        </p>
      )}
      {!view && !error ? (
        <div className="git-empty is-loading" role="status">
          <small>正在读取仓库状态…</small>
        </div>
      ) : notRepository ? (
        <div className="git-empty">
          <span className="git-empty-icon">
            <IconBranch className="ico" />
          </span>
          <strong>当前项目还不是 Git 仓库</strong>
          <p>初始化后即可管理分支、暂存与提交，并用独立 Worktree 隔离多 Bot 协作改动；不会改动现有文件。</p>
          <div className="git-empty-actions">
            <button type="button" className="btn-primary sm" disabled={busy} onClick={() => void run('init')}>
              {busy ? '初始化中…' : '初始化 Git 仓库'}
            </button>
            <button type="button" className="btn-outline sm" disabled={busy} onClick={() => void run('status')}>
              重新检查
            </button>
          </div>
        </div>
      ) : (
        <>
      <fieldset disabled={busy} className="git-controls">
        <div>
          <input
            value={branch}
            list="git-branches"
            placeholder="选择或输入新分支名"
            onChange={(e) => setBranch(e.target.value)}
          />
          <datalist id="git-branches">
            {view?.branches?.map((b) => (
              <option key={b}>{b}</option>
            ))}
          </datalist>
          <button className="btn-outline sm" disabled={!branch} onClick={() => run('switch', { branch })}>
            切换
          </button>
          <button
            className="btn-outline sm"
            disabled={!branch}
            onClick={() => run('merge', { branch })}
            title="只允许快进合并到当前分支"
          >
            快进合并
          </button>
          <button
            className="btn-outline sm"
            disabled={!branch}
            onClick={() => run('worktree', { branch })}
            title="从当前提交创建新分支、独立目录和聊天"
          >
            新建工作树
          </button>
        </div>
        <div>
          <input placeholder="提交说明" value={message} onChange={(e) => setMessage(e.target.value)} />
          <button
            className="btn-outline sm"
            disabled={!staged}
            onClick={() => run('suggest')}
            title="将暂存差异交给模型撰写提交说明"
          >
            生成说明
          </button>
          <button
            className="btn-primary sm"
            disabled={!staged || !message.trim()}
            onClick={() => run('commit', { message })}
          >
            提交已暂存
          </button>
        </div>
        <div className="git-files">
          {view?.changes.map(({ path, status }) => (
            <div key={path}>
              <code>{status}</code>
              <span title={path}>{path}</span>
              {status[1] !== ' ' && (
                <button className="btn-ghost sm" onClick={() => run('stage', { path })}>
                  暂存
                </button>
              )}
              {![' ', '?'].includes(status[0]) && (
                <button className="btn-ghost sm" onClick={() => run('unstage', { path })}>
                  取消暂存
                </button>
              )}
            </div>
          ))}
          {view && !view.changes.length && <small>工作区干净</small>}
        </div>
      </fieldset>
      {busy && <small>处理中…</small>}
      <pre>{view?.diff}</pre>
        </>
      )}
    </>
  );

  if (embedded) {
    return (
      <section className="workbench-panel git-workspace-panel" aria-label="Git 变更">
        <header className="workbench-panel-head">
          <div className="workbench-panel-title">
            <IconBranch className="ico sm" />
            <strong>Git</strong>
            <small title={project.path}>
              {project.name} / {branchLabel}
            </small>
          </div>
          <div className="workbench-panel-actions">
            <button
              type="button"
              className="icon-btn sm"
              title="刷新 Git 状态"
              disabled={busy}
              onClick={() => void run('status')}
            >
              <IconRefresh className="ico sm" />
            </button>
          </div>
        </header>
        <div className="git-workspace">{body}</div>
      </section>
    );
  }

  return (
    <section
      className="settings-modal git-panel"
      role="dialog"
      aria-label="Git 变更"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <header className="settings-header">
        <strong>
          Git · {project.name} / {branchLabel}
        </strong>
        <div>
          <button className="btn-ghost sm" disabled={busy} onClick={() => void run('status')}>
            刷新
          </button>
          <button className="btn-ghost sm" onClick={() => onClose?.()}>
            关闭
          </button>
        </div>
      </header>
      {body}
    </section>
  );
}
