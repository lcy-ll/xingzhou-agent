/** 内置工作流模板、YAML 序列化器与轻量元数据摘要解析。 */

import type { WorkflowDefinition, WorkflowStep } from './types';

export interface WorkflowTemplate {
  id: string;
  name: string;
  shortName: string;
  tag: string;
  description: string;
  stepsCount: number;
  gateCount: number;
  yaml: string;
}

export const WORKFLOW_TEMPLATES: WorkflowTemplate[] = [
  {
    id: 'req-review',
    name: '需求整理与审核',
    shortName: '需求审核',
    tag: '通用规划',
    description: '先收集需求与背景，自动整理执行方案，由你审阅把关（可打回修改），确认后输出最终方案。',
    stepsCount: 4,
    gateCount: 2,
    yaml: `format: 2
name: 需求整理与审核
short_name: 需求审核
description: 收集需求、整理方案、人工审阅并确认完成
limits:
  sendBack: 3
  maxRounds: 30
  maxDurationMinutes: 240
  maxParallel: 2
steps:
  - id: collect
    name: 收集需求
    mode: input
    input:
      placeholder: 请描述你希望完成的任务、目标结果、相关背景和任何限制。
      required: true
    outcomes:
      - name: 提交需求
        to: plan
  - id: plan
    name: 整理方案
    mode: auto
    handIn: document
    permission: read
    prompt: |
      根据用户提供的需求和背景，梳理清晰的目标、边界约束、实现步骤与验收标准。
      输出结构化方案文档，标注关键风险与待确认项。
    outcomes:
      - name: 完成整理
        to: review
  - id: review
    name: 审核方案
    mode: review
    reviewOf: plan
    outcomes:
      - name: 通过
        to: finalize
      - name: 需要修改
        to: plan
  - id: finalize
    name: 确认完成
    mode: auto
    handIn: note
    permission: read
    prompt: |
      根据已通过的方案汇总最终执行清单与下一步行动建议，简洁明确地交付给用户。
    outcomes:
      - name: 完成
        to: end
`,
  },
  {
    id: 'dev-review',
    name: '功能开发与代码审查',
    shortName: '开发审查',
    tag: '研发交付',
    description: '先分析代码库并设计改动，再编码实现与自测验证，最后由你审查代码，不满意可打回返工。',
    stepsCount: 4,
    gateCount: 1,
    yaml: `format: 2
name: 功能开发与代码审查
short_name: 开发审查
description: 方案分析、编码实现、自测验证与人工代码审查
limits:
  sendBack: 3
  maxRounds: 40
  maxDurationMinutes: 360
  maxParallel: 2
steps:
  - id: design
    name: 分析与设计
    mode: auto
    handIn: note
    permission: read
    prompt: |
      阅读相关源码与上下文，明确涉及的文件、接口改动与边界情况。
      给出精简清晰的实现计划，不直接修改代码。
    outcomes:
      - name: 设计完成
        to: implement
  - id: implement
    name: 实现改动
    mode: auto
    handIn: note
    permission: auto_review
    prompt: |
      严格按设计方案完成代码改动，保持改动最小且风格一致。
      完成后列出修改文件清单与关键改动说明。
    outcomes:
      - name: 实现完成
        to: verify
  - id: verify
    name: 编译与测试
    mode: auto
    handIn: note
    permission: auto_review
    prompt: |
      运行项目构建、类型检查与相关单元测试，确认无回归问题。
      如果测试失败，记录完整报错原因。
    outcomes:
      - name: 验证通过
        to: review
      - name: 验证失败
        to: implement
  - id: review
    name: 代码审查
    mode: review
    reviewOf: implement
    outcomes:
      - name: 审查通过
        to: end
      - name: 打回修改
        to: implement
`,
  },
  {
    id: 'bugfix-loop',
    name: 'Bug 排查与修复',
    shortName: '缺陷修复',
    tag: '问题定位',
    description: '先定位根因与复现路径，再实施最小化修复并补充回归验证，最后人工确认关闭。',
    stepsCount: 3,
    gateCount: 1,
    yaml: `format: 2
name: Bug 排查与修复
short_name: 缺陷修复
description: 定位根因、最小化修复并回归验证
limits:
  sendBack: 3
  maxRounds: 30
  maxDurationMinutes: 240
  maxParallel: 2
steps:
  - id: diagnose
    name: 复现与定位
    mode: auto
    handIn: note
    permission: read
    prompt: |
      分析报错信息与相关源码，定位问题的直接原因与根本原因。
      说明复现条件、影响范围与建议的最小修复方案。
    outcomes:
      - name: 定位完成
        to: fix
  - id: fix
    name: 修复与验证
    mode: auto
    handIn: note
    permission: auto_review
    prompt: |
      按定位结论实施最小化修复，补充或运行对应测试验证问题已消除且未引入新回归。
    outcomes:
      - name: 修复完成
        to: confirm
  - id: confirm
    name: 验收确认
    mode: review
    reviewOf: fix
    outcomes:
      - name: 确认关闭
        to: end
      - name: 仍需调整
        to: fix
`,
  },
  {
    id: 'parallel-research',
    name: '多角度并行调研',
    shortName: '并行调研',
    tag: '并行分支',
    description: '明确调研范围后，同时从技术方案、风险边界两个维度并行分析，汇总成对比结论供你拍板。',
    stepsCount: 5,
    gateCount: 1,
    yaml: `format: 2
name: 多角度并行调研
short_name: 并行调研
description: 拆解范围、并行多维分析并汇总对比报告
limits:
  sendBack: 2
  maxRounds: 30
  maxDurationMinutes: 240
  maxParallel: 3
steps:
  - id: scope
    name: 明确调研范围
    mode: auto
    handIn: note
    permission: read
    prompt: |
      提炼本次调研的核心问题、评估维度与成功标准，为后续并行分析做好拆分。
    outcomes:
      - name: 开始并行调研
        to:
          - tech_analysis
          - risk_analysis
  - id: tech_analysis
    name: 技术与可行性分析
    mode: auto
    handIn: note
    permission: read
    prompt: |
      聚焦技术架构、实现成本、依赖条件与扩展性，整理关键发现与可行方案对比。
    outcomes:
      - name: 完成分析
        to: synthesize
  - id: risk_analysis
    name: 风险与体验评估
    mode: auto
    handIn: note
    permission: read
    prompt: |
      聚焦潜在风险、边界场景、维护成本与用户体验影响，列出必须规避的问题与缓解策略。
    outcomes:
      - name: 完成评估
        to: synthesize
  - id: synthesize
    name: 汇总决策报告
    mode: auto
    handIn: document
    permission: read
    prompt: |
      综合前述并行分析结果，形成结构化的方案对比表与推荐结论，清晰标明取舍依据。
    outcomes:
      - name: 汇总完成
        to: decision
  - id: decision
    name: 审阅与拍板
    mode: review
    reviewOf: synthesize
    outcomes:
      - name: 采纳方案
        to: end
      - name: 补充调研
        to: synthesize
`,
  },
  {
    id: 'refactor-audit',
    name: '重构与安全审计',
    shortName: '重构审计',
    tag: '质量加固',
    description: '先盘点代码异味与安全隐患，再分步重构与回归检查，最终输出变更审计报告。',
    stepsCount: 4,
    gateCount: 1,
    yaml: `format: 2
name: 重构与安全审计
short_name: 重构审计
description: 现状审计、安全重构、回归检查与人工把关
limits:
  sendBack: 2
  maxRounds: 35
  maxDurationMinutes: 300
  maxParallel: 2
steps:
  - id: audit
    name: 现状与隐患盘点
    mode: auto
    handIn: note
    permission: read
    prompt: |
      检查目标模块的代码结构、重复逻辑、边界异常处理与潜在安全/并发隐患，按优先级列出整改清单。
    outcomes:
      - name: 盘点完成
        to: refactor
  - id: refactor
    name: 实施重构
    mode: auto
    handIn: note
    permission: auto_review
    prompt: |
      按整改清单逐项重构，不改变既有对外行为，确保代码清晰、职责单一且注释得当。
    outcomes:
      - name: 重构完成
        to: regression
  - id: regression
    name: 回归与安全复核
    mode: auto
    handIn: note
    permission: auto_review
    prompt: |
      运行构建与测试套件，逐条复核整改清单与安全隐患是否已完全消除。
    outcomes:
      - name: 复核通过
        to: signoff
      - name: 发现遗漏
        to: refactor
  - id: signoff
    name: 最终确认
    mode: review
    reviewOf: refactor
    outcomes:
      - name: 确认交付
        to: end
      - name: 继续打磨
        to: refactor
`,
  },
];

