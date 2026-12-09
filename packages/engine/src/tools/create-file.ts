import * as fs from "node:fs/promises";
import { ToolError } from "../errors.js";
import type { JsonSchema } from "../schema.js";
import { defineTool, type ToolContext } from "./index.js";
import { describeWriteFailure, persistBeforeWrite } from "./journaled-write.js";

interface CreateFileInput {
  path: string;
  content: string;
  overwrite?: boolean;
}

const parameters: JsonSchema = {
  type: "object",
  properties: {
    path: { type: "string", minLength: 1, description: "相对项目根的新文件路径" },
    content: { type: "string", description: "文件完整内容" },
    overwrite: { type: "boolean", description: "目标已存在时是否覆盖，默认 false" },
  },
  required: ["path", "content"],
  additionalProperties: false,
};

/**
 * 新建文件：先持久化改前状态（新增文件记录原本不存在），再写入项目文件；
 * 写入失败或中断时按实际文件内容把记录定案为未应用 / 已应用 / 无法确认。
 */
export function createCreateFileTool() {
  return defineTool<CreateFileInput>({
    name: "create_file",
    description:
      "新建文件。默认不覆盖已有文件；写入前先持久化改前快照（新增则记录原本不存在），写入失败会区分未应用与已应用。",
    parameters,
    async run(input, context: ToolContext) {
      const target = await context.workspace.resolve(input.path);
      context.workspace.assertWritable(target.rel);
      const existingStat = await fs.stat(target.abs).catch(() => null);
      if (existingStat && !input.overwrite) {
        throw new ToolError(
          "invalid_argument",
          `文件已存在：${input.path}。如需覆盖请传 overwrite: true，或改用 edit_file 做局部修改。`,
        );
      }
      if (existingStat && !existingStat.isFile()) {
        throw new ToolError("not_a_file", `目标不是普通文件：${input.path}`);
      }
      if (existingStat && existingStat.size > context.limits.maxFileBytes) {
        throw new ToolError("file_too_large", `已有文件超过上限，拒绝覆盖：${input.path}`);
      }

      const before = existingStat
        ? (await context.workspace.readText(target.rel, context.limits.maxFileBytes)).text
        : null;
      const entry = await persistBeforeWrite(context, {
        rel: target.rel,
        before,
        after: input.content,
      });

      let written: { bytes: number };
      try {
        written = await context.workspace.writeText(target.rel, input.content, context.limits.maxFileBytes);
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
      context.onFileChanged({ path: target.rel, change: settled.change });

      return {
        path: target.rel,
        change: settled.change,
        state: settled.state,
        bytes: written.bytes,
        beforeExists: settled.beforeExists,
        beforeHash: settled.beforeHash,
        afterHash: settled.afterHash,
        backupPath: settled.backupPath,
      };
    },
  });
}
