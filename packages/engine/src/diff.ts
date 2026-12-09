import type { DiffFile } from "@xingzhou/protocol";

type OpKind = " " | "-" | "+";

interface Op {
  kind: OpKind;
  text: string;
}

function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** 行级 LCS；对大文件设上限，超限时退化为"整段替换"hunk。 */
function diffOps(before: string[], after: string[]): Op[] {
  // 先裁掉公共前后缀，减少矩阵规模
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const a = before.slice(prefix, before.length - suffix);
  const b = after.slice(prefix, after.length - suffix);
  const ops: Op[] = before.slice(0, prefix).map((text) => ({ kind: " " as const, text }));

  if (a.length * b.length > 4_000_000) {
    ops.push(...a.map((text) => ({ kind: "-" as const, text })));
    ops.push(...b.map((text) => ({ kind: "+" as const, text })));
  } else {
    const n = a.length;
    const m = b.length;
    const width = m + 1;
    const table = new Int32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        table[i * width + j] =
          a[i] === b[j]
            ? table[(i + 1) * width + j + 1] + 1
            : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        ops.push({ kind: " ", text: a[i] });
        i += 1;
        j += 1;
      } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
        ops.push({ kind: "-", text: a[i] });
        i += 1;
      } else {
        ops.push({ kind: "+", text: b[j] });
        j += 1;
      }
    }
    while (i < n) ops.push({ kind: "-", text: a[i++] });
    while (j < m) ops.push({ kind: "+", text: b[j++] });
  }

  for (const text of before.slice(before.length - suffix)) {
    ops.push({ kind: " ", text });
  }
  return ops;
}

interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

function buildHunks(ops: Op[], context: number): Hunk[] {
  const changeIndexes = ops.flatMap((op, index) => (op.kind === " " ? [] : [index]));
  if (changeIndexes.length === 0) return [];

  const ranges: Array<[number, number]> = [];
  for (const index of changeIndexes) {
    const start = Math.max(0, index - context);
    const end = Math.min(ops.length - 1, index + context);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  // 每个位置之前已消费的旧行数 / 新行数
  const oldBefore: number[] = new Array(ops.length + 1).fill(0);
  const newBefore: number[] = new Array(ops.length + 1).fill(0);
  for (let i = 0; i < ops.length; i += 1) {
    oldBefore[i + 1] = oldBefore[i] + (ops[i].kind === "+" ? 0 : 1);
    newBefore[i + 1] = newBefore[i] + (ops[i].kind === "-" ? 0 : 1);
  }

  return ranges.map(([start, end]) => {
    const slice = ops.slice(start, end + 1);
    const oldLines = slice.filter((op) => op.kind !== "+").length;
    const newLines = slice.filter((op) => op.kind !== "-").length;
    const oldStart = oldLines > 0 ? oldBefore[start] + 1 : oldBefore[start];
    const newStart = newLines > 0 ? newBefore[start] + 1 : newBefore[start];
    return {
      oldStart,
      oldLines,
      newStart,
      newLines,
      lines: slice.map((op) => `${op.kind}${op.text}`),
    };
  });
}

function hunkHeader(hunk: Hunk): string {
  return `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
}

/**
 * 生成统一 diff。before 为 null 表示新增文件，after 为 null 表示删除文件。
 * 不依赖 git，便于在临时目录与后续 worktree 场景复用。
 */
export function createUnifiedDiff(
  relPath: string,
  before: string | null,
  after: string | null,
  options: { context?: number } = {},
): string {
  const context = options.context ?? 3;
  const beforeText = before ?? "";
  const afterText = after ?? "";
  if (beforeText === afterText) return "";

  const ops = diffOps(splitLines(beforeText), splitLines(afterText));
  const hunks = buildHunks(ops, context);
  const headerA = before === null ? "--- /dev/null" : `--- a/${relPath}`;
  const headerB = after === null ? "+++ /dev/null" : `+++ b/${relPath}`;
  const body = hunks.map((hunk) => [hunkHeader(hunk), ...hunk.lines].join("\n")).join("\n");
  return [headerA, headerB, body].filter((part) => part.length > 0).join("\n") + "\n";
}

/** 由改动记录（含新增/删除）生成协议要求的 DiffFile[]。 */
export function diffFromJournal(
  entries: Array<{ path: string; before: string | null; after: string | null }>,
): DiffFile[] {
  const files: DiffFile[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.path)) continue;
    seen.add(entry.path);
    const diff = createUnifiedDiff(entry.path, entry.before, entry.after);
    if (diff.length > 0) files.push({ path: entry.path, diff });
  }
  return files;
}
