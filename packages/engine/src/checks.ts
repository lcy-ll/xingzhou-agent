import { EngineError } from "./errors.js";
import { execCommand, truncateText } from "./exec.js";
import { CommandPolicy } from "./policy.js";
import type { CheckResult, CheckSpec, Limits } from "./types.js";
import type { Workspace } from "./workspace.js";

export interface CheckContext {
  workspace: Workspace;
  policy: CommandPolicy;
  limits: Limits;
  signal: AbortSignal;
  onResult?: (result: CheckResult) => void;
}

function detailOf(summary: string): string {
  return truncateText(summary, 1_500).text;
}

/**
 * 检查项来自用户显式配置，因此即使任务没给模型授权命令，
 * 也把检查项自身的命令视为已授权（仍受始终禁止列表约束）。
 */
function policyForChecks(specs: CheckSpec[], policy: CommandPolicy): CommandPolicy {
  if (policy.enabled) return policy;
  const commands = [...new Set(specs.map((spec) => spec.command))];
  return new CommandPolicy({ allowedCommands: commands });
}

export async function runChecks(specs: CheckSpec[], context: CheckContext): Promise<CheckResult[]> {
  const policy = policyForChecks(specs, context.policy);
  const results: CheckResult[] = [];

  for (const spec of specs) {
    const required = spec.required ?? true;
    const startedAt = Date.now();

    if (context.signal.aborted) {
      const result: CheckResult = {
        name: spec.name,
        passed: false,
        detail: "任务已取消，未执行检查",
        exitCode: null,
        durationMs: 0,
        required,
      };
      results.push(result);
      context.onResult?.(result);
      continue;
    }

    try {
      policy.validate(spec.command, spec.args ?? [], { root: context.workspace.root, cwdRel: "." });
    } catch (error) {
      if (!(error instanceof EngineError)) throw error;
      const result: CheckResult = {
        name: spec.name,
        passed: false,
        detail: error.message,
        exitCode: null,
        durationMs: Date.now() - startedAt,
        required,
      };
      results.push(result);
      context.onResult?.(result);
      continue;
    }

    const timeoutMs = policy.clampTimeout(spec.timeoutMs, context.limits.commandTimeoutMs);
    const execution = await execCommand(spec.command, spec.args ?? [], {
      cwd: context.workspace.root,
      timeoutMs,
      signal: context.signal,
      maxOutputBytes: context.limits.maxOutputBytes,
    });

    const result: CheckResult = {
      name: spec.name,
      passed: execution.exitCode === 0 && !execution.timedOut && !execution.cancelled,
      detail: detailOf(execution.summary),
      exitCode: execution.exitCode,
      durationMs: execution.durationMs,
      required,
    };
    results.push(result);
    context.onResult?.(result);
  }

  return results;
}
