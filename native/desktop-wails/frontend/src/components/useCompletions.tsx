/** 输入框 @文件引用 与 /斜杠指令 自动补全 Hook 及悬浮候选菜单。 */

import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import type { ComposerContext, FileReference, ProjectRecord } from '../types';
import { engineCall } from '../bridge';

/** 补全候选项：文件项用于追加文件引用，命令项用于展开要求文本。 */
interface CompletionItem {
  value: string;
  label: string;
  hint: string;
  kind: 'file' | 'command';
}

const COMMANDS: CompletionItem[] = [
  { value: '/review', label: '/review', hint: '审查代码，按严重程度列出问题并标明位置', kind: 'command' },
  { value: '/fix', label: '/fix', hint: '定位问题根因，修复并验证', kind: 'command' },
  { value: '/test', label: '/test', hint: '为以下功能补充测试并运行', kind: 'command' },
  { value: '/plan', label: '/plan', hint: '仅分析并给出实施方案', kind: 'command' },
];

// 项目文件路径缓存有效期：短时间内重复打开 @ 菜单不重复全量扫描项目目录。
const PATH_CACHE_TTL_MS = 15_000;
const MAX_FILE_ITEMS = 12;

// 顺序子序列匹配：查询字符按顺序出现在文本中即视为匹配。
function isSubsequence(text: string, query: string) {
  let i = 0;
  for (const c of text) {
    if (c === query[i]) i++;
  }
  return i === query.length;
}

// 对项目相对路径打分并排序：优先文件名精确/前缀/包含，其次目录与全路径匹配，最后做子序列模糊匹配。
function scorePath(path: string, query: string): number | null {
  if (!query) return 0;
  const lower = path.toLowerCase();
  const slash = lower.lastIndexOf('/');
  const base = slash >= 0 ? lower.slice(slash + 1) : lower;
  const dir = slash >= 0 ? lower.slice(0, slash) : '';
  if (base === query) return 0;
  if (base.startsWith(query)) return 10 + (base.length - query.length) * 0.01;
  if (base.includes(query)) return 20 + (base.length - query.length) * 0.01;
  if (dir.includes(query)) return 30 + (lower.length - query.length) * 0.01;
  if (lower.includes(query)) return 40 + (lower.length - query.length) * 0.01;
  if (isSubsequence(base, query)) return 50 + (base.length - query.length) * 0.01;
  if (isSubsequence(lower, query)) return 60 + (lower.length - query.length) * 0.01;
  return null;
}

// 将项目相对路径转成补全项：主标签显示文件名，副标题显示所在目录，便于区分同名文件。
function toFileItem(path: string): CompletionItem {
  const slash = path.lastIndexOf('/');
  return {
    value: path,
    label: slash >= 0 ? path.slice(slash + 1) : path,
    hint: slash >= 0 ? path.slice(0, slash) : '',
    kind: 'file',
  };
}

