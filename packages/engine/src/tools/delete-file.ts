import * as fs from "node:fs/promises";
import { ToolError } from "../errors.js";
import type { JsonSchema } from "../schema.js";
import { defineTool, type ToolContext } from "./index.js";
import { describeWriteFailure, persistBeforeWrite } from "./journaled-write.js";

interface DeleteFileInput {
  path: string;
}

const parameters: JsonSchema = {
  type: "object",
  properties: {
    path: { type: "string", minLength: 1, description: "相对项目根的待删除文件路径" },
  },
  required: ["path"],
  additionalProperties: false,
};

/**
 * 删除项目内文本文件：先持久化改前备份与清单（afterHash=null），再删除文件；
 * 撤销时可无损重建原文件。拒绝目录、符号链接、受保护路径、超大文件与非 UTF-8 文件。
 */
export function createDeleteFileTool() {
  return defineTool<DeleteFileInput>({
    name: "delete_file",
    description:
      "删除项目内的单个文本文件。删除前先持久化原内容备份和记录清单，支持撤销恢复；不允许删除目录、符号链接或 .git/node_modules 中的文件。",
    parameters,
    async run(input, context: ToolContext) {
      const target = await context.workspace.resolve(input.path);
      context.workspace.assertWritable(target.rel);
      const lstat = await fs.lstat(target.abs).catch(() => null);
      if (!lstat) throw new ToolError("not_found", `文件不存在：${input.path}`);
      if (lstat.isSymbolicLink()) {
        throw new ToolError("path_escape", `拒绝通过 delete_file 删除符号链接：${input.path}`);
      }
      if (!lstat.isFile()) throw new ToolError("not_a_file", `只能删除普通文件，不能删除目录：${input.path}`);
      if (lstat.size > context.limits.maxFileBytes) {
        throw new ToolError("file_too_large", `文件超过可处理上限 ${context.limits.maxFileBytes} 字节：${input.path}`);
      }

      const before = (await context.workspace.readText(target.rel, context.limits.maxFileBytes)).text;
      const entry = await persistBeforeWrite(context, { rel: target.rel, before, after: null });

      try {
        await context.workspace.removeFile(target.rel);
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
          `删除后核验状态异常（记录状态 ${settled.state}），请人工核对：${target.rel}`,
          { path: target.rel, state: settled.state },
        );
      }
      context.onFileChanged({ path: target.rel, change: "deleted" });

      return {
        path: target.rel,
        change: settled.change,
        state: settled.state,
        beforeBytes: settled.beforeBytes,
        beforeHash: settled.beforeHash,
        backupPath: settled.backupPath,
      };
    },
  });
}
