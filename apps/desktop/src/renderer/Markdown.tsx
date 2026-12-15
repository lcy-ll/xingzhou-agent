import { Fragment, memo, useState, type ReactNode } from 'react';

type Block =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'hr' }
  | { kind: 'quote'; text: string }
  | { kind: 'table'; headers: string[]; alignments: ('left' | 'center' | 'right')[]; rows: string[][] }
  | { kind: 'list'; ordered: boolean; start: number; items: ListItem[] }
  | { kind: 'paragraph'; lines: string[] };

type ListItem = {
  text: string;
  checked?: boolean;
  children?: Block[];
};

const fenceOpenPattern = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;
const headingPattern = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/;
const hrPattern = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const quotePattern = /^ {0,3}> ?(.*)$/;
const ulItemPattern = /^([ \t]*)[-*+][ \t]+(.*)$/;
const olItemPattern = /^([ \t]*)(\d+)[.)][ \t]+(.*)$/;
const taskCheckPattern = /^\[( |x|X)\][ \t]+(.*)$/;

function indentWidth(raw: string): number {
  let width = 0;
  for (const ch of raw) width += ch === '\t' ? 2 : 1;
  return width;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
      current += '|';
      i++;
    } else if (ch === '`') {
      inCode = !inCode;
      current += ch;
    } else if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableDelimiter(line: string, expectedCols: number): ('left' | 'center' | 'right')[] | null {
  if (!line.includes('|') && !line.includes('-')) return null;
  const cells = splitTableRow(line);
  if (cells.length !== expectedCols || cells.length === 0) return null;
  const alignments: ('left' | 'center' | 'right')[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    if (cell.startsWith(':') && cell.endsWith(':')) alignments.push('center');
    else if (cell.endsWith(':')) alignments.push('right');
    else alignments.push('left');
  }
  return alignments;
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index];
  if (!line.trim()) return true;
  if (fenceOpenPattern.test(line)) return true;
  if (headingPattern.test(line)) return true;
  if (hrPattern.test(line)) return true;
  if (quotePattern.test(line)) return true;
  if (ulItemPattern.test(line) || olItemPattern.test(line)) return true;
  if (line.includes('|') && index + 1 < lines.length) {
    const headers = splitTableRow(line);
    if (headers.length >= 2 && parseTableDelimiter(lines[index + 1], headers.length)) return true;
  }
  return false;
}

function parseList(lines: string[], startIndex: number): { block: Extract<Block, { kind: 'list' }>; nextIndex: number } {
  const firstLine = lines[startIndex];
  const firstUl = ulItemPattern.exec(firstLine);
  const firstOl = olItemPattern.exec(firstLine);
  const ordered = !firstUl && !!firstOl;
  const baseIndent = indentWidth((firstUl ?? firstOl)![1]);
  const start = ordered ? Math.max(1, Number(firstOl![2])) : 1;
  const items: ListItem[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // 允许列表项之间有一个空行，只要下一非空行还是同类型同缩进列表项
      let lookahead = i + 1;
      while (lookahead < lines.length && !lines[lookahead].trim()) lookahead++;
      if (lookahead < lines.length) {
        const nextMatch = ordered ? olItemPattern.exec(lines[lookahead]) : ulItemPattern.exec(lines[lookahead]);
        if (nextMatch && indentWidth(nextMatch[1]) === baseIndent) {
          i = lookahead;
          continue;
        }
      }
      break;
    }

    const match = ordered ? olItemPattern.exec(line) : ulItemPattern.exec(line);
    if (!match || indentWidth(match[1]) !== baseIndent) break;

    let body = ordered ? match[3] : match[2];
    let checked: boolean | undefined;
    if (!ordered) {
      const taskMatch = taskCheckPattern.exec(body);
      if (taskMatch) {
        checked = taskMatch[1].toLowerCase() === 'x';
        body = taskMatch[2];
      }
    }

    const itemLines = [body];
    const nestedLines: string[] = [];
    i++;

    while (i < lines.length) {
      const sub = lines[i];
      if (!sub.trim()) {
        let lookahead = i + 1;
        while (lookahead < lines.length && !lines[lookahead].trim()) lookahead++;
        if (lookahead < lines.length) {
          const lead = /^([ \t]*)/.exec(lines[lookahead])?.[1] ?? '';
          if (indentWidth(lead) > baseIndent) {
            nestedLines.push('');
            i++;
            continue;
          }
        }
        break;
      }

      const lead = /^([ \t]*)/.exec(sub)?.[1] ?? '';
      const subIndent = indentWidth(lead);
      if (subIndent > baseIndent) {
        if (nestedLines.length > 0 || ulItemPattern.test(sub) || olItemPattern.test(sub) || fenceOpenPattern.test(sub.trimStart()) || quotePattern.test(sub.trimStart())) {
          nestedLines.push(sub.slice(Math.min(sub.length, baseIndent + 2)));
        } else {
          itemLines.push(sub.trim());
        }
        i++;
        continue;
      }

      // 无缩进但属于同一项的续行（非新块起点）
      if (nestedLines.length === 0 && !isBlockStart(lines, i)) {
        itemLines.push(sub.trim());
        i++;
        continue;
      }
      break;
    }

    const children = nestedLines.length > 0 ? parseBlocks(nestedLines.join('\n')) : undefined;
    items.push({ text: itemLines.join('\n'), ...(checked !== undefined ? { checked } : {}), ...(children?.length ? { children } : {}) });
  }

  return { block: { kind: 'list', ordered, start, items }, nextIndex: i };
}

