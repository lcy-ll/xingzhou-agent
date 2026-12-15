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
      const lineLimitEnd = Math.min(requestedEnd, totalLines, startLine + maxLines - 1);
      // 预留 JSON 包装与元数据字符，避免外层 safeJson 截断 truncated / nextStartLine 字段。
      const maxContentChars = Math.max(512, Math.floor(context.limits.maxToolResultChars * 0.8));

      const formatted: string[] = [];
      let usedChars = 0;
      let endLine = startLine - 1;
      for (let lineNo = startLine; lineNo <= lineLimitEnd; lineNo += 1) {
        let formattedLine = `${String(lineNo).padStart(4, " ")} | ${lines[lineNo - 1]}`;
        const separator = formatted.length > 0 ? 1 : 0;
        if (formatted.length > 0 && usedChars + separator + formattedLine.length > maxContentChars) {
          break;
        }
        if (formatted.length === 0 && formattedLine.length > maxContentChars) {
          formattedLine = `${formattedLine.slice(0, maxContentChars - 24)}…（单行过长已截断）`;
        }
        formatted.push(formattedLine);
        usedChars += separator + formattedLine.length;
        endLine = lineNo;
      }

      const truncated = endLine < Math.min(requestedEnd, totalLines);
      const content = formatted.join("\n");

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
