import { useState, useEffect, type KeyboardEvent, type RefObject } from 'react';
import type { ComposerContext, ProjectRecord } from '../types';
import { engineCall } from '../bridge';

const commands = [
  ['/review', '审查代码，按严重程度列出问题并标明位置'],
  ['/fix', '定位问题根因，修复并验证'],
  ['/test', '为以下功能补充测试并运行'],
  ['/plan', '仅分析并给出实施方案'],
];

function matches(path: string, query: string) {
  let i = 0;
  for (const c of path.toLowerCase()) if (c === query[i]) i++;
  return i === query.length;
}

export function useCompletions(
  ref: RefObject<HTMLTextAreaElement | null>,
  text: string,
  change: (text: string) => void,
  ctx: ComposerContext,
  updateContext: (v: ComposerContext) => void,
  project: ProjectRecord | null,
) {
  const [token, setToken] = useState<{ value: string; end: number } | null>(null);
  const [paths, setPaths] = useState<string[]>([]);
  const [index, setIndex] = useState(0);
  const file = token?.value.startsWith('@');
  const query = token?.value.slice(1).toLowerCase() || '';
  useEffect(() => {
    if (!file || !project) {
      setPaths([]);
      return;
    }
    let live = true;
    setPaths([]);
    engineCall<string[]>('project.paths', { projectId: project.id })
      .then((list) => {
        if (live) setPaths(list);
      })
      .catch(() => {
        if (live) setPaths([]);
      });
    return () => {
      live = false;
    };
  }, [file, project?.id]);
  const items =
    !token || (file && !project)
      ? []
      : file
        ? paths
            .filter((p) => matches(p, query))
            .slice(0, 10)
            .map((p) => [p, ''])
        : commands.filter(([name]) => name.slice(1).startsWith(query));
  function update(el: HTMLTextAreaElement) {
    const end = el.selectionStart;
    const value = el.value.slice(0, end).match(/(?:^|\s)(@[^\s@]*|\/[a-z]*)$/i)?.[1];
    setToken(value && end === el.selectionEnd ? { value, end } : null);
    setIndex(0);
  }
  function choose(i: number) {
    if (!token || !items[i]) return;
    const [path, prompt] = items[i];
    const start = token.end - token.value.length;
    const insert = file ? '' : prompt + '。';
    change(text.slice(0, start) + insert + text.slice(token.end));
    if (file && !ctx.references.some((x) => x.path === path)) {
      const entry = { path, name: path.split('/').pop()!, kind: 'file' as const };
      updateContext({ ...ctx, references: [...ctx.references, entry] });
    } else if (path === '/plan') updateContext({ ...ctx, planOnly: true });
    setToken(null);
    requestAnimationFrame(() => ref.current?.setSelectionRange(start + insert.length, start + insert.length));
  }
  function handleKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || !items.length || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey)
      return false;
    if (e.key === 'Enter' || e.key === 'Tab') choose(index);
    else if (e.key === 'Escape') setToken(null);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp')
      setIndex((index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
    else return false;
    e.preventDefault();
    return true;
  }
  const menu = items.length > 0 && (
    <div className="dropdown-anchor">
      <div className="popover-card menu-popover up-left wide" role="listbox">
        {items.map(([name, hint], i) => (
          <button
            type="button"
            key={name}
            role="option"
            aria-selected={i === index}
            className={'menu-row ' + (i === index ? 'chosen' : '')}
            onMouseDown={(event) => {
              event.preventDefault();
              choose(i);
            }}
          >
            <span style={{ overflowWrap: 'anywhere' }}>{name}</span>
            <small>{hint}</small>
          </button>
        ))}
      </div>
    </div>
  );
  return { menu, update, handleKey, close: () => setToken(null) };
}
