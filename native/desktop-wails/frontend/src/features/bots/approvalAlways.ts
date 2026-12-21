/** Bot 审批「始终允许」的工具白名单：按 Bot 保存在本机，后续同一工具的审批自动放行。 */

const STORAGE_KEY = 'xingzhou.bots.alwaysAllowTools';

type AlwaysAllowMap = Record<string, string[]>;

function readMap(): AlwaysAllowMap {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: AlwaysAllowMap = {};
    for (const [botId, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const tools = list
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim());
      if (tools.length > 0) out[botId] = Array.from(new Set(tools));
    }
    return out;
  } catch {
    return {};
  }
}

function writeMap(map: AlwaysAllowMap) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // 忽略受限存储错误
  }
}

/** SSH 类工具涉及远程执行与生产环境，始终需要逐次确认，不进入始终允许名单。 */
export function canAlwaysAllowTool(tool: string): boolean {
  const name = tool.trim().toLowerCase();
  return Boolean(name) && !name.startsWith('ssh_');
}

export function readAlwaysAllowTools(botId: string): string[] {
  if (!botId) return [];
  return readMap()[botId] || [];
}

export function isAlwaysAllowedTool(botId: string, tool: string): boolean {
  const name = tool.trim();
  if (!botId || !canAlwaysAllowTool(name)) return false;
  return readAlwaysAllowTools(botId).includes(name);
}

export function addAlwaysAllowTool(botId: string, tool: string): string[] {
  const name = tool.trim();
  if (!botId || !canAlwaysAllowTool(name)) return readAlwaysAllowTools(botId);
  const map = readMap();
  const next = Array.from(new Set([...(map[botId] || []), name]));
  map[botId] = next;
  writeMap(map);
  return next;
}

export function removeAlwaysAllowTool(botId: string, tool: string): string[] {
  if (!botId) return [];
  const map = readMap();
  const next = (map[botId] || []).filter((item) => item !== tool);
  if (next.length > 0) map[botId] = next;
  else delete map[botId];
  writeMap(map);
  return next;
}
