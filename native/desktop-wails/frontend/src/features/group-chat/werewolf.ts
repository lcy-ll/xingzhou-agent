/** 群聊 AI 狼人杀的前端类型与接口封装：对局状态、时间线与开始/停止方法。 */

import { engineCall } from '../../bridge';

/** 座位信息（旁观者视角直接包含身份）。 */
export interface WerewolfSeat {
  seat: number;
  botId: string;
  name: string;
  role: 'wolf' | 'seer' | 'witch' | 'hunter' | 'villager' | string;
  roleLabel: string;
  alive: boolean;
}

/** 对局时间线上的一条记录。 */
export interface WerewolfLine {
  seq: number;
  at: string;
  day: number;
  phase: string;
  kind: 'narration' | 'action' | 'speech' | 'vote' | 'result' | 'thought' | string;
  seat?: number;
  name?: string;
  role?: string;
  text: string;
  target?: number;
  targetName?: string;
  public: boolean;
  /** 该轮发言或行动的实际用时（毫秒）。 */
  durationMs?: number;
}

/** 一局狼人杀的完整快照。 */
export interface WerewolfGame {
  id: string;
  groupId: string;
  groupName: string;
  status: 'running' | 'finished' | 'cancelled' | 'failed' | string;
  winner?: string;
  winnerLabel?: string;
  day: number;
  night: boolean;
  phase: string;
  phaseLabel: string;
  seats: WerewolfSeat[];
  activeSeat?: number;
  waiting: boolean;
  lines: WerewolfLine[];
  error?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

/** 读取本群最新一局狼人杀，没有对局时返回 null。 */
export function getWerewolf(groupId: string): Promise<WerewolfGame | null> {
  return engineCall<WerewolfGame | null>('bot.werewolf.get', { groupId });
}

/** 在未绑定项目的群聊里开始一局新狼人杀。 */
export function startWerewolf(groupId: string): Promise<WerewolfGame> {
  return engineCall<WerewolfGame>('bot.werewolf.start', { groupId });
}

/** 停止进行中的狼人杀对局。 */
export function stopWerewolf(groupId: string): Promise<WerewolfGame> {
  return engineCall<WerewolfGame>('bot.werewolf.stop', { groupId });
}

/** 身份展示用的简短标签。 */
export const WEREWOLF_ROLE_LABEL: Record<string, string> = {
  wolf: '狼人',
  seer: '预言家',
  witch: '女巫',
  hunter: '猎人',
  villager: '平民',
};
