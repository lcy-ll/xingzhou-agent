import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ToolError } from "../errors.js";
import { execCommand, truncateText } from "../exec.js";
import type { JsonSchema } from "../schema.js";
import { defineTool, type ToolContext } from "./index.js";

interface RunCommandInput {
  command: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  purpose?: string;
}

const parameters: JsonSchema = {
  type: "object",
  properties: {
    command: { type: "string", minLength: 1, description: "可执行文件名，不含路径，如 node、python3" },
    args: { type: "array", items: { type: "string" }, maxItems: 64, description: "参数数组（不经 shell 解释）" },
    cwd: { type: "string", description: "相对项目根的工作目录，默认 ." },
    timeoutMs: { type: "integer", minimum: 100, maximum: 600000, description: "超时毫秒数，受策略上限约束" },
    purpose: { type: "string", maxLength: 200, description: "这次运行的用途摘要，写入记录" },
  },
  required: ["command"],
  additionalProperties: false,
};

export function createRunCommandTool() {
  return defineTool<RunCommandInput>({
    name: "run_command",
    description:
      "在项目目录内运行已授权的本地开发命令（如测试、构建、类型检查）。不经 shell，有超时与取消，输出被摘要截断；未授权命令会被拒绝。",
    parameters,
    async run(input, context: ToolContext) {
      const cwd = await context.workspace.resolve(input.cwd ?? ".", { allowRoot: true });
      const realCwd = await fs.realpath(cwd.abs).catch(() => null);
      if (!realCwd) throw new ToolError("not_a_directory", `工作目录不存在：${cwd.rel}`);
      context.workspace.assertContained(realCwd, cwd.rel);
      const stat = await fs.stat(realCwd).catch(() => null);
      if (!stat || !stat.isDirectory()) {
        throw new ToolError("not_a_directory", `工作目录不存在：${input.cwd ?? "."}`);
      }
      const args = input.args ?? [];
      context.policy.validate(input.command, args, {
        root: context.workspace.root,
        cwdRel: path.relative(context.workspace.root, realCwd),
      });

      if (context.signal.aborted) throw new ToolError("cancelled", "任务已取消，未执行命令");

      const timeoutMs = context.policy.clampTimeout(input.timeoutMs, context.limits.commandTimeoutMs);
      // Relative or empty PATH entries would search from the model-supplied cwd.
      const searchDirs = process.env.PATH?.split(path.delimiter).filter(path.isAbsolute);
      if (searchDirs?.length === 0) {
        throw new ToolError("command_denied", "启动环境的 PATH 必须包含可信的绝对目录才能查找命令。");
      }
      const result = await execCommand(input.command, args, {
        cwd: realCwd,
        env: searchDirs && { PATH: searchDirs.join(path.delimiter) },
        timeoutMs,
        signal: context.signal,
        maxOutputBytes: context.limits.maxOutputBytes,
      });

      const stdout = truncateText(result.stdout, context.limits.maxOutputBytes);
      const stderr = truncateText(result.stderr, context.limits.maxOutputBytes);
      return {
        command: result.command,
        args: result.args,
        cwd: cwd.rel,
        purpose: input.purpose ?? null,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        timedOut: result.timedOut,
        cancelled: result.cancelled,
        killedGroup: result.killedGroup ?? false,
        forced: result.forced ?? false,
        truncated: result.truncated || stdout.truncated || stderr.truncated,
        stdout: stdout.text,
        stderr: stderr.text,
        summary: result.summary,
      };
    },
  });
}
