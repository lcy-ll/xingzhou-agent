import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ToolError } from "../errors.js";
import { decodeUtf8Lossless } from "../text.js";
import type { JsonSchema } from "../schema.js";
import { defineTool, type ToolContext } from "./index.js";

interface SearchInput {
  pattern: string;
  path?: string;
  include?: string;
  maxResults?: number;
  context?: number;
  caseSensitive?: boolean;
  isRegex?: boolean;
}

interface Match {
  path: string;
  line: number;
  column: number;
  text: string;
  context?: string[];
}

const parameters: JsonSchema = {
  type: "object",
  properties: {
    pattern: { type: "string", minLength: 1, description: "要搜索的文本或正则表达式" },
    path: { type: "string", description: "搜索起点（文件或目录），默认 ." },
    include: { type: "string", description: "文件名通配，如 *.ts；默认 *" },
    maxResults: { type: "integer", minimum: 1, maximum: 200, description: "最多匹配数，默认 50" },
    context: { type: "integer", minimum: 0, maximum: 3, description: "命中行前后附带的上下文行数" },
    caseSensitive: { type: "boolean", description: "是否大小写敏感，默认 false" },
    isRegex: { type: "boolean", description: "pattern 是否按正则解释，默认 false（按字面量）" },
  },
  required: ["pattern"],
  additionalProperties: false,
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const source = escaped.replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
  return new RegExp(`^${source}$`);
}

function clip(text: string, max = 240): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

export function createSearchTool() {
  return defineTool<SearchInput>({
    name: "search",
    description:
      "在项目内按内容搜索，返回 文件:行:列 位置。只读，跳过 .git、node_modules、coverage，用于在修改前定位问题。",
    parameters,
    async run(input, context: ToolContext) {
      const start = await context.workspace.resolve(input.path ?? ".", { allowRoot: true });
      const stat = await fs.stat(start.abs).catch(() => null);
      if (!stat) throw new ToolError("not_found", `搜索起点不存在：${input.path ?? "."}`);

      const files = stat.isDirectory() ? await context.workspace.walkFiles(start.rel === "." ? "." : start.rel) : [start.rel];
      const includeGlob = input.include ?? "*";
      const include = globToRegExp(includeGlob);
      const matchInclude = (rel: string): boolean => {
        // 不含 / 的通配只匹配文件名，含 / 的匹配相对路径
        const target = includeGlob.includes("/") ? rel : (rel.split("/").pop() ?? rel);
        return include.test(target);
      };
      const maxResults = Math.min(input.maxResults ?? context.limits.maxSearchResults, context.limits.maxSearchResults);
      const contextLines = input.context ?? 0;

      let matcher: RegExp;
      try {
        matcher = new RegExp(
          input.isRegex ? input.pattern : escapeRegExp(input.pattern),
          input.caseSensitive ? "g" : "gi",
        );
      } catch (error) {
        throw new ToolError("invalid_argument", `正则表达式非法：${(error as Error).message}`);
      }

      const matches: Match[] = [];
      let filesScanned = 0;
      let truncated = false;

      for (const rel of files) {
        if (!matchInclude(rel)) continue;
        let text: string;
        try {
          const bytes = await fs.readFile(path.join(context.workspace.root, rel));
          const decoded = decodeUtf8Lossless(bytes);
          // 无法无损解码的文件不参与文本搜索，避免用替换字符给出错误命中
          if (decoded === null) continue;
          text = decoded;
        } catch {
          continue;
        }
        if (text.includes("\0")) continue;
        if (Buffer.byteLength(text, "utf8") > context.limits.maxFileBytes) continue;
        filesScanned += 1;
        const lines = text.split("\n");
        for (let index = 0; index < lines.length; index += 1) {
          matcher.lastIndex = 0;
          const found = matcher.exec(lines[index]);
          if (!found) continue;
          const match: Match = {
            path: rel,
            line: index + 1,
            column: found.index + 1,
            text: clip(lines[index]),
          };
          if (contextLines > 0) {
            const from = Math.max(0, index - contextLines);
            const to = Math.min(lines.length - 1, index + contextLines);
            match.context = lines.slice(from, to + 1).map((line) => clip(line));
          }
          matches.push(match);
          if (matches.length >= maxResults) {
            truncated = true;
            break;
          }
        }
        if (truncated) break;
      }

      return { pattern: input.pattern, filesScanned, matches, truncated };
    },
  });
}
