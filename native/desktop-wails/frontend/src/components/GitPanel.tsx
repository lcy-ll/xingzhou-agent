/** 顶栏 Git 变更与工作树管理弹窗，支持分支切换、快进合并、新建工作树、暂存与生成提交说明。 */

import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { engineCall } from '../bridge';
import type { ProjectRecord } from '../types';
import './gitPanel.css';

/** 后端返回的仓库当前分支、变更列表与差异视图。 */
interface View {
  branch: string;
  branches: string[];
  changes: Array<{ path: string; status: string }>;
  diff: string;
  suggestion?: string;
}

/** Git 面板组件属性。 */
interface Props {
  project: ProjectRecord;
  onWorktree: (project: ProjectRecord) => void;
}

/** 顶栏 Git 入口按钮及其 Portal 弹出的仓库操作面板。 */
export function GitPanel({ project, onWorktree }: Props) {
  const [open, setOpen] = useState(false);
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
          setOpen(false);
          onWorktree(created);
          return;
        }
        const result = await engineCall<View>('git.workspace', input);
        setView(result);
        if (action === 'suggest') setMessage(result.suggestion || '');
        if (action === 'commit') setMessage('');
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    },
    [project.id, onWorktree],
  );
  useEffect(() => {
    if (!open) return;
    void run('status');
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [open, run]);

  const staged = view?.changes.some((c) => ![' ', '?'].includes(c.status[0]));
  return (
    <>
      <button className="btn-ghost sm" onClick={() => setOpen(true)} title="Git 变更与工作树">
        Git
      </button>
      {open &&
        createPortal(
          <div className="modal-backdrop" onMouseDown={() => setOpen(false)}>
            <section
              className="settings-modal git-panel"
              role="dialog"
              aria-label="Git 变更"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <header className="settings-header">
                <strong>
                  Git · {project.name} / {view?.branch || 'HEAD'}
                </strong>
                <div>
                  <button className="btn-ghost sm" disabled={busy} onClick={() => run('status')}>
                    刷新
                  </button>
                  <button className="btn-ghost sm" onClick={() => setOpen(false)}>
                    关闭
                  </button>
                </div>
              </header>
              {error && (
                <p className="git-error" role="alert">
                  {error}
                </p>
              )}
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
            </section>
          </div>,
          document.body,
        )}
    </>
  );
}
