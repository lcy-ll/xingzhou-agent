/** 右侧代码审查抽屉：文件差异红绿行高亮、本地打开/Finder 定位、撤销改动、命令输出与来源链接。 */

import { useEffect, useState } from 'react';
import { openExternalUrl } from '../bridge';
import type { TaskResult } from '../types';
import { IconClose, IconFolder, IconLink, IconUndo } from './Icons';

interface ReviewDrawerProps {
  result: TaskResult | null;
  focusPath: string | null;
  onClose: () => void;
  onUndo: (taskId: string) => void;
  onOpenLocal: (taskId: string, relPath: string) => void;
  onRevealFinder: (taskId: string, relPath: string) => void;
}

export function ReviewDrawer({
  result,
  focusPath,
  onClose,
  onUndo,
  onOpenLocal,
  onRevealFinder,
}: ReviewDrawerProps) {
  const [selectedPath, setSelectedPath] = useState<string | null>(focusPath);

  useEffect(() => {
    if (!result || result.files.length === 0) {
      setSelectedPath(null);
      return;
    }
    if (focusPath && result.files.some((f) => f.path === focusPath)) {
      setSelectedPath(focusPath);
    } else if (!selectedPath || !result.files.some((f) => f.path === selectedPath)) {
      setSelectedPath(result.files[0].path);
    }
  }, [focusPath, result, selectedPath]);

  const activeFile = result?.files.find((f) => f.path === selectedPath) || result?.files[0] || null;
  const commands = result?.commands || [];

  return (
    <aside className="review-drawer">
      <div className="review-head wails-drag">
        <strong className="wails-no-drag">代码审查</strong>
        <div className="review-head-actions wails-no-drag">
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

      <div className="review-body">
        {!result ? (
          <div className="review-empty">当前对话还没有文件改动、命令输出或搜索来源。</div>
        ) : (
          <>
            {result.undo === 'undone' && <div className="review-status-banner">该任务的文件改动已撤销。</div>}

            {result.files.length > 0 && (
              <>
                <div className="review-file-tabs">
                  {result.files.map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      className={`file-tab ${activeFile?.path === f.path ? 'active' : ''}`}
                      onClick={() => setSelectedPath(f.path)}
                    >
                      {f.path}
                    </button>
                  ))}
                </div>

                {activeFile && (
                  <>
                    <div className="review-file-actions">
                      <button
                        type="button"
                        className="btn-outline sm"
                        onClick={() => onOpenLocal(result.taskId, activeFile.path)}
                      >
                        <IconLink />
                        <span>本地打开</span>
                      </button>
                      <button
                        type="button"
                        className="btn-ghost sm"
                        onClick={() => onRevealFinder(result.taskId, activeFile.path)}
                      >
                        <IconFolder />
                        <span>在 Finder 中显示</span>
                      </button>
                    </div>

                    <div className="diff-viewer">
                      {(activeFile.diff || '（无差异内容）').split('\n').map((line, idx) => {
                        let cls = 'diff-line';
                        if (line.startsWith('@@')) cls += ' hunk';
                        else if (line.startsWith('+++') || line.startsWith('---')) cls += ' meta';
                        else if (line.startsWith('+')) cls += ' add';
                        else if (line.startsWith('-')) cls += ' del';
                        return (
                          <div key={idx} className={cls}>
                            {line || ' '}
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}
              </>
            )}

            {commands.length > 0 && (
              <div className="review-section">
                <div className="review-section-title">命令输出（{commands.length}）</div>
                <div className="command-list">
                  {commands.map((cmd, idx) => (
                    <div key={idx} className="command-card">
                      <div className="command-card-head">
                        <code>{cmd.command}</code>
                        <span className={cmd.exitCode === 0 && !cmd.timedOut && !cmd.cancelled ? 'ok' : 'err'}>
                          {cmd.timedOut ? '超时' : cmd.cancelled ? '已取消' : `退出码 ${cmd.exitCode}`}
                        </span>
                      </div>
                      {(cmd.stdout || cmd.stderr) && (
                        <pre className="command-output">
                          {[cmd.stdout, cmd.stderr].filter(Boolean).join('\n')}
                        </pre>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {result.sources.length > 0 && (
              <div className="review-section">
                <div className="review-section-title">网页来源</div>
                <div className="review-sources">
                  {result.sources.map((src) => (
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
      </div>
    </aside>
  );
}
