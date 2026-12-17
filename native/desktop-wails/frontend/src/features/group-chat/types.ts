/** 多 Bot 群聊的数据结构与接口类型定义。 */

import type { ApprovalRequest, ImageMeta } from '../../types';

/** 未 @ 任何成员时的回复策略：所有成员、仅在被提及时，或指定成员。 */
export interface GroupReplyMode {
  kind: 'all' | 'mentions' | 'bot';
  botId?: string;
}

/** 群聊成员 Bot 摘要。 */
export interface GroupMember {
  botId: string;
  name: string;
  modelId?: string;
  modelName?: string;
}

/** 用户消息引用的原消息或 Bot 回复摘要。 */
export interface GroupQuote {
  messageId?: string;
  turnId?: string;
  speaker: string;
  text: string;
}

/** 发送群聊消息时引用的目标消息与可选回复轮次。 */
export interface GroupReplyTo {
  messageId: string;
  turnId?: string;
}

/** 群聊摘要（侧栏列表与群聊头部展示）。 */
export interface GroupInfo {
  id: string;
  projectId: string | null;
  name: string;
  memberIds: string[];
  replyMode: GroupReplyMode;
  members: GroupMember[];
  latestPreview?: string;
  latestAt?: string;
  running?: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 单个 Bot 在群聊中的一次回复轮次。 */
export interface GroupTurn {
  id: string;
  botId: string;
  botName: string;
  modelId?: string;
  taskId?: string;
  status: string;
  text: string;
  error?: string;
  durationMs?: number;
  mentionedBy?: string;
  mentionedById?: string;
  /** 本轮是阅读哪位成员回复后的跟进发言（界面显示「某 已读 某 的回复」）。 */
  readFrom?: string;
  readFromTurnId?: string;
  /** 用户对这一轮回复的表情反馈（单个 emoji，空表示未反馈）。 */
  reaction?: string;
  files?: string[];
  pendingApproval?: ApprovalRequest | null;
  createdAt?: string;
  updatedAt?: string;
}

/** 一条用户群聊消息及其触发的各 Bot 回复。 */
export interface GroupMessage {
  id: string;
  groupId: string;
  clientMessageId?: string;
  author: 'user' | 'bot' | string;
  text: string;
  images?: ImageMeta[];
  quote?: GroupQuote | null;
  /** 自动接话达到上限时的次数，界面显示暂停提示。 */
  pausedAfter?: number;
  createdAt: string;
  turns: GroupTurn[];
}

/** 群聊详情接口返回。 */
export interface GroupDetailData {
  group: GroupInfo;
  messages: GroupMessage[];
}

/** 创建群聊参数。 */
export interface GroupCreateInput {
  projectId: string;
  name: string;
  memberIds: string[];
}

/** 更新群聊参数。 */
export interface GroupUpdatePatch {
  name?: string;
  memberIds?: string[];
  replyMode?: GroupReplyMode;
}
