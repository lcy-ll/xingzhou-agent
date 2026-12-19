/** 工作台产物面板：聚合任务生成的网页、文档、表格、图片等产物，支持筛选、内嵌预览与本地打开。 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { engineCall, readProjectText, saveTextFile } from '../../bridge';
import { formatRelativeTime } from '../../format';
import type { ArtifactRecord, ProjectRecord } from '../../types';
import { MarkdownView } from '../../components/MarkdownView';
import {
  IconDownload,
  IconEdit,
  IconExternal,
  IconEye,
  IconFolder,
  IconRefresh,
  IconSparkle,
} from '../../components/Icons';

type KindFilter = 'all' | 'web' | 'doc' | 'sheet' | 'image' | 'slide' | 'data';

const KIND_LABELS: Record<string, string> = {
  web: '网页',
  doc: '文档',
  sheet: '表格',
  image: '图片',
  slide: '幻灯片',
  data: '数据',
  canvas: '画布',
};

const KIND_BADGE: Record<string, string> = {
  web: 'WEB',
  doc: 'DOC',
  sheet: 'XLS',
  image: 'IMG',
  slide: 'PPT',
  data: 'DATA',
  canvas: 'CVS',
};

const FILTERS: { id: KindFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'web', label: '网页' },
  { id: 'doc', label: '文档' },
  { id: 'sheet', label: '表格' },
  { id: 'image', label: '图片' },
  { id: 'slide', label: '幻灯片' },
  { id: 'data', label: '数据' },
];

interface PreviewState {
  loading: boolean;
  text?: string;
  error?: string;
}

interface ArtifactsPanelProps {
  chatId: string | null;
  projects: ProjectRecord[];
  revisionKey: string;
  onOpenLocal: (taskId: string, path: string) => void;
  onRevealFinder: (taskId: string, path: string) => void;
  onEdit?: (taskId: string, path: string) => void;
}

/** 产物详情预览区：网页用沙箱 iframe、Markdown 用渲染器、其余文本用等宽 pre 展示。 */
function ArtifactPreview({ item, text }: { item: ArtifactRecord; text: string }) {
  const ext = item.path.toLowerCase();
  if (ext.endsWith('.html') || ext.endsWith('.htm')) {
    return (
      <iframe
        title={`${item.title} 预览`}
        srcDoc={text}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
      />
    );
  }
  if (ext.endsWith('.md') || ext.endsWith('.markdown')) {
    return <MarkdownView text={text} />;
  }
  return <pre>{text}</pre>;
}

