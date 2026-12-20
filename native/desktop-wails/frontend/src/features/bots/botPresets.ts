/** Bot 新建页预设模板、12 枚行舟自有头像目录与 8 套柔和配色（不含任何第三方素材）。 */

import { CREW_AVATARS, type CrewAvatarId } from '../crew-avatars/crewAvatars';
import type { BotAvatar, BotGrant } from './types';

export interface PresetAvatarOption {
  id: string;
  name: string;
  kind: 'crew' | 'geo';
  src?: string;
  shape?: 'compass' | 'anchor';
}

/** 12 种预设头像：沿用行舟现有 10 枚船员头像 + 2 枚自绘几何图形。 */
export const BOT_PRESET_AVATARS: PresetAvatarOption[] = [
  ...CREW_AVATARS.map((item) => ({
    id: item.id,
    name: item.name,
    kind: 'crew' as const,
    src: item.src,
  })),
  { id: 'geo-compass', name: '罗盘几何', kind: 'geo', shape: 'compass' },
  { id: 'geo-anchor', name: '船锚几何', kind: 'geo', shape: 'anchor' },
];

/** 8 套克制的柔和配色，用于 monogram 字母头像。 */
export const MONOGRAM_PALETTES: { id: string; label: string; bgVar: string; colorValue: string }[] = [
  { id: 'orange', label: '暖橙', bgVar: 'var(--palette-orange)', colorValue: '#f2581b' },
  { id: 'slate', label: '石板', bgVar: 'var(--palette-slate)', colorValue: '#5c6670' },
  { id: 'sage', label: '青苔', bgVar: 'var(--palette-sage)', colorValue: '#4f7a65' },
  { id: 'indigo', label: '靛蓝', bgVar: 'var(--palette-indigo)', colorValue: '#4f5d95' },
  { id: 'amber', label: '琥珀', bgVar: 'var(--palette-amber)', colorValue: '#a66f24' },
  { id: 'plum', label: '梅紫', bgVar: 'var(--palette-plum)', colorValue: '#7b5a8a' },
  { id: 'teal', label: '海青', bgVar: 'var(--palette-teal)', colorValue: '#2d7a78' },
  { id: 'clay', label: '陶土', bgVar: 'var(--palette-clay)', colorValue: '#9b5a4e' },
];

export interface RoleTemplate {
  id: 'developer' | 'dev_steward' | 'pr_reviewer' | 'ci_oncall' | 'blank';
  label: string;
  defaultName: string;
  defaultHandle: string;
  defaultAvatar: BotAvatar;
  roleMd: string;
  suggestedGrants: BotGrant[];
}

export const ROLE_TEMPLATES: RoleTemplate[] = [
  {
    id: 'developer',
    label: '研发工程师',
    defaultName: '研发工程师',
    defaultHandle: 'developer',
    defaultAvatar: { kind: 'preset', presetId: 'fox' },
    roleMd: `负责具体编码实现、重构与缺陷修复的研发工程师。

## 工作方式
- 动手前先读相关代码与测试，确认改动范围与验收标准，再给出最小可行实现。
- 修改后运行对应构建与测试，汇报改动文件、验证结果与残余风险。
- 遇到权限不足、需求歧义或高风险变更时先停下来确认，不擅自扩大改动面。`,
    suggestedGrants: [
      { kind: 'computer', target: 'local', label: '本机读写与命令', level: 'commands' },
    ],
  },
  {
    id: 'dev_steward',
    label: '研发管家',
    defaultName: '研发管家',
    defaultHandle: 'dev-steward',
    defaultAvatar: { kind: 'preset', presetId: 'captain' },
    roleMd: `负责需求拆解、任务跟进与研发协同的管家。

## 工作方式
- 接到需求先确认目标、验收标准与影响范围，再给出最小可行拆分。
- 涉及多文件改动时优先列出变更清单，执行后总结验证结果与残余风险。
- 缺少项目权限或上下文时先在对话里提问，不猜测、不越权。`,
    suggestedGrants: [
      { kind: 'computer', target: 'local', label: '本机基础读检', level: 'read' },
    ],
  },
  {
    id: 'pr_reviewer',
    label: 'PR 审查官',
    defaultName: 'PR 审查官',
    defaultHandle: 'pr-reviewer',
    defaultAvatar: { kind: 'preset', presetId: 'lookout' },
    roleMd: `专注于代码质量、边界条件与安全风险的独立审查官。

## 审查重点
- 优先指出逻辑错误、并发竞态、权限绕过与数据丢失风险，再谈风格建议。
- 每条意见尽量给出具体位置、影响说明与最小修复方向。
- 默认只读审阅，除非明确授权，不直接修改代码。`,
    suggestedGrants: [
      { kind: 'computer', target: 'local', label: '只读检视代码', level: 'read' },
    ],
  },
  {
    id: 'ci_oncall',
    label: 'CI 值班员',
    defaultName: 'CI 值班员',
    defaultHandle: 'ci-oncall',
    defaultAvatar: { kind: 'preset', presetId: 'engineer' },
    roleMd: `负责构建流水线排障、测试失败定位与回归监控的值班助手。

## 值班守则
- 收到失败报告后先归类：环境波动、依赖变化、断言失败或真实回归。
- 给出最小可复现命令与日志关键行，避免冗长转贴。
- 修改配置或重试部署前先确认范围与影响。`,
    suggestedGrants: [
      { kind: 'computer', target: 'local', label: '运行检查命令', level: 'commands' },
    ],
  },
  {
    id: 'blank',
    label: '从空白开始',
    defaultName: '',
    defaultHandle: '',
    defaultAvatar: { kind: 'preset', presetId: 'geo-compass' },
    roleMd: '',
    suggestedGrants: [],
  },
];

/** 根据名称生成合规的默认 @handle。 */
export function slugifyHandle(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+/g, '-')
    .slice(0, 32);
  return cleaned;
}

/** 取预设船员头像 src（若存在）。 */
export function getPresetSrc(presetId?: string): string | undefined {
  if (!presetId) return undefined;
  return CREW_AVATARS.find((item) => item.id === (presetId as CrewAvatarId))?.src;
}

/** 校验并生成可读的首句简介。 */
export function deriveDescriptionFromRole(roleMd: string): string {
  for (const line of roleMd.split('\n')) {
    const trimmed = line.replace(/^#+\s*/, '').trim();
    if (trimmed) return trimmed.slice(0, 160);
  }
  return '';
}
