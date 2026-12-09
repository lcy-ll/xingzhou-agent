import * as fs from "node:fs/promises";
import { ToolError } from "../errors.js";
import type { JsonSchema } from "../schema.js";
import { defineTool, type ToolContext } from "./index.js";
import { describeWriteFailure, persistBeforeWrite } from "./journaled-write.js";

interface EditFileInput {
  path: string;
  oldString: string;
  newString: string;
  replaceAll?: boolean;
}

const parameters: JsonSchema = {
  type: "object",
  properties: {
    path: { type: "string", minLength: 1, description: "相对项目根的文件路径" },
    oldString: { type: "string", minLength: 1, description: "要被替换的原文，默认要求全文件唯一匹配" },
    newString: { type: "string", description: "替换后的文本，可为空字符串（删除该片段）" },
    replaceAll: { type: "boolean", description: "是否替换全部匹配，默认 false（必须唯一）" },
  },
  required: ["path", "oldString", "newString"],
  additionalProperties: false,
};

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/**
 * 唯一匹配编辑：默认要求 oldString 在文件中恰好出现一次，否则拒绝写入。
 * 顺序保证：先把原内容与前后指纹持久化到备份目录，再写项目文件；
 * 写入失败或中断时按实际文件内容把记录定案为未应用 / 已应用 / 无法确认。
 */
export function createEditFileTool() {
  return defineTool<EditFileInput>({
    name: "edit_file",
    description:
      "按唯一文本片段修改文件。默认要求 oldString 全文件恰好出现一次；可传 replaceAll 处理重复片段。写入前保存原内容并记录前后状态。",
    parameters,
    async run(input, context: ToolContext) {
      const target = await context.workspace.resolve(input.path);
      context.workspace.assertWritable(target.rel);
      const stat = await fs.stat(target.abs).catch(() => null);
      if (!stat) throw new ToolError("not_found", `文件不存在：${input.path}`);
      if (!stat.isFile()) throw new ToolError("not_a_file", `不是普通文件：${input.path}`);
      if (stat.size > context.limits.maxFileBytes) {
        throw new ToolError("file_too_large", `文件超过可编辑上限 ${context.limits.maxFileBytes} 字节：${input.path}`);
      }

      const before = (await context.workspace.readText(target.rel, context.limits.maxFileBytes)).text;
      const occurrences = countOccurrences(before, input.oldString);
      if (occurrences === 0) {
        throw new ToolError("edit_no_match", `未找到要替换的文本：${JSON.stringify(input.oldString.slice(0, 120))}`, {
          path: target.rel,
        });
      }
      if (!input.replaceAll && occurrences > 1) {
        throw new ToolError(
          "edit_not_unique",
          `匹配到 ${occurrences} 处，编辑要求唯一匹配。请补充上下文使 oldString 唯一，或显式传 replaceAll: true。`,
          { path: target.rel, occurrences },
        );
      }

      const after = input.replaceAll
        ? before.split(input.oldString).join(input.newString)
        : before.slice(0, before.indexOf(input.oldString)) +
          input.newString +
          before.slice(before.indexOf(input.oldString) + input.oldString.length);
      if (after === before) {
        throw new ToolError("invalid_argument", "替换后内容与原文相同，未做修改", { path: target.rel });
      }

      const entry = await persistBeforeWrite(context, { rel: target.rel, before, after });

      let written: { bytes: number };
      try {
        written = await context.workspace.writeText(target.rel, after, context.limits.maxFileBytes);
      } catch (error) {
        const settled = await context.journal.settle(context.workspace, entry, error);
        throw new ToolError("write_failed", describeWriteFailure(settled), {
          path: target.rel,
          state: settled.state,
        });
      }

      const settled = await context.journal.settle(context.workspace, entry);
      if (settled.state !== "applied") {
        throw new ToolError(
          "write_failed",
          `写入后指纹与预期不符（记录状态 ${settled.state}），请人工核对：${target.rel}`,
          { path: target.rel, state: settled.state },
        );
      }
      context.onFileChanged({ path: target.rel, change: "modified" });

      return {
        path: target.rel,
        replacements: input.replaceAll ? occurrences : 1,
        state: settled.state,
        bytes: written.bytes,
        beforeHash: settled.beforeHash,
        afterHash: settled.afterHash,
        beforeBytes: settled.beforeBytes,
        afterBytes: settled.afterBytes,
        backupPath: settled.backupPath,
      };
    },
  });
}