function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    // 围栏代码块（支持流式未闭合）
    const fence = fenceOpenPattern.exec(line);
    if (fence) {
      const marker = fence[1];
      const lang = fence[2].trim().split(/\s+/)[0] ?? '';
      const closePattern = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*$`);
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !closePattern.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    // 分割线（先于列表判断，避免 --- 被当成无序列表）
    if (hrPattern.test(line)) {
      blocks.push({ kind: 'hr' });
      i++;
      continue;
    }

    // 标题
    const heading = headingPattern.exec(line);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1].length as 1 | 2 | 3 | 4 | 5 | 6, text: heading[2].trim() });
      i++;
      continue;
    }

    // 引用块
    if (quotePattern.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length) {
        const q = quotePattern.exec(lines[i]);
        if (!q) break;
        quoted.push(q[1]);
        i++;
      }
      blocks.push({ kind: 'quote', text: quoted.join('\n') });
      continue;
    }

    // GFM 表格
    if (line.includes('|') && i + 1 < lines.length) {
      const headers = splitTableRow(line);
      const alignments = headers.length >= 2 ? parseTableDelimiter(lines[i + 1], headers.length) : null;
      if (alignments) {
        const rows: string[][] = [];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          const cells = splitTableRow(lines[i]);
          while (cells.length < headers.length) cells.push('');
          rows.push(cells.slice(0, headers.length));
          i++;
        }
        blocks.push({ kind: 'table', headers, alignments, rows });
        continue;
      }
    }

    // 有序 / 无序列表
    if (ulItemPattern.test(line) || olItemPattern.test(line)) {
      const { block, nextIndex } = parseList(lines, i);
      blocks.push(block);
      i = nextIndex;
      continue;
    }

    // 普通段落
    const paraLines: string[] = [line];
    i++;
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]);
      i++;
    }
    blocks.push({ kind: 'paragraph', lines: paraLines });
  }

  return blocks;
}

function safeHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^https?:\/\/\S+$/i.test(trimmed) || /^mailto:[^\s]+$/i.test(trimmed)) return trimmed;
  return null;
}

function findClosingDelimiter(text: string, from: number, delimiter: string, wordBoundary = false): number {
  let index = from;
  while (index < text.length) {
    const pos = text.indexOf(delimiter, index);
    if (pos === -1) return -1;
    // 跳过反斜杠转义
    if (pos > 0 && text[pos - 1] === '\\') {
      index = pos + 1;
      continue;
    }
    // 跳过行内代码段中的同名符号（例如 **生成的文件：`三字经.docx`**）
    const tickStart = text.indexOf('`', index);
    if (tickStart !== -1 && tickStart < pos) {
      let ticks = 1;
      while (text[tickStart + ticks] === '`') ticks++;
      const tickEnd = text.indexOf('`'.repeat(ticks), tickStart + ticks);
      if (tickEnd !== -1) {
        index = tickEnd + ticks;
        continue;
      }
    }
    if (wordBoundary) {
      const after = text[pos + delimiter.length];
      if (after && /[A-Za-z0-9]/.test(after)) {
        index = pos + 1;
        continue;
      }
    }
    if (pos > from) return pos;
    index = pos + delimiter.length;
  }
  return -1;
}

