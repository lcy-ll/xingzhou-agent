import { useMemo } from 'react';

export function DiffViewer({ diff }: { diff: string }) {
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
        <div key={index} className={`diff-line ${line.kind}`}>
          {line.prefix ? (
            <>
              <span className="diff-number" aria-hidden="true">{line.before}</span>
              <span className="diff-number" aria-hidden="true">{line.after}</span>
              <span className="diff-sign" aria-hidden="true">{line.prefix}</span>
              <code>{line.code || ' '}</code>
            </>
          ) : <code>{line.code}</code>}
        </div>
      ))}
    </div>
  );
}
