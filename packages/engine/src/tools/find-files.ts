import * as fs from "node:fs/promises";
import { ToolError } from "../errors.js";
import type { JsonSchema } from "../schema.js";
import { defineTool, type ToolContext } from "./index.js";

interface FindFilesInput {
  pattern?: string;
  path?: string;
  maxResults?: number;
  caseSensitive?: boolean;
}

const parameters: JsonSchema = {
  type: "object",
  properties: {
    pattern: { type: "string", minLength: 1, description: "文件名或相对路径通配符（支持 *、?、**），如 *.ts 或 src/**/*.test.mjs；默认 *" },
    path: { type: "string", description: "查找起点目录（相对项目根），默认 ." },
    maxResults: { type: "integer", minimum: 1, maximum: 500, description: "最多返回文件数，默认 100" },
    caseSensitive: { type: "boolean", description: "是否区分大小写，默认 false" },
  },
  required: [],
  additionalProperties: false,
};

function globToRegExp(glob: string, caseSensitive: boolean): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`, caseSensitive ? "" : "i");
}

export function createFindFilesTool() {
  return defineTool<FindFilesInput>({
    name: "find_files",
    description:
      "按文件名或路径通配符查找项目内文件。只读，自动跳过 .git、node_modules、dist、build 等产物目录与根 .gitignore 忽略项。",
    parameters,
    async run(input, context: ToolContext) {
      const start = await context.workspace.resolve(input.path ?? ".", { allowRoot: true });
      const stat = await fs.stat(start.abs).catch(() => null);
      if (!stat) throw new ToolError("not_found", `查找起点不存在：${input.path ?? "."}`);
      if (!stat.isDirectory()) throw new ToolError("not_a_directory", `不是目录：${input.path ?? "."}`);

      const pattern = (input.pattern ?? "*").replace(/\\/g, "/").trim() || "*";
      const matchPath = pattern.includes("/");
      const matcher = globToRegExp(pattern, input.caseSensitive ?? false);
      const maxResults = Math.min(input.maxResults ?? 100, 500);

      const walked = await context.workspace.walkFiles(start.rel, 10_000);
      const files: string[] = [];
      let truncated = false;

      for (const rel of walked) {
        const target = matchPath ? rel : (rel.split("/").pop() ?? rel);
        if (!matcher.test(target)) continue;
        files.push(rel);
        if (files.length >= maxResults) {
          truncated = true;
          break;
        }
      }

      return {
        path: start.rel,
        pattern,
        files,
        count: files.length,
        truncated,
      };
    },
  });
}