function renderInline(text: string, keyPrefix: string, depth = 0): ReactNode[] {
  if (!text) return [];
  if (depth > 6) return [text];

  const nodes: ReactNode[] = [];
  let plain = '';
  let i = 0;
  let seq = 0;

  const flushPlain = () => {
    if (plain) {
      nodes.push(plain);
      plain = '';
    }
  };

  while (i < text.length) {
    const ch = text[i];

    // 反斜杠转义常见 Markdown 标点
    if (ch === '\\' && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!|~>]/.test(text[i + 1])) {
      plain += text[i + 1];
      i += 2;
      continue;
    }

    // 行内代码（支持单个或多个反引号）
    if (ch === '`') {
      let ticks = 1;
      while (text[i + ticks] === '`') ticks++;
      const closer = '`'.repeat(ticks);
      const end = text.indexOf(closer, i + ticks);
      if (end !== -1) {
        flushPlain();
        let code = text.slice(i + ticks, end);
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0) {
          code = code.slice(1, -1);
        }
        nodes.push(<code key={`${keyPrefix}-c${seq++}`}>{code}</code>);
        i = end + ticks;
        continue;
      }
    }

    // 链接 [text](url)
    if (ch === '[') {
      const closeBracket = text.indexOf(']', i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen !== -1) {
          const label = text.slice(i + 1, closeBracket);
          const url = text.slice(closeBracket + 2, closeParen);
          const href = safeHref(url);
          if (href) {
            flushPlain();
            nodes.push(
              <a key={`${keyPrefix}-a${seq++}`} href={href} target="_blank" rel="noreferrer" title={href}>
                {renderInline(label, `${keyPrefix}-al${seq}`, depth + 1)}
              </a>,
            );
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // 粗斜体 ***...***
    if (text.startsWith('***', i) && text[i + 3] && !/\s/.test(text[i + 3])) {
      const end = findClosingDelimiter(text, i + 3, '***');
      if (end !== -1) {
        flushPlain();
        nodes.push(
          <strong key={`${keyPrefix}-bi${seq++}`}>
            <em>{renderInline(text.slice(i + 3, end), `${keyPrefix}-bic${seq}`, depth + 1)}</em>
          </strong>,
        );
        i = end + 3;
        continue;
      }
    }

    // 加粗 **...** 或 __...__
    if (text.startsWith('**', i) && text[i + 2] && !/\s/.test(text[i + 2])) {
      const end = findClosingDelimiter(text, i + 2, '**');
      if (end !== -1) {
        flushPlain();
        nodes.push(
          <strong key={`${keyPrefix}-b${seq++}`}>
            {renderInline(text.slice(i + 2, end), `${keyPrefix}-bc${seq}`, depth + 1)}
          </strong>,
        );
        i = end + 2;
        continue;
      }
    }
    if (text.startsWith('__', i) && (i === 0 || !/[A-Za-z0-9]/.test(text[i - 1])) && text[i + 2] && !/\s/.test(text[i + 2])) {
      const end = findClosingDelimiter(text, i + 2, '__', true);
      if (end !== -1) {
        flushPlain();
        nodes.push(
          <strong key={`${keyPrefix}-ub${seq++}`}>
            {renderInline(text.slice(i + 2, end), `${keyPrefix}-ubc${seq}`, depth + 1)}
          </strong>,
        );
        i = end + 2;
        continue;
      }
    }

    // 删除线 ~~...~~
    if (text.startsWith('~~', i) && text[i + 2] && !/\s/.test(text[i + 2])) {
      const end = findClosingDelimiter(text, i + 2, '~~');
      if (end !== -1) {
        flushPlain();
        nodes.push(
          <del key={`${keyPrefix}-d${seq++}`}>
            {renderInline(text.slice(i + 2, end), `${keyPrefix}-dc${seq}`, depth + 1)}
          </del>,
        );
        i = end + 2;
        continue;
      }
    }

    // 斜体 *...* 或 _..._（保护 snake_case 标识符不被误伤）
    if (ch === '*' && text[i + 1] && text[i + 1] !== '*' && !/\s/.test(text[i + 1])) {
      const end = findClosingDelimiter(text, i + 1, '*');
      if (end !== -1 && text[end - 1] && !/\s/.test(text[end - 1])) {
        flushPlain();
        nodes.push(
          <em key={`${keyPrefix}-i${seq++}`}>
            {renderInline(text.slice(i + 1, end), `${keyPrefix}-ic${seq}`, depth + 1)}
          </em>,
        );
        i = end + 1;
        continue;
      }
    }
    if (ch === '_' && (i === 0 || !/[A-Za-z0-9]/.test(text[i - 1])) && text[i + 1] && text[i + 1] !== '_' && !/\s/.test(text[i + 1])) {
      const end = findClosingDelimiter(text, i + 1, '_', true);
      if (end !== -1 && text[end - 1] && !/\s/.test(text[end - 1])) {
        flushPlain();
        nodes.push(
          <em key={`${keyPrefix}-ui${seq++}`}>
            {renderInline(text.slice(i + 1, end), `${keyPrefix}-uic${seq}`, depth + 1)}
          </em>,
        );
        i = end + 1;
        continue;
      }
    }

    plain += ch;
    i++;
  }

  flushPlain();
  return nodes;
}

function renderMultilineInline(lines: string[], keyPrefix: string): ReactNode {
  return lines.map((line, index) => (
    <Fragment key={`${keyPrefix}-l${index}`}>
      {index > 0 && <br />}
      {renderInline(line, `${keyPrefix}-l${index}`)}
    </Fragment>
  ));
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // 忽略受限环境剪贴板不可用
    }
  }

  return <div className="md-code">
    <div className="md-code-head">
      <span>{lang || 'code'}</span>
      <button type="button" className="md-code-copy" onClick={() => { void copy(); }}>
        {copied ? '已复制' : '复制'}
      </button>
    </div>
    <pre><code>{code}</code></pre>
  </div>;
}

