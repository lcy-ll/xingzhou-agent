/** 终端初始工作目录解析：处于项目上下文时默认落到项目目录，并迁移历史主目录记录。 */

const HOME_PATTERNS = [
  /^\/Users\/[^/]+$/,
  /^\/home\/[^/]+$/,
  /^\/root$/,
  /^[A-Za-z]:\\Users\\[^\\]+$/i,
];

/** 判断目录是否为用户主目录本身（而非其子目录）。 */
export function isHomeDirectory(cwd: string): boolean {
  const value = cwd.trim().replace(/[\\/]+$/, '');
  if (!value) return false;
  return HOME_PATTERNS.some((pattern) => pattern.test(value));
}

/** 解析终端启动目录：项目上下文优先，空目录与历史主目录迁移到项目根目录。 */
export function resolveTerminalStartCwd(requested: string | undefined, projectPath: string | undefined): string {
  const project = (projectPath || '').trim();
  const cwd = (requested || '').trim();
  if (project && (!cwd || isHomeDirectory(cwd))) return project;
  return cwd || project || '';
}

/** 新建标签默认目录：有项目上下文时进入当前项目根目录，否则沿用当前标签目录。 */
export function resolveNewTerminalCwd(projectPath: string | undefined, fallbackCwd: string | undefined): string {
  const project = (projectPath || '').trim();
  if (project) return project;
  return (fallbackCwd || '').trim();
}
