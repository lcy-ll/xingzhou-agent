/** 工作台文件树面板：按目录懒加载项目文件，点击文件打开内置编辑器或系统默认应用。 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { engineCall } from '../../bridge';
import type { ProjectDirEntry, ProjectRecord } from '../../types';
import {
  IconChevronRight,
  IconFile,
  IconFolder,
  IconFolderOpen,
  IconRefresh,
} from '../../components/Icons';

interface FileTreePanelProps {
  project: ProjectRecord | null;
  onOpenFile: (relPath: string) => void;
}

const ROOT = '';

/** 递归渲染单层目录条目，子目录展开时按需展示已加载子节点。 */
function TreeRows({
  dir,
  depth,
  cache,
  expanded,
  loading,
  selected,
  onToggleDir,
  onSelectFile,
}: {
  dir: string;
  depth: number;
  cache: Record<string, ProjectDirEntry[] | undefined>;
  expanded: Set<string>;
  loading: Record<string, boolean>;
  selected: string | null;
  onToggleDir: (dir: string) => void;
  onSelectFile: (path: string) => void;
}) {
  const entries = cache[dir];
  if (!entries) {
    if (!loading[dir]) return null;
    return (
      <div className="file-tree-hint" style={{ paddingLeft: 12 + depth * 14 }}>
        正在读取…
      </div>
    );
  }
  return (
    <>
      {entries.map((entry) => {
        const path = dir ? `${dir}/${entry.name}` : entry.name;
        const isDir = entry.kind === 'directory';
        const open = expanded.has(path);
        return (
          <div key={path}>
            <button
              type="button"
              className={`file-tree-row ${isDir ? 'is-dir' : ''} ${open ? 'is-open' : ''} ${selected === path ? 'is-selected' : ''}`}
              style={{ ['--depth' as string]: depth }}
              title={path}
              onClick={() => (isDir ? onToggleDir(path) : onSelectFile(path))}
            >
              {isDir ? (
                <IconChevronRight className="chevron" />
              ) : (
                <span className="chevron" aria-hidden="true" />
              )}
              {isDir ? (
                open ? <IconFolderOpen className="ico sm ft-icon" /> : <IconFolder className="ico sm ft-icon" />
              ) : (
                <IconFile className="ico sm ft-icon" />
              )}
              <span className="file-tree-name">{entry.name}</span>
            </button>
            {isDir && open && (
              <TreeRows
                dir={path}
                depth={depth + 1}
                cache={cache}
                expanded={expanded}
                loading={loading}
                selected={selected}
                onToggleDir={onToggleDir}
                onSelectFile={onSelectFile}
              />
            )}
          </div>
        );
      })}
    </>
  );
}

/** 项目文件树：懒加载目录、支持刷新与错误提示；未绑定项目时给出切换入口说明。 */
export function FileTreePanel({ project, onOpenFile }: FileTreePanelProps) {
  const [cache, setCache] = useState<Record<string, ProjectDirEntry[] | undefined>>({});
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const cacheRef = useRef(cache);
  cacheRef.current = cache;
  const projectId = project?.id || '';

  const loadDir = useCallback(
    async (dir: string, force = false) => {
      if (!projectId) return;
      if (!force && cacheRef.current[dir]) return;
      setLoading((prev) => ({ ...prev, [dir]: true }));
      try {
        const entries = await engineCall<ProjectDirEntry[]>('project.listFiles', { projectId, dir });
        setCache((prev) => ({ ...prev, [dir]: Array.isArray(entries) ? entries : [] }));
        setError('');
      } catch (err) {
        setError(err instanceof Error ? err.message : '读取项目目录失败');
      } finally {
        setLoading((prev) => ({ ...prev, [dir]: false }));
      }
    },
    [projectId],
  );

  useEffect(() => {
    setCache({});
    setExpanded(new Set());
    setSelected(null);
    setError('');
    if (projectId) void loadDir(ROOT, true);
  }, [projectId, loadDir, reloadToken]);

  const toggleDir = useCallback(
    (dir: string) => {
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(dir)) next.delete(dir);
        else {
          next.add(dir);
          if (!cacheRef.current[dir]) void loadDir(dir);
        }
        return next;
      });
    },
    [loadDir],
  );

  // 点击文件：记录选中并交给外层打开编辑器（无编辑器能力时由外层降级为系统打开）。
  const selectFile = useCallback(
    (path: string) => {
      setSelected(path);
      onOpenFile(path);
    },
    [onOpenFile],
  );

  const rootEntries = cache[ROOT];
  const isEmpty = rootEntries && rootEntries.length === 0;

  return (
    <section className="workbench-panel" aria-label="项目文件">
      <header className="workbench-panel-head">
        <div className="workbench-panel-title">
          <IconFolderOpen className="ico sm" />
          <strong>文件</strong>
          <small title={project?.path}>{project ? project.name : '未绑定项目'}</small>
        </div>
        <div className="workbench-panel-actions">
          <button
            type="button"
            className="icon-btn sm"
            title="刷新当前项目文件树"
            disabled={!project}
            onClick={() => {
              setCache({});
              setReloadToken((n) => n + 1);
            }}
          >
            <IconRefresh className="ico sm" />
          </button>
        </div>
      </header>

      {!project ? (
        <div className="workbench-empty">
          <strong>当前对话未绑定项目</strong>
          在左侧栏右键任意会话，选择「更换文件夹」绑定本地项目后即可在这里浏览文件。
        </div>
      ) : (
        <>
          <div className="workbench-panel-body" style={{ padding: '4px 4px 8px' }}>
            {error && <div className="insights-error">{error}</div>}
            {rootEntries && rootEntries.length > 0 && (
              <div className="file-tree-list" role="tree">
                <TreeRows
                  dir={ROOT}
                  depth={0}
                  cache={cache}
                  expanded={expanded}
                  loading={loading}
                  selected={selected}
                  onToggleDir={toggleDir}
                  onSelectFile={selectFile}
                />
              </div>
            )}
            {isEmpty && !error && (
              <div className="workbench-empty">
                <strong>项目目录为空</strong>
                这个文件夹里还没有可浏览的文件。
              </div>
            )}
          </div>
          <div className="file-tree-hint">单击文件在行舟编辑器打开；目录按需加载，不显示 node_modules。</div>
        </>
      )}
    </section>
  );
}
