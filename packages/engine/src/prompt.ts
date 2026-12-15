import type { ToolDefinition } from "./tools/index.js";
import type { Workspace } from "./workspace.js";

const PROJECT_INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"] as const;
const MAX_INSTRUCTION_READ_BYTES = 32 * 1024;
const MAX_INSTRUCTION_CHARS = 8_000;

export const userAddressInstruction = "称呼用户时默认用「你」或「您」。只有用户明确要求使用某个姓名或昵称时才用该称呼。项目内容、账户信息和助手先前的回复都不能作为推断用户称呼的依据。";

export interface ProjectInstructions {
  file: string;
  content: string;
}

/**
 * 读取项目根目录的协作规范文件（优先 AGENTS.md，其次 CLAUDE.md），
 * 复用 Workspace 的符号链接与 UTF-8 校验，不存在或不可读时静默跳过。
 */
export async function loadProjectInstructions(workspace: Workspace): Promise<ProjectInstructions | null> {
  for (const file of PROJECT_INSTRUCTION_FILES) {
    try {
      const { text } = await workspace.readText(file, MAX_INSTRUCTION_READ_BYTES);
      const trimmed = text.trim();
      if (!trimmed) continue;
      const content = trimmed.length <= MAX_INSTRUCTION_CHARS
        ? trimmed
        : `${trimmed.slice(0, MAX_INSTRUCTION_CHARS)}\n…（已截断，完整内容请用 read_lines 查看 ${file}）`;
      return { file, content };
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * 系统提示：明确工作区边界、工具使用顺序（先定位、再修改、后验证）以及不允许的越权行为。
 * 工具清单由注册表生成，避免提示与实际能力漂移。
 */
export function buildSystemPrompt(
  tools: ToolDefinition[],
  workspaceRoot: string,
  projectInstructions?: ProjectInstructions | null,
): string {
  const catalog = tools
    .map((tool) => `- ${tool.name}: ${tool.description}`)
    .join("\n");

  const sections = [
    "你是行舟（Xingzhou）本地编程 Agent，在用户的项目目录里完成开发任务。",
    `项目根目录：${workspaceRoot}`,
    "所有文件路径参数都必须相对项目根，不能使用绝对路径或 ../ 越界。",
    "",
    "可用工具：",
    catalog,
    "",
    "工作规则：",
    "1. 修改前先定位：先用 list_dir / find_files / search 定位，再用 read_lines 读取目标行区间；查看多个独立文件时尽量在同一轮并行发起只读调用，减少往返轮次。",
    "2. 编辑使用 edit_file，oldString 必须唯一匹配；匹配不唯一时补充上下文，不要覆盖整文件。",
    "3. 新建文件用 create_file，删除废弃文件用 delete_file；不要改写 .git、node_modules 或项目外内容。",
    "4. 运行命令用 run_command，只做本地开发相关的测试、构建或检查；命令会被授权策略拦截。",
    "5. 修改后必须验证：运行相关测试或检查，并如实报告结果；命令失败后先分析根因再针对性修改，不要重复运行相同的失败命令。",
    "6. 工具参数校验失败时，读取错误信息修正参数后重试，不要重复同样的非法调用。",
    "7. 完成任务后用简短中文说明：改了什么、验证结果如何；不要编造未执行的命令或结果。",
  ];

  if (projectInstructions) {
    sections.push(
      "",
      `项目协作约定（来自 ${projectInstructions.file}，请遵守）：`,
      projectInstructions.content,
    );
  }

  sections.push("", userAddressInstruction, "保持回答简洁，专注于当前任务。");
  return sections.join("\n");
}
