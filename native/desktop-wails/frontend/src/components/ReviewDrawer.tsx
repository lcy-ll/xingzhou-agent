/** 右侧代码审查抽屉：改动（差异/本地打开/Finder/撤销/来源）、命令（执行输出）、日志（实时事件流）三标签页。 */

import { useEffect, useState } from 'react';
import { openExternalUrl } from '../bridge';
import type { TaskLogEntry, TaskResult } from '../types';
import {
  IconClose,
  IconExternal,
  IconFile,
  IconFolder,
  IconLink,
  IconLog,
  IconTerminal,
  IconUndo,
} from './Icons';

type ReviewTab = 'diff' | 'commands' | 'logs';

interface ReviewDrawerProps {
  result: TaskResult | null;
  logs: TaskLogEntry[];
  focusPath: string | null;
  onClose: () => void;
  onUndo: (taskId: string) => void;
  onOpenLocal: (taskId: string, relPath: string) => void;
  onRevealFinder: (taskId: string, relPath: string) => void;
}

function formatLogTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

export function ReviewDrawer({
  result,
  logs,
  focusPath,
  onClose,
  onUndo,
  onOpenLocal,
  onRevealFinder,
}: ReviewDrawerProps) {
  const [tab, setTab] = useState<ReviewTab>('diff');
  const [selectedPath, setSelectedPath] = useState<string | null>(focusPath);

  useEffect(() => {
    if (focusPath) {
      setTab('diff');
    }
  }, [focusPath]);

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

  const files = result?.files || [];
  const commands = result?.commands || [];
  const sources = result?.sources || [];
  const activeFile = files.find((f) => f.path === selectedPath) || files[0] || null;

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

      {/* 三标签切换栏 */}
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
        <button type="button" className={tab === 'logs' ? 'active' : ''} onClick={() => setTab('logs')}>
          <IconLog className="ico sm" />
          <span>日志</span>
          {logs.length > 0 && <em className="tab-badge">{logs.length}</em>}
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
                    <div className="review-file-tabs">
                      {files.map((f) => (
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

                    {activeFile && result && (
                      <>
                        <div className="review-file-actions">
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
                      <code>{cmd.command}</code>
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

        {tab === 'logs' && (
          <>
            {logs.length === 0 ? (
              <div className="review-empty">暂无任务事件日志，发起一轮任务后将实时记录每步执行事件。</div>
            ) : (
              <div className="log-list">
                {logs.map((entry) => (
                  <div key={entry.seq} className="log-row">
                    <span className="log-seq">#{entry.seq}</span>
                    <span className="log-time">{formatLogTime(entry.at)}</span>
                    <span className="log-summary">{entry.summary}</span>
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
