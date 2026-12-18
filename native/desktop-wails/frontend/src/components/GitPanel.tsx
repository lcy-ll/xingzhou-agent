/** 顶栏 Git 变更与工作树管理弹窗，内容复用 GitWorkspace。 */

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ProjectRecord } from '../types';
import { GitWorkspace } from '../features/workbench/GitWorkspace';
import './gitPanel.css';

/** Git 面板组件属性。 */
interface Props {
  project: ProjectRecord;
  onWorktree: (project: ProjectRecord) => void;
}

/** 顶栏 Git 入口按钮及其 Portal 弹出的仓库操作面板。 */
export function GitPanel({ project, onWorktree }: Props) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [open]);

  return (
    <>
      <button className="btn-ghost sm" onClick={() => setOpen(true)} title="Git 变更与工作树">
        Git
      </button>
      {open &&
        createPortal(
          <div className="modal-backdrop" onMouseDown={() => setOpen(false)}>
            <GitWorkspace project={project} onWorktree={onWorktree} onClose={() => setOpen(false)} />
          </div>,
          document.body,
        )}
    </>
  );
}
