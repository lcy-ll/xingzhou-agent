import { createTools } from "@xingzhou/engine";
import type { Painter } from "../format.js";

export function runToolsCommand(json: boolean, painter: Painter): number {
  const tools = createTools().map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));

  if (json) {
    process.stdout.write(`${JSON.stringify(tools, null, 2)}\n`);
    return 0;
  }

  const out: string[] = [painter.bold(`共 ${tools.length} 项工具`), ""];
  for (const tool of tools) {
    out.push(painter.cyan(tool.name));
    out.push(`  ${tool.description}`);
    out.push(
      ...JSON.stringify(tool.parameters, null, 2)
        .split("\n")
        .map((line) => painter.dim(`  ${line}`)),
    );
    out.push("");
  }
  process.stdout.write(`${out.join("\n")}\n`);
  return 0;
}