/** 格式化 YAML 单行标量字符串：包含特殊字符时加双引号转义。 */
function yamlScalar(raw: string): string {
  const s = raw ?? '';
  if (s === '') return '""';
  const needsQuote =
    /[:#[\]{}&*!|>'"%@`,?]/.test(s) ||
    /^\s|\s$/.test(s) ||
    /^(true|false|yes|no|null|~|-|\d+(\.\d+)?)$/i.test(s) ||
    s.includes('\n');
  if (!needsQuote) return s;
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
}

/** 格式化可能多行的字段（如 prompt）：多行用 `|` 块标量，单行用标量。 */
function pushMultiline(lines: string[], indent: string, key: string, value: string): void {
  const trimmed = (value || '').replace(/\r\n/g, '\n').trimEnd();
  if (!trimmed) return;
  if (!trimmed.includes('\n')) {
    lines.push(`${indent}${key}: ${yamlScalar(trimmed)}`);
    return;
  }
  lines.push(`${indent}${key}: |`);
  for (const line of trimmed.split('\n')) {
    lines.push(line ? `${indent}  ${line}` : '');
  }
}

/** 将结构化 WorkflowDefinition 序列化为干净的 Kettu format 2 YAML。 */
export function serializeWorkflowYaml(def: WorkflowDefinition): string {
  const lines: string[] = [];
  lines.push(`format: ${def.format && def.format > 0 ? def.format : 2}`);
  lines.push(`name: ${yamlScalar(def.name || '未命名工作流')}`);
  if (def.shortName?.trim()) lines.push(`short_name: ${yamlScalar(def.shortName.trim())}`);
  if (def.description?.trim()) lines.push(`description: ${yamlScalar(def.description.trim())}`);
  if (def.when?.trim()) lines.push(`when: ${yamlScalar(def.when.trim())}`);

  const limits = def.limits || { sendBack: 3, maxRounds: 500, maxDurationMinutes: 10080, maxParallel: 3 };
  lines.push('limits:');
  lines.push(`  sendBack: ${limits.sendBack ?? 3}`);
  lines.push(`  maxRounds: ${limits.maxRounds ?? 500}`);
  lines.push(`  maxDurationMinutes: ${limits.maxDurationMinutes ?? 10080}`);
  lines.push(`  maxParallel: ${limits.maxParallel ?? 3}`);

  lines.push('steps:');
  for (const step of def.steps || []) {
    serializeStep(lines, step);
  }
  return `${lines.join('\n')}\n`;
}

function serializeStep(lines: string[], step: WorkflowStep): void {
  lines.push(`  - id: ${yamlScalar(step.id || 'step')}`);
  if (step.name?.trim()) lines.push(`    name: ${yamlScalar(step.name.trim())}`);
  const mode = step.mode || 'auto';
  lines.push(`    mode: ${mode}`);
  if (step.handIn && step.handIn !== 'note') {
    lines.push(`    handIn: ${step.handIn}`);
  } else if (mode === 'auto' || mode === 'collab') {
    lines.push(`    handIn: ${step.handIn || 'note'}`);
  }
  if (step.role?.trim()) lines.push(`    role: ${yamlScalar(step.role.trim())}`);
  if (step.hint?.trim()) lines.push(`    hint: ${yamlScalar(step.hint.trim())}`);
  if (step.reviewOf?.trim()) lines.push(`    reviewOf: ${yamlScalar(step.reviewOf.trim())}`);
  if (step.permission?.trim()) lines.push(`    permission: ${yamlScalar(step.permission.trim())}`);
  if (step.modelHint?.trim()) lines.push(`    model_hint: ${yamlScalar(step.modelHint.trim())}`);
  if (step.model?.trim()) lines.push(`    model: ${yamlScalar(step.model.trim())}`);
  if (step.effort?.trim()) lines.push(`    effort: ${yamlScalar(step.effort.trim())}`);
  if (step.agent?.trim()) lines.push(`    agent: ${yamlScalar(step.agent.trim())}`);
  if (step.host?.trim()) lines.push(`    host: ${yamlScalar(step.host.trim())}`);
  if (step.project?.trim()) lines.push(`    project: ${yamlScalar(step.project.trim())}`);

  if (step.input && (step.input.placeholder || step.input.required || step.input.allowAttachments || (step.input.choices && step.input.choices.length > 0))) {
    lines.push('    input:');
    if (step.input.placeholder?.trim()) lines.push(`      placeholder: ${yamlScalar(step.input.placeholder.trim())}`);
    if (step.input.required) lines.push('      required: true');
    if (step.input.allowAttachments) lines.push('      allow_attachments: true');
    if (step.input.choices && step.input.choices.length > 0) {
      lines.push('      choices:');
      for (const ch of step.input.choices) {
        if (ch.trim()) lines.push(`        - ${yamlScalar(ch.trim())}`);
      }
    }
  }

  if (step.prompt?.trim()) {
    pushMultiline(lines, '    ', 'prompt', step.prompt);
  }

  const outcomes = (step.outcomes || []).filter((o) => o.name?.trim() || (o.to && o.to.length > 0));
  if (outcomes.length > 0) {
    lines.push('    outcomes:');
    for (const oc of outcomes) {
      lines.push(`      - name: ${yamlScalar(oc.name?.trim() || '完成')}`);
      const targets = (oc.to || []).filter(Boolean);
      if (targets.length <= 1) {
        lines.push(`        to: ${yamlScalar(targets[0] || 'end')}`);
      } else {
        lines.push('        to:');
        for (const t of targets) {
          lines.push(`          - ${yamlScalar(t)}`);
        }
      }
      if (oc.limit && oc.limit > 0) {
        lines.push(`        limit: ${oc.limit}`);
      }
    }
  }
}

export interface WorkflowYamlSummary {
  description: string;
  stepCount: number;
  gateCount: number;
  hasParallel: boolean;
}

/** 轻量同步解析 YAML 摘要（供工作流库卡片快速显示步数、人工确认数、并行标记和描述）。 */
export function summarizeWorkflowYaml(yaml: string): WorkflowYamlSummary {
  if (!yaml) return { description: '', stepCount: 0, gateCount: 0, hasParallel: false };
  const descMatch = yaml.match(/^description:\s*(.+)$/m);
  let description = descMatch ? descMatch[1].trim() : '';
  if ((description.startsWith('"') && description.endsWith('"')) || (description.startsWith("'") && description.endsWith("'"))) {
    description = description.slice(1, -1);
  }
  const stepMatches = yaml.match(/^\s{2}-\s+id:\s*\S+/gm);
  const stepCount = stepMatches ? stepMatches.length : 0;
  const gateMatches = yaml.match(/^\s+mode:\s*(input|review|collab)\b/gm);
  const gateCount = gateMatches ? gateMatches.length : 0;
  // 检测 outcomes 下是否存在多目标列表（to:\n          - xxx\n          - yyy）
  const hasParallel = /to:\s*\n(?:\s+-\s+\S+\s*\n){2,}/.test(yaml);
  return { description, stepCount, gateCount, hasParallel };
}