/** 会话产物列表：按扩展名归类展示任务产出的可预览文件，同一路径只保留最新版本。 */
export function ArtifactsPanel({
  chatId,
  projects,
  revisionKey,
  onOpenLocal,
  onRevealFinder,
  onEdit,
}: ArtifactsPanelProps) {
  const [items, setItems] = useState<ArtifactRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<KindFilter>('all');
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [previews, setPreviews] = useState<Record<string, PreviewState>>({});
  const [reloadToken, setReloadToken] = useState(0);
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    if (!chatId) {
      setItems([]);
      setError('');
      setLoading(false);
      return;
    }
    const gen = ++requestRef.current;
    setLoading(true);
    try {
      const list = await engineCall<ArtifactRecord[]>('chat.artifacts', { chatId });
      if (gen !== requestRef.current) return;
      setItems(Array.isArray(list) ? list : []);
      setError('');
    } catch (err) {
      if (gen !== requestRef.current) return;
      setError(err instanceof Error ? err.message : '读取产物失败');
    } finally {
      if (gen === requestRef.current) setLoading(false);
    }
  }, [chatId]);

  useEffect(() => {
    setPreviewId(null);
    setPreviews({});
    void load();
  }, [chatId, revisionKey, reloadToken, load]);

  const counts = useMemo(() => {
    const map: Record<string, number> = { all: items.length };
    for (const item of items) map[item.kind] = (map[item.kind] || 0) + 1;
    return map;
  }, [items]);

  const visible = useMemo(
    () => (filter === 'all' ? items : items.filter((item) => item.kind === filter)),
    [items, filter],
  );

  const itemKey = (item: ArtifactRecord) => `${item.taskId}:${item.path}`;

  /** 展开内嵌预览时按需读取文本；网页/Markdown/文本读取失败给出明确提示。 */
  const togglePreview = useCallback(
    async (item: ArtifactRecord) => {
      const key = itemKey(item);
      if (previewId === key) {
        setPreviewId(null);
        return;
      }
      setPreviewId(key);
      if (previews[key] && !previews[key].error) return;
      const project = projects.find((p) => p.id === item.projectId);
      if (!project) {
        setPreviews((prev) => ({
          ...prev,
          [key]: { loading: false, error: '该产物不在已绑定项目内，可使用「本地打开」查看。' },
        }));
        return;
      }
      setPreviews((prev) => ({ ...prev, [key]: { loading: true } }));
      try {
        const text = await readProjectText(project.path, item.path);
        setPreviews((prev) => ({ ...prev, [key]: { loading: false, text } }));
      } catch (err) {
        setPreviews((prev) => ({
          ...prev,
          [key]: { loading: false, error: err instanceof Error ? err.message : '预览失败' },
        }));
      }
    },
    [previewId, previews, projects],
  );

  return (
    <section className="workbench-panel" aria-label="任务产物">
      <header className="workbench-panel-head">
        <div className="workbench-panel-title">
          <IconSparkle className="ico sm" />
          <strong>产物</strong>
          <small>{items.length > 0 ? `${items.length} 个文件` : '任务生成的网页、文档、表格与图片'}</small>
        </div>
        <div className="workbench-panel-actions">
          <button
            type="button"
            className="icon-btn sm"
            title="刷新产物列表"
            disabled={!chatId || loading}
            onClick={() => setReloadToken((n) => n + 1)}
          >
            <IconRefresh className="ico sm" />
          </button>
        </div>
      </header>

      {items.length > 0 && (
        <div className="artifact-toolbar" role="tablist" aria-label="产物类型筛选">
          {FILTERS.filter((f) => f.id === 'all' || (counts[f.id] || 0) > 0).map((f) => (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={filter === f.id}
              className={`artifact-filter ${filter === f.id ? 'active' : ''}`}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
              {counts[f.id] ? ` ${counts[f.id]}` : ''}
            </button>
          ))}
        </div>
      )}

      <div className="workbench-panel-body">
        {error && <div className="insights-error">{error}</div>}
        {!chatId && (
          <div className="workbench-empty">
            <strong>先选择一个聊天</strong>
            任务生成的网页、文档、表格与图片会汇总到这里。
          </div>
        )}
        {chatId && loading && items.length === 0 && !error && (
          <div className="workbench-empty">正在读取任务产物…</div>
        )}
        {chatId && !loading && items.length === 0 && !error && (
          <div className="workbench-empty">
            <strong>还没有可预览的产物</strong>
            当任务直接写入，或通过命令行脚本生成 HTML、Markdown、CSV、Office 文档、图片或画布文件时，会自动出现在这里。
          </div>
        )}
        {chatId && items.length > 0 && visible.length === 0 && (
          <div className="workbench-empty">当前筛选类型下没有产物。</div>
        )}

        {visible.map((item) => {
          const key = itemKey(item);
          const preview = previews[key];
          const open = previewId === key;
          const canPreview = item.kind !== 'image' && item.kind !== 'slide';
          return (
            <article key={key} className="artifact-card">
              <div className="artifact-card-head">
                <span className="artifact-kind">{KIND_BADGE[item.kind] || 'FILE'}</span>
                <div className="artifact-main">
                  <strong title={item.absolutePath || item.path}>{item.title}</strong>
                  <small title={item.absolutePath || item.path}>
                    {KIND_LABELS[item.kind] || '产物'} · {item.path}
                    {item.createdAt ? ` · ${formatRelativeTime(item.createdAt)}` : ''}
                    {item.added || item.removed ? ` · +${item.added || 0} −${item.removed || 0}` : ''}
                  </small>
                </div>
              </div>
              <div className="artifact-actions">
                {canPreview && (
                  <button type="button" className="btn-outline sm" onClick={() => void togglePreview(item)}>
                    <IconEye className="ico sm" />
                    <span>{open ? '收起预览' : '预览'}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn-outline sm"
                  title="用系统默认应用打开"
                  onClick={() => onOpenLocal(item.taskId, item.path)}
                >
                  <IconExternal className="ico sm" />
                  <span>本地打开</span>
                </button>
                <button
                  type="button"
                  className="btn-ghost sm"
                  title="在 Finder 中显示"
                  onClick={() => onRevealFinder(item.taskId, item.path)}
                >
                  <IconFolder className="ico sm" />
                  <span>Finder</span>
                </button>
                {onEdit && item.kind !== 'image' && item.kind !== 'slide' && (
                  <button
                    type="button"
                    className="btn-ghost sm"
                    title="在内置编辑器打开"
                    onClick={() => onEdit(item.taskId, item.path)}
                  >
                    <IconEdit className="ico sm" />
                    <span>编辑</span>
                  </button>
                )}
                {open && preview?.text !== undefined && (
                  <button
                    type="button"
                    className="btn-ghost sm"
                    title="另存为文本导出"
                    onClick={() => void saveTextFile(item.title || 'artifact.txt', preview.text || '')}
                  >
                    <IconDownload className="ico sm" />
                    <span>导出</span>
                  </button>
                )}
              </div>
              {open && (
                <div className="artifact-preview">
                  {preview?.loading && <div className="workbench-empty">正在加载预览…</div>}
                  {preview?.error && <div className="workbench-empty">{preview.error}</div>}
                  {preview?.text !== undefined && <ArtifactPreview item={item} text={preview.text} />}
                </div>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}
