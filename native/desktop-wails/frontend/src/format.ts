/** 相对时间、字节体积、diff 行数与纯文本摘要格式化工具。 */

/** 将 ISO 时间戳格式化为中文相对时间（如“刚刚”“3分钟前”“昨天”）。 */
export function formatRelativeTime(isoText: string, nowMs: number = Date.now()): string {
  if (!isoText) return '';
  const ts = Date.parse(isoText);
  if (Number.isNaN(ts)) return '';
  const deltaSec = Math.floor((nowMs - ts) / 1000);
  if (deltaSec < 60) return '刚刚';
  if (deltaSec < 3600) return `${Math.floor(deltaSec / 60)}分钟前`;
  const dt = new Date(ts);
  const now = new Date(nowMs);
  if (dt.toDateString() === now.toDateString()) {
    return `${Math.floor(deltaSec / 3600)}小时前`;
  }
  const yesterday = new Date(nowMs - 86_400_000);
  if (dt.toDateString() === yesterday.toDateString()) return '昨天';
  if (dt.getFullYear() === now.getFullYear()) {
    return `${dt.getMonth() + 1}月${dt.getDate()}日`;
  }
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

/** 将字节数格式化为易读的 B / KB / MB 字符串。 */
export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

/** 将耗时毫秒数格式化为中文时分秒文本。 */
export function formatElapsedTime(milliseconds?: number): string {
  if (milliseconds === undefined || !Number.isFinite(milliseconds) || milliseconds < 0) return '';
  if (milliseconds < 1000) return '不到 1 秒';
  const total = Math.floor(milliseconds / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  return [hours && `${hours} 小时`, minutes && `${minutes} 分`, seconds && `${seconds} 秒`].filter(Boolean).join(' ');
}

/** 将 token 数量压缩格式化为 K / M 简写。 */
export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(tokens);
}

/** 统计 unified diff 片段中实际新增与删除的行数。 */
export function countDiffLines(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) inHunk = true;
    if (!inHunk) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed };
}

/** 获取文件变更的增删行数，优先复用后端统计值，缺失时现场解析 diff。 */
export function fileChangeCounts(file: { diff: string; added?: number; removed?: number }) {
  return file.added !== undefined && file.removed !== undefined
    ? { added: file.added, removed: file.removed }
    : countDiffLines(file.diff);
}

/** 精简产物路径展示：绝对路径仅显示文件名，相对路径原样保留。 */
export function formatOutputPath(path: string): string {
  return path.startsWith('/') ? path.slice(path.lastIndexOf('/') + 1) : path;
}

/** 剥离 Markdown 标记与代码块，提取定长纯文本消息摘要。 */
export function plainExcerpt(text: string, maxLen = 72): string {
  const cleaned = text.replace(/```[\s\S]*?```/g, ' [代码] ').replace(/[#*`_>]/g, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '图片消息';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

/** 分块将 ArrayBuffer 编码为 Base64 字符串，避免大缓冲区触发调用栈溢出。 */
export function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
