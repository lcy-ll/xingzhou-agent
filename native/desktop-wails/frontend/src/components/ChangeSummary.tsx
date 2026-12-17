/** 任务本轮文件变更汇总卡片，展示增删行数、文件列表及撤销/查看入口。 */

import { useMemo, type MouseEvent } from 'react';
import { fileChangeCounts, formatOutputPath } from '../format';
import type { TaskResult } from '../types';
import { IconExternal, IconFile, IconReview, IconUndo } from './Icons';

/** 渲染新增与删除行数的差异计数徽章。 */
export function ChangeCount({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="diff-stat" aria-label={`新增 ${added} 行，删除 ${removed} 行`}>
      <em className="add">+{added}</em> <em className="del">−{removed}</em>
    </span>
  );
}

/** 变更汇总卡片属性。 */
interface ChangeSummaryProps {
  result: TaskResult;
  onReview: (taskId: string, path: string) => void;
  onOpenFile: (taskId: string, path: string) => void;
  onFileMenu: (event: MouseEvent, taskId: string, path: string) => void;
  onUndo: (taskId: string) => void;
}

// 支持通过系统默认应用直接打开的常见非代码产物后缀
const directOpenExtension = /\.(html?|svg|pdf|docx?|xlsx?|pptx?|png|jpe?g|webp|gif)$/i;

/** 展示单轮任务修改文件列表、总行数统计及撤销/查看操作的汇总卡片。 */
export function ChangeSummary({ result, onReview, onOpenFile, onFileMenu, onUndo }: ChangeSummaryProps) {
  const rows = useMemo(() => result.files.map((file) => ({
    file, counts: fileChangeCounts(file),
  })), [result.files]);
  const totals = rows.reduce((sum, row) => ({
    added: sum.added + row.counts.added, removed: sum.removed + row.counts.removed,
  }), { added: 0, removed: 0 });
  return (
    <section className="change-summary" aria-label="本轮文件变更">
      <div className="change-summary-head">
        <span className="change-summary-icon"><IconReview /></span>
        <div className="change-summary-title">
          <strong>变更 {rows.length} 个文件</strong>
          <ChangeCount {...totals} />
        </div>
        <div className="change-summary-actions">
          {result.undo === 'available' && (
            <button type="button" className="btn-ghost sm" onClick={() => onUndo(result.taskId)}>
              <IconUndo className="ico sm" />撤销本轮
            </button>
          )}
          {result.undo === 'undone' && <span className="chip-undone">已撤销</span>}
          <button type="button" className="btn-outline sm" onClick={() => onReview(result.taskId, rows[0].file.path)}>
            查看变更
          </button>
        </div>
      </div>
      <ul className="change-summary-files">
        {rows.map(({ file, counts }) => {
          const path = formatOutputPath(file.path);
          const slash = path.lastIndexOf('/') + 1;
          return (
            <li key={file.path} className="change-summary-row">
              <button
                type="button"
                className="change-summary-file"
                title={file.absolutePath || file.path}
                onClick={() => onReview(result.taskId, file.path)}
                onContextMenu={(e) => onFileMenu(e, result.taskId, file.path)}
              >
                <IconFile className="ico sm" />
                <span className="change-summary-path">
                  <span>{path.slice(0, slash)}</span><strong>{path.slice(slash)}</strong>
                </span>
                <ChangeCount {...counts} />
              </button>
              {directOpenExtension.test(file.path) && (
                <button
                  type="button"
                  className="btn-ghost sm change-summary-open"
                  title={`本地打开 ${file.absolutePath || file.path}`}
                  aria-label={`本地打开 ${path}`}
                  onClick={() => onOpenFile(result.taskId, file.path)}
                >
                  <IconExternal className="ico sm" />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
