export const time = (at: string) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });

/** 渲染进程收到的 IPC 错误带一层前缀，这里剥掉，只留可读的中文原因。 */
export const errorText = (error: unknown) => error instanceof Error
  ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : String(error);

export const fileName = (path: string) => path.split('/').at(-1) ?? path;

export const clip = (text: string, max = 120) => text.length > max ? `${text.slice(0, max)}…` : text;

export const bytesText = (bytes: number) => bytes < 1024 ? `${bytes} B`
  : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
