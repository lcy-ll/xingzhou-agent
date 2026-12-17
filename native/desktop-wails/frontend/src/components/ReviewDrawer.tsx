/** 右侧代码审查抽屉，展示文件改动、来源、撤销和命令输出。 */

import { useEffect, useState } from 'react';
import { handleTitlebarDoubleClick, openExternalUrl } from '../bridge';
import { fileChangeCounts, formatOutputPath } from '../format';
import type { TaskResult } from '../types';
import { ChangeCount } from './ChangeSummary';
import { DiffViewer } from './DiffViewer';
import {
  IconClose,
  IconEdit,
  IconExternal,
  IconFile,
  IconFolder,
  IconLink,
  IconTerminal,
  IconUndo,
} from './Icons';

/** 代码审查抽屉标签页类型。 */
type ReviewTab = 'diff' | 'commands';

/** 代码审查抽屉属性。 */
interface ReviewDrawerProps {
  result: TaskResult | null;
  focus: { path: string } | null;
  onClose: () => void;
  onUndo: (taskId: string, path?: string) => void;
  onComment: (text: string) => void;
  onOpenLocal: (taskId: string, relPath: string) => void;
  onRevealFinder: (taskId: string, relPath: string) => void;
  onBrowse?: () => void;
  onEdit?: (taskId: string, relPath: string) => void;
}

/** 右侧代码审查抽屉，支持按文件查看差异、行内批注、撤销改动、网页来源及命令执行日志。 */
export function ReviewDrawer({
  result,
  focus,
  onClose,
  onComment,
  onUndo,
  onOpenLocal,
  onRevealFinder,
  onBrowse,
  onEdit,
}: ReviewDrawerProps) {
  const [tab, setTab] = useState<ReviewTab>('diff');
  const [selectedPath, setSelectedPath] = useState<string | null>(focus?.path || null);

  useEffect(() => {
    if (focus) setTab('diff');
    setSelectedPath(focus?.path || null);
  }, [focus, result?.taskId]);

  const files = result?.files || [];
  const commands = result?.commands || [];
  const sources = result?.sources || [];
  const activeFile = files.find((f) => f.path === selectedPath) || files[0] || null;

  return (
    <aside className="review-drawer">
      <div className="review-head wails-drag" onDoubleClick={handleTitlebarDoubleClick}>
        <strong className="wails-no-drag">代码审查</strong>
        <div className="review-head-actions wails-no-drag">
          {onBrowse && (
            <button type="button" className="btn-ghost sm" onClick={onBrowse} title="打开工作区文件">
              <IconFolder className="ico sm" />
              <span>打开文件</span>
            </button>
          )}
          {result?.undo === 'available' && (
            <button type="button" className="btn-outline sm" onClick={() => onUndo(result.taskId)}>
              <IconUndo />
              <span>撤销改动</span>
            </button>
          )}
          <button type="button" className="icon-btn" onClick={onClose} title="关闭代码审查">
            <IconClose />
          </button>
        </div>
      </div>

      <div className="review-tabs">
        <button type="button" className={tab === 'diff' ? 'active' : ''} onClick={() => setTab('diff')}>
          <IconFile className="ico sm" />
          <span>改动</span>
          {files.length > 0 && <em className="tab-badge">{files.length}</em>}
        </button>
        <button type="button" className={tab === 'commands' ? 'active' : ''} onClick={() => setTab('commands')}>
          <IconTerminal className="ico sm" />
          <span>命令</span>
          {commands.length > 0 && <em className="tab-badge">{commands.length}</em>}
        </button>
      </div>

      <div className="review-body">
        {tab === 'diff' && (
          <>
            {result?.undo === 'undone' && <div className="review-status-banner">该任务的文件改动已撤销。</div>}

            {files.length === 0 && sources.length === 0 ? (
              <div className="review-empty">当前对话还没有文件改动或网页来源。</div>
            ) : (
              <>
                {files.length > 0 && (
                  <>
                    <label className="review-file-picker">
                      <span>{files.length} 个文件</span>
                      <select
                        aria-label="选择要查看的变更文件"
                        value={activeFile?.path}
                        onChange={(e) => setSelectedPath(e.target.value)}
                      >
                        {files.map((f) => <option key={f.path} value={f.path}>{formatOutputPath(f.path)}</option>)}
                      </select>
                    </label>

                    {activeFile && result && (
                      <>
                        <div className="review-file-heading">
                          <span title={activeFile.absolutePath || activeFile.path}>{formatOutputPath(activeFile.path)}</span>
                          <ChangeCount {...fileChangeCounts(activeFile)} />
                        </div>
                        <div className="review-file-actions">
                          {activeFile.undone ? <span>已撤销</span> : result?.undo === 'available' &&
                            <button className="btn-outline sm" onClick={() => onUndo(result.taskId,activeFile.path)}>撤销此文件</button>}
                          {onEdit && (
                            <button
                              type="button"
                              className="btn-outline sm"
                              onClick={() => onEdit(result.taskId, activeFile.path)}
                            >
                              <IconEdit className="ico sm" />
                              <span>编辑文件</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn-outline sm"
                            onClick={() => onOpenLocal(result.taskId, activeFile.path)}
                          >
                            <IconExternal className="ico sm" />
                            <span>本地打开</span>
                          </button>
                          <button
                            type="button"
                            className="btn-ghost sm"
                            onClick={() => onRevealFinder(result.taskId, activeFile.path)}
                          >
                            <IconFolder className="ico sm" />
                            <span>在 Finder 中显示</span>
                          </button>
                        </div>

                        <DiffViewer key={activeFile.path} diff={activeFile.diff} onComment={(line, note) =>
                          onComment('仅修改 ' + activeFile.path + ' 中以下位置，保留其他改动。\n' + line + '\n' + note)} />
                      </>
                    )}
                  </>
                )}

                {sources.length > 0 && (
                  <div className="review-section">
                    <div className="review-section-title">网页来源（{sources.length}）</div>
                    <div className="review-sources">
                      {sources.map((src) => (
                        <button
                          key={src.url}
                          type="button"
                          className="chip-source full"
                          onClick={() => void openExternalUrl(src.url)}
                        >
                          <IconLink />
                          <span>{src.title || src.url}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </>
        )}

        {tab === 'commands' && (
          <>
            {commands.length === 0 ? (
              <div className="review-empty">本轮任务未执行任何本地命令。</div>
            ) : (
              <div className="command-list">
                {commands.map((cmd, idx) => (
                  <div key={idx} className="command-card">
                    <div className="command-card-head">
                      <code>{[cmd.command, ...(cmd.args ?? [])].join(' ')}</code>
                      <span className={cmd.exitCode === 0 && !cmd.timedOut && !cmd.cancelled ? 'ok' : 'err'}>
                        {cmd.timedOut ? '超时' : cmd.cancelled ? '已取消' : `退出码 ${cmd.exitCode}`}
                        {cmd.durationMs ? ` · ${cmd.durationMs}ms` : ''}
                      </span>
                    </div>
                    {cmd.purpose && <div className="command-purpose">{cmd.purpose}</div>}
                    {(cmd.stdout || cmd.stderr) && (
                      <pre className="command-output">
                        {[cmd.stdout, cmd.stderr].filter(Boolean).join('\n')}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            )}
          </>
        )}

      </div>
    </aside>
  );
}
