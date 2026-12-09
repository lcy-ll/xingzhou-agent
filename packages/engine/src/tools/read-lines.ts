import { ToolError } from "../errors.js";
import type { JsonSchema } from "../schema.js";
import { defineTool, type ToolContext } from "./index.js";

interface ReadLinesInput {
  path: string;
  startLine?: number;
  endLine?: number;
}

const parameters: JsonSchema = {
  type: "object",
  properties: {
    path: { type: "string", minLength: 1, description: "相对项目根的文件路径" },
    startLine: { type: "integer", minimum: 1, description: "起始行号（从 1 开始），默认 1" },
    endLine: { type: "integer", minimum: 1, description: "结束行号（含），默认按上限截断" },
  },
  required: ["path"],
  additionalProperties: false,
};

export function createReadLinesTool() {
  return defineTool<ReadLinesInput>({
    name: "read_lines",
    description:
      "按行读取文件内容，返回带行号的文本。只读，单次最多返回上限行数，超出会提示下一次起始行。",
    parameters,
    async run(input, context: ToolContext) {
      const { text } = await context.workspace.readText(input.path, context.limits.maxFileBytes);
      const lines = text.split("\n");
      if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      const totalLines = lines.length;

      const startLine = input.startLine ?? 1;
      if (startLine > totalLines) {
        throw new ToolError("not_found", `起始行 ${startLine} 超出文件总行数 ${totalLines}：${input.path}`);
      }
      const requestedEnd = input.endLine ?? totalLines;
      if (requestedEnd < startLine) {
        throw new ToolError("invalid_argument", `endLine(${requestedEnd}) 不能小于 startLine(${startLine})`);
      }
      const maxLines = context.limits.maxReadLines;
      const endLine = Math.min(requestedEnd, totalLines, startLine + maxLines - 1);
      const truncated = endLine < Math.min(requestedEnd, totalLines);

      const selected = lines.slice(startLine - 1, endLine);
      const content = selected
        .map((line, offset) => `${String(startLine + offset).padStart(4, " ")} | ${line}`)
        .join("\n");

      return {
        path: input.path,
        startLine,
        endLine,
        totalLines,
        content,
        truncated,
        nextStartLine: truncated ? endLine + 1 : null,
      };
    },
  });
}
