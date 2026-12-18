/** 多 Bot 协作步骤简报消息的识别与摘要解析：把给 Bot 的内部指令整理为简洁的折叠行，避免大段内部文本干扰阅读。 */

import type { MessageRecord } from './types';

// 历史消息没有显式 teamBrief 标记，按协作简报固定结构兜底识别。
const LEGACY_TEAM_BRIEF = /^用户指令\n[\s\S]*\n协作分工/;

/** 判断一条消息是否为协作步骤简报（优先看显式标记，旧档案按文本结构兜底）。 */
export function isTeamBriefMessage(message: Pick<MessageRecord, 'role' | 'text' | 'teamBrief'>) {
  if (message.role !== 'user') return false;
  if (message.teamBrief) return true;
  return LEGACY_TEAM_BRIEF.test((message.text || '').replace(/\r\n/g, '\n'));
}

/** 协作简报摘要：步骤类型、协作目标与用户追加的补充指令。 */
export interface TeamBriefMeta {
  label: string;
  goal: string;
  supplement: string;
}

/** 从协作简报文本中提取展示摘要。 */
export function parseTeamBrief(text: string): TeamBriefMeta {
  const source = (text || '').replace(/\r\n/g, '\n');
  const lines = source.split('\n');
  const goal = (lines[1] || '').trim();
  let label = '协作步骤';
  const round = source.match(/协作分工（第\s*(\d+)\s*轮(返工修复|复核|审查)）/);
  if (round) label = `第 ${round[1]} 轮${round[2] === '返工修复' ? '返工修复' : '审查'}`;
  else if (source.includes('只读调查')) label = '只读调查';
  else if (source.includes('独立只读复核') || source.includes('独立只读审查')) label = '独立审查';
  else if (source.includes('独立评议')) label = '独立评议';
  else if (source.includes('根据用户指令负责开发') || source.includes('你是本次协作的开发者')) label = '开发实施';
  const supplement = source.match(/\n用户补充指令\n([\s\S]*)$/);
  let supplementText = supplement ? supplement[1].trim() : '';
  if (!supplementText) {
    const notes = source.match(/\n用户补充要求\n<user_notes>\n([\s\S]*?)\n<\/user_notes>/);
    if (notes) {
      supplementText = notes[1]
        .split('\n')
        .map((line) => line.replace(/^-\s*/, '').trim())
        .filter(Boolean)
        .join('；');
    }
  }
  return { label, goal, supplement: supplementText };
}

/** 协作简报中的一个分节：标题与对应正文。 */
export interface TeamBriefSection {
  title: string;
  body: string;
}

// 引擎 teamBrief 生成的固定分节标题：用户指令 / 隔离工作区 / 人工返工意见 / 用户补充指令 / 协作分工 / 各类报告与上轮复核意见。
const SECTION_TITLE = /^(?:用户指令|隔离工作区|人工返工意见|用户补充指令|用户补充要求|协作分工(?:（[^）]*）)?|(?:调查|实现|复核)报告\s*·\s*.+|上轮(?:复核|审查)意见\s*·\s*.+)$/;

/** 按固定分节标题把协作简报拆成多个「标题 + 正文」段落，供界面用清晰的层级展示。 */
export function splitTeamBrief(text: string): TeamBriefSection[] {
  const lines = (text || '').replace(/\r\n/g, '\n').split('\n');
  const sections: TeamBriefSection[] = [];
  let current: { title: string; lines: string[] } | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (SECTION_TITLE.test(trimmed)) {
      if (current) sections.push({ title: current.title, body: current.lines.join('\n').trim() });
      current = { title: trimmed, lines: [] };
      continue;
    }
    if (!current) {
      if (!trimmed) continue;
      current = { title: '', lines: [] };
    }
    current.lines.push(line);
  }
  if (current) sections.push({ title: current.title, body: current.lines.join('\n').trim() });
  return sections.filter((section) => section.title || section.body);
}
