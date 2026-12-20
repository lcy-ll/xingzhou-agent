/** 多 Bot 群聊的数据结构与接口类型定义。 */

import type { ApprovalRequest, ImageMeta } from '../../types';

/** 未 @ 任何成员时的回复策略：所有成员、仅在被提及时，或指定成员。 */
export interface GroupReplyMode {
  kind: 'all' | 'mentions' | 'bot';
  botId?: string;
}

import type { BotAvatar } from '../bots/types';

/** 群聊成员 Bot 摘要。 */
export interface GroupMember {
  botId: string;
  name: string;
  handle?: string;
  modelId?: string;
  modelName?: string;
  avatar?: BotAvatar;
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

/** 群聊的顺序讨论设置：开启后每次提问按 order 顺序轮流发言，共 rounds 轮。 */
export interface GroupDiscussion {
  enabled: boolean;
  /** sequential：按顺序轮流发言；independent：首轮各自独立作答，后续轮次再按顺序讨论。 */
  mode?: 'sequential' | 'independent';
  order: string[];
  rounds: number;
}

/** 讨论成员在回复末尾声明的结构化立场；缺失或格式错误时视为没有立场。 */
export interface GroupStance {
  kind: 'propose' | 'agree' | 'disagree' | 'abstain' | string;
  proposalId?: string;
  proposal?: string;
  summary?: string;
}

/** 群聊摘要（侧栏列表与群聊头部展示）。 */
export interface GroupInfo {
  id: string;
  projectId: string | null;
  name: string;
  memberIds: string[];
  replyMode: GroupReplyMode;
  discussion: GroupDiscussion;
  members: GroupMember[];
  latestPreview?: string;
  latestAt?: string;
  running?: boolean;
  /** 强制压缩后的群聊上下文摘要；未压缩过时为空。 */
  compactedSummary?: string;
  /** 已被摘要覆盖的最后一条消息 ID。 */
  compactedBeforeId?: string;
  /** 摘要累计覆盖的消息条数。 */
  compactedMessages?: number;
  compactedAt?: string;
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
  /** 顺序讨论中该轮次属于第几轮、第几位发言以及每轮总人数（普通群聊为空）。 */
  discussionRound?: number;
  discussionPosition?: number;
  discussionTotal?: number;
  stance?: GroupStance;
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
  /** 这条消息触发的是一次按顺序轮流发言的讨论。 */
  discussion?: boolean;
  discussionMode?: 'sequential' | 'independent' | string;
  discussionPaused?: boolean;
  discussionOutcome?: 'consensus' | 'different_views' | 'ended' | string;
  conclusion?: string;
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
  discussion?: GroupDiscussion;
}

/** 更新群聊参数。 */
export interface GroupUpdatePatch {
  name?: string;
  memberIds?: string[];
  replyMode?: GroupReplyMode;
  discussion?: GroupDiscussion;
}