/** 管理输入框中的 @文件 与 /命令 触发检测、键盘导航及补全确认。 */
export function useCompletions(
  ref: RefObject<HTMLTextAreaElement | null>,
  text: string,
  change: (text: string) => void,
  ctx: ComposerContext,
  updateContext: (v: ComposerContext) => void,
  project: ProjectRecord | null,
) {
  const [token, setToken] = useState<{ value: string; end: number } | null>(null);
  const [paths, setPaths] = useState<string[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [index, setIndex] = useState(0);
  const pathCacheRef = useRef<Map<string, { at: number; paths: string[] }>>(new Map());
  const file = Boolean(token?.value.startsWith('@'));
  const query = token ? token.value.slice(1).toLowerCase() : '';

  useEffect(() => {
    if (!file || !project) {
      setPaths(null);
      setLoadError('');
      return;
    }
    const cached = pathCacheRef.current.get(project.id);
    if (cached) {
      setPaths(cached.paths);
      setLoadError('');
      if (Date.now() - cached.at < PATH_CACHE_TTL_MS) return;
    } else {
      setPaths(null);
      setLoadError('');
    }
    let live = true;
    engineCall<string[]>('project.paths', { projectId: project.id })
      .then((list) => {
        if (!live) return;
        const clean = Array.isArray(list) ? list : [];
        pathCacheRef.current.set(project.id, { at: Date.now(), paths: clean });
        setPaths(clean);
        setLoadError('');
      })
      .catch((err) => {
        if (!live) return;
        if (cached) return;
        setPaths([]);
        setLoadError(err instanceof Error ? err.message : '读取项目文件失败');
      });
    return () => {
      live = false;
    };
  }, [file, project?.id]);

  let items: CompletionItem[] = [];
  if (token) {
    if (file) {
      if (project && paths) {
        const ranked: { item: CompletionItem; score: number; order: number }[] = [];
        paths.forEach((path, order) => {
          const score = scorePath(path, query);
          if (score !== null) ranked.push({ item: toFileItem(path), score, order });
        });
        ranked.sort((a, b) => a.score - b.score || a.order - b.order);
        items = ranked.slice(0, MAX_FILE_ITEMS).map((entry) => entry.item);
      }
    } else {
      items = COMMANDS.filter((item) => item.value.slice(1).startsWith(query));
    }
  }

  // 候选为空时展示的原因提示：未绑定项目、读取中、读取失败、无匹配文件。
  let emptyHint = '';
  if (token && file) {
    if (!project) emptyHint = '当前聊天未绑定项目，绑定后输入 @ 可查找项目文件';
    else if (paths === null) emptyHint = '正在读取项目文件…';
    else if (items.length === 0) emptyHint = loadError ? `读取项目文件失败：${loadError}` : `没有匹配「${token.value.slice(1)}」的项目文件`;
  }

  // 根据当前光标前文本提取 @ 或 / 触发词并重置高亮项，支持中文与标点后直接触发。
  function update(el: HTMLTextAreaElement) {
    const end = el.selectionStart;
    if (end !== el.selectionEnd) {
      setToken(null);
      return;
    }
    const before = el.value.slice(0, end);
    const matched = before.match(/(@[^\s@]*|\/[a-zA-Z]*)$/)?.[1];
    let value: string | null = matched || null;
    if (value) {
      const prev = end - value.length > 0 ? before[end - value.length - 1] : '';
      if (value.startsWith('@')) {
        // 避免把邮箱 user@host 误判为文件引用；中文、空白与标点后可直接触发。
        if (prev && /[A-Za-z0-9._%+-]/.test(prev)) value = null;
      } else if (prev && !/[\s(（\[【,，。！？；:：、]/.test(prev)) {
        value = null;
      }
    }
    setToken(value ? { value, end } : null);
    setIndex(0);
  }

  // 确认选中某项补全：写入文本、追加文件引用或开启仅规划模式。
  function choose(i: number) {
    const item = items[i];
    if (!token || !item) return;
    const start = token.end - token.value.length;
    const insert = item.kind === 'command' ? item.hint + '。' : '';
    change(text.slice(0, start) + insert + text.slice(token.end));
    if (item.kind === 'file' && !ctx.references.some((r) => r.path === item.value)) {
      const entry: FileReference = { path: item.value, name: item.label, kind: 'file' };
      updateContext({ ...ctx, references: [...ctx.references, entry] });
    } else if (item.value === '/plan') {
      updateContext({ ...ctx, planOnly: true });
    }
    setToken(null);
    requestAnimationFrame(() => ref.current?.setSelectionRange(start + insert.length, start + insert.length));
  }

  // 拦截上下键、回车、Tab 与 Esc 控制补全列表，已消费则返回 true。
  function handleKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || !items.length || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false;
    if (e.key === 'Enter' || e.key === 'Tab') choose(index);
    else if (e.key === 'Escape') setToken(null);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      setIndex((index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
    } else return false;
    e.preventDefault();
    return true;
  }

  const menu = (items.length > 0 || emptyHint) && (
    <div className="dropdown-anchor">
      <div className="popover-card menu-popover up-left wide" role="listbox" aria-label={file ? '查找项目文件' : '使用命令'}>
        {items.length > 0 ? (
          items.map((item, i) => (
            <button
              type="button"
              key={item.value}
              role="option"
              aria-selected={i === index}
              title={item.kind === 'file' ? item.value : item.value}
              className={'menu-row ' + (i === index ? 'chosen' : '')}
              onMouseDown={(event) => {
                event.preventDefault();
                choose(i);
              }}
            >
              <span style={{ overflowWrap: 'anywhere' }}>{item.label}</span>
              {item.hint && <small>{item.hint}</small>}
            </button>
          ))
        ) : (
          <div role="presentation" style={{ padding: '8px 10px', fontSize: 12, color: 'var(--dimmer)' }}>
            {emptyHint}
          </div>
        )}
      </div>
    </div>
  );
  return { menu, update, handleKey, close: () => setToken(null) };
}
