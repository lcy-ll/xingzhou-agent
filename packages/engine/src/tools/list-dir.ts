import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ToolError } from "../errors.js";
import type { JsonSchema } from "../schema.js";
import { SEARCH_SKIP_DIRECTORIES, SKIP_DIRECTORIES } from "../workspace.js";
import { defineTool, type ToolContext } from "./index.js";

interface ListDirInput {
  path?: string;
  depth?: number;
  maxEntries?: number;
}

interface Entry {
  path: string;
  type: "file" | "directory";
  size?: number;
}

const parameters: JsonSchema = {
  type: "object",
  properties: {
    path: { type: "string", description: "相对项目根的目录，默认 ." },
    depth: { type: "integer", minimum: 1, maximum: 4, description: "递归层数，默认 2" },
    maxEntries: { type: "integer", minimum: 1, maximum: 1000, description: "最多返回条目数" },
  },
  required: [],
  additionalProperties: false,
};

export function createListDirTool() {
  return defineTool<ListDirInput>({
    name: "list_dir",
    description: "列出项目目录结构。只读，跳过 .git、node_modules 等目录，用于快速了解仓库布局。",
    parameters,
    async run(input, context: ToolContext) {
      const target = await context.workspace.resolve(input.path ?? ".", { allowRoot: true });
      const stat = await fs.stat(target.abs).catch(() => null);
      if (!stat) throw new ToolError("not_found", `目录不存在：${input.path ?? "."}`);
      if (!stat.isDirectory()) throw new ToolError("not_a_directory", `不是目录：${input.path ?? "."}`);

      const maxEntries = Math.min(input.maxEntries ?? context.limits.maxListEntries, context.limits.maxListEntries);
      const maxDepth = input.depth ?? 2;
      const entries: Entry[] = [];
      let truncated = false;

      const queue: Array<{ abs: string; rel: string; depth: number }> = [
        { abs: target.abs, rel: target.rel, depth: 0 },
      ];
      while (queue.length > 0 && !truncated) {
        const current = queue.shift() as { abs: string; rel: string; depth: number };
        if (current.depth >= maxDepth) continue;
        const children = await fs.readdir(current.abs, { withFileTypes: true }).catch(() => []);
        children.sort((a, b) => a.name.localeCompare(b.name));
        for (const child of children) {
          if (entries.length >= maxEntries) {
            truncated = true;
            break;
          }
          const rel = current.rel === "." ? child.name : `${current.rel}/${child.name}`;
          const abs = path.join(current.abs, child.name);
          if (child.isDirectory()) {
            if (SKIP_DIRECTORIES.has(child.name)) continue;
            entries.push({ path: rel, type: "directory" });
            if (!SEARCH_SKIP_DIRECTORIES.has(child.name)) {
              queue.push({ abs, rel, depth: current.depth + 1 });
            }
          } else if (child.isFile()) {
            const childStat = await fs.stat(abs).catch(() => null);
            entries.push({ path: rel, type: "file", size: childStat?.size });
          }
        }
      }

      return {
        path: target.rel,
        depth: maxDepth,
        entries,
        count: entries.length,
        truncated,
      };
    },
  });
}