function renderBlocks(blocks: Block[], keyPrefix: string): ReactNode {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (block.kind) {
      case 'heading': {
        const Tag = `h${block.level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
        return <Tag key={key}>{renderInline(block.text, key)}</Tag>;
      }
      case 'code':
        return <CodeBlock key={key} lang={block.lang} code={block.code} />;
      case 'hr':
        return <hr key={key} />;
      case 'quote':
        return <blockquote key={key}>{renderBlocks(parseBlocks(block.text), `${key}-q`)}</blockquote>;
      case 'table':
        return <div key={key} className="md-table-wrap">
          <table>
            <thead>
              <tr>
                {block.headers.map((header, col) => (
                  <th key={col} style={{ textAlign: block.alignments[col] }}>
                    {renderInline(header, `${key}-th${col}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, col) => (
                    <td key={col} style={{ textAlign: block.alignments[col] }}>
                      {renderInline(cell, `${key}-td${rowIndex}-${col}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>;
      case 'list': {
        const ListTag = block.ordered ? 'ol' : 'ul';
        return <ListTag key={key} start={block.ordered && block.start !== 1 ? block.start : undefined}>
          {block.items.map((item, itemIndex) => (
            <li key={itemIndex} className={item.checked !== undefined ? 'md-task-item' : undefined}>
              {item.checked !== undefined && (
                <input type="checkbox" checked={item.checked} readOnly aria-label={item.checked ? '已完成' : '未完成'} />
              )}
              <span>{renderMultilineInline(item.text.split('\n'), `${key}-li${itemIndex}`)}</span>
              {item.children && renderBlocks(item.children, `${key}-sub${itemIndex}`)}
            </li>
          ))}
        </ListTag>;
      }
      case 'paragraph':
        return <p key={key}>{renderMultilineInline(block.lines, key)}</p>;
    }
  });
}

export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = parseBlocks(text);
  return <div className={`md${className ? ` ${className}` : ''}`}>{renderBlocks(blocks, 'md')}</div>;
});
