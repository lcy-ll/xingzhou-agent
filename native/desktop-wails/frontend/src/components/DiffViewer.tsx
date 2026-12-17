/** Unified Diff 查看器，支持双栏行号展示与逐行行内评论回调。 */

import { useState, useMemo } from 'react';

/** 渲染带新旧行号的差异视图，并在传入 onComment 时允许点击代码行附加修改意见。 */
export function DiffViewer({ diff, onComment }: { diff: string; onComment?: (line:string, note:string)=>void }) {
  const [selected, select] = useState<number>();
  const [note, setNote] = useState('');
  const lines = useMemo(() => {
    let oldLine = 0;
    let newLine = 0;
    let inHunk = false;
    return diff.replace(/\n$/, '').split('\n').map((line) => {
      const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        inHunk = true;
        return { kind: 'hunk', code: line };
      }
      const prefix = line[0];
      if (!inHunk || ![' ', '+', '-'].includes(prefix)) {
        return { kind: 'meta', code: line };
      }
      return {
        kind: prefix === '+' ? 'add' : prefix === '-' ? 'del' : 'context',
        before: prefix === '+' ? undefined : oldLine++,
        after: prefix === '-' ? undefined : newLine++,
        prefix,
        code: line.slice(1),
      };
    });
  }, [diff]);

  if (!diff) return <div className="review-empty">没有文本差异。</div>;
  return (
    <div className="diff-viewer numbered-diff" aria-label="文件差异" tabIndex={0}>
      {lines.map((line, index) => (
        <div key={index} onClick={() => {if (onComment && line.prefix) select(index);}}
          title={onComment && line.prefix ? '点击评论此行' : undefined} className={`diff-line ${line.kind}`}>
          {line.prefix ? (
            <>
              <span className="diff-number" aria-hidden="true">{line.before}</span>
              <span className="diff-number" aria-hidden="true">{line.after}</span>
              <span className="diff-sign" aria-hidden="true">{line.prefix}</span>
              <code>{line.code || ' '}</code>
            </>
          ) : <code>{line.code}</code>}
          {selected===index && onComment && <form className="diff-note" onSubmit={e=>{
            e.preventDefault();
            onComment((line.after ? '新文件第 '+line.after : '原文件第 '+line.before)+' 行 '+line.code, note);
            setNote('');
            select(undefined);
          }}>
            <input autoFocus value={note} placeholder="希望怎么改？" onChange={e=>setNote(e.target.value)} />
            <button className="btn-primary sm" disabled={!note.trim()}>加入输入框</button>
          </form>}
        </div>
      ))}
    </div>
  );
}
