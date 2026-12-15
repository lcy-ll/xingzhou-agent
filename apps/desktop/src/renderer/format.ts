export const time = (at: string) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });

const pad2 = (value: number) => String(value).padStart(2, '0');

export const dateTimeText = (at: string) => {
  const ts = Date.parse(at);
  if (!Number.isFinite(ts)) return '';
  const date = new Date(ts);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
};

export const relativeTime = (at: string, now = Date.now()) => {
  const ts = Date.parse(at);
  if (!Number.isFinite(ts)) return '';
  const diffMs = now - ts;
  if (diffMs < 60_000) return '刚刚';
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}分钟前`;
  const current = new Date(now);
  const startOfToday = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime();
  if (ts >= startOfToday) return `${Math.floor(diffMs / 3_600_000)}小时前`;
  const startOfYesterday = new Date(current.getFullYear(), current.getMonth(), current.getDate() - 1).getTime();
  if (ts >= startOfYesterday) return '昨天';
  const date = new Date(ts);
  if (date.getFullYear() === current.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
};

/** 渲染进程收到的 IPC 错误带一层前缀，这里剥掉，只留可读的中文原因。 */
export const errorText = (error: unknown) => error instanceof Error
  ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : String(error);

export const fileName = (path: string) => path.split('/').at(-1) ?? path;

export const clip = (text: string, max = 120) => text.length > max ? `${text.slice(0, max)}…` : text;

export const bytesText = (bytes: number) => bytes < 1024 ? `${bytes} B`
  : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
