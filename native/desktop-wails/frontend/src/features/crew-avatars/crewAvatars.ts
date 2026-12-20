/** 船员小动物头像目录与本地持久化存储（按 Bot ID 实时同步到侧栏、群聊、顶栏与指挥台）。 */

import { useSyncExternalStore } from 'react';
import captainImg from '../../assets/crew/captain.png';
import engineerImg from '../../assets/crew/engineer.png';
import navigatorImg from '../../assets/crew/navigator.png';
import lookoutImg from '../../assets/crew/lookout.png';
import helmsmanImg from '../../assets/crew/helmsman.png';
import catImg from '../../assets/crew/cat.png';
import foxImg from '../../assets/crew/fox.png';
import bunnyImg from '../../assets/crew/bunny.png';
import pandaImg from '../../assets/crew/panda.png';
import capybaraImg from '../../assets/crew/capybara.png';

/** 可选船员头像标识。 */
export type CrewAvatarId =
  | 'captain'
  | 'engineer'
  | 'navigator'
  | 'lookout'
  | 'helmsman'
  | 'cat'
  | 'fox'
  | 'bunny'
  | 'panda'
  | 'capybara';

/** 单个船员头像元数据。 */
export interface CrewAvatarInfo {
  id: CrewAvatarId;
  name: string;
  role: string;
  src: string;
}

/** 全套 10 枚无背景透明高辨识度小动物船员头像。 */
export const CREW_AVATARS: CrewAvatarInfo[] = [
  { id: 'captain', name: '柴犬船长', role: '统筹 · 指挥', src: captainImg },
  { id: 'engineer', name: '青蛙轮机长', role: '工程 · 开发', src: engineerImg },
  { id: 'navigator', name: '企鹅领航员', role: '架构 · 规划', src: navigatorImg },
  { id: 'lookout', name: '猫头鹰瞭望手', role: '审查 · 排错', src: lookoutImg },
  { id: 'helmsman', name: '小鲨鱼舵手', role: '执行 · 调度', src: helmsmanImg },
  { id: 'cat', name: '蓝猫大副', role: '全能 · 吉祥物', src: catImg },
  { id: 'fox', name: '小狐狸侦察员', role: '调研 · 情报', src: foxImg },
  { id: 'bunny', name: '垂耳兔通信官', role: '文档 · 联络', src: bunnyImg },
  { id: 'panda', name: '大熊猫水手', role: '测试 · 守护', src: pandaImg },
  { id: 'capybara', name: '小猪顾问', role: '稳健 · 参谋', src: capybaraImg },
];

const CREW_MAP = new Map<CrewAvatarId, CrewAvatarInfo>(CREW_AVATARS.map((item) => [item.id, item]));
const STORAGE_KEY = 'xingzhou.botAvatars.v1';

let cache: Record<string, CrewAvatarId> | null = null;
const listeners = new Set<() => void>();

function readStore(): Record<string, CrewAvatarId> {
  if (cache) return cache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, string>;
      const clean: Record<string, CrewAvatarId> = {};
      for (const [k, v] of Object.entries(parsed || {})) {
        if (CREW_MAP.has(v as CrewAvatarId)) clean[k] = v as CrewAvatarId;
      }
      cache = clean;
      return cache;
    }
  } catch {
    // 忽略本地存储读取异常
  }
  cache = {};
  return cache;
}

function emitChange() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 按 Bot ID 生成稳定的默认船员头像 ID。 */
export function getDefaultCrewAvatarId(botId: string): CrewAvatarId {
  if (!botId) return 'captain';
  let hash = 0;
  for (let i = 0; i < botId.length; i++) {
    hash = (hash * 31 + botId.charCodeAt(i)) >>> 0;
  }
  return CREW_AVATARS[hash % CREW_AVATARS.length].id;
}

/** 获取指定 Bot 当前使用的船员头像 ID（未手动指定时返回稳定默认值）。 */
export function getBotAvatarId(botId: string): CrewAvatarId {
  const saved = readStore()[botId];
  return saved && CREW_MAP.has(saved) ? saved : getDefaultCrewAvatarId(botId);
}

/** 根据头像 ID 获取元数据。 */
export function getCrewAvatarInfo(avatarId: CrewAvatarId): CrewAvatarInfo {
  return CREW_MAP.get(avatarId) || CREW_AVATARS[0];
}

/** 保存指定 Bot 的船员头像并广播更新。 */
export function setBotAvatarId(botId: string, avatarId: CrewAvatarId): void {
  if (!botId || !CREW_MAP.has(avatarId)) return;
  const next = { ...readStore(), [botId]: avatarId };
  cache = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 忽略存储写入异常
  }
  emitChange();
}

/** 响应式读取指定 Bot 的船员头像信息。 */
export function useBotAvatar(botId?: string | null): CrewAvatarInfo {
  const store = useSyncExternalStore(subscribe, readStore, readStore);
  const id = botId ? (store[botId] || getDefaultCrewAvatarId(botId)) : 'captain';
  return getCrewAvatarInfo(id);
}
