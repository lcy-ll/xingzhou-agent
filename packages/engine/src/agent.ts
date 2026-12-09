import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import type { DiffFile, TaskEvent, TaskRecord, TaskStatus } from "@xingzhou/protocol";
import { runChecks } from "./checks.js";
import { diffFromJournal } from "./diff.js";
import { CancelledError, EngineError, errorMessage, isCancelled } from "./errors.js";
import { TaskEventBus } from "./events.js";
import { FileJournal } from "./journal.js";
import { CommandPolicy, type CommandAuthorization } from "./policy.js";
import { buildSystemPrompt } from "./prompt.js";
import { parseAndValidate } from "./schema.js";
import { createTools, findTool, toolSpecs, type ToolContext } from "./tools/index.js";
import { DEFAULT_LIMITS, type CheckResult, type Limits, type RunTaskResult } from "./types.js";
import { Workspace } from "./workspace.js";
import type {
  ModelAdapter,
  ModelFinishReason,
  ModelMessage,
  ModelToolCall,
} from "./model/types.js";

export interface RunTaskOptions {
  projectDir: string;
  prompt: string;
  model: ModelAdapter;
  taskId?: string;
  maxSteps?: number;
  /** 覆盖默认系统提示 */
  systemPrompt?: string;
  /** 任务结束后执行的检查项 */
  checks?: import("./types.js").CheckSpec[];
  /** 命令授权；缺省时 run_command 一律拒绝 */
  authorization?: CommandAuthorization;
  limits?: Partial<Limits>;
  /** 备份与产物目录，默认 <os.tmpdir>/xingzhou/<taskId> */
  artifactsDir?: string;
  signal?: AbortSignal;
  onEvent?: (event: TaskEvent) => void;
  /** 连续参数校验失败多少次后终止，默认 3 */
  maxValidationRetries?: number;
}

interface AssembledTurn {
  text: string;
  calls: ModelToolCall[];
  finish: ModelFinishReason;
  error?: string;
  inputTokens: number;
  outputTokens: number;
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new CancelledError("任务已取消", { reason: String(signal.reason ?? "") });
}

function linkSignals(signal?: AbortSignal): { controller: AbortController; detach: () => void } {
  const controller = new AbortController();
  if (!signal) return { controller, detach: () => {} };
  if (signal.aborted) {
    controller.abort(signal.reason);
    return { controller, detach: () => {} };
  }
  const onAbort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    detach: () => signal.removeEventListener("abort", onAbort),
  };
}

function safeJson(value: unknown, maxChars: number): string {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…（结果已截断，共 ${text.length} 字符）`;
}

/**
 * 收集一轮模型输出：文本增量实时上报，工具调用按 index 拼装完整参数，
 * 流结束后才交给引擎解析与校验。工具调用在执行前必须通过 schema 校验。
 */
async function collectTurn(
  model: ModelAdapter,
  messages: ModelMessage[],
  tools: ReturnType<typeof toolSpecs>,
  signal: AbortSignal,
  bus: TaskEventBus,
): Promise<AssembledTurn> {
  const calls = new Map<number, { id: string; name: string; args: string }>();
  let text = "";
  let finish: ModelFinishReason = "stop";
  let error: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;

  for await (const event of model.stream({ messages, tools, signal })) {
    switch (event.type) {
      case "text_delta": {
        text += event.text;
        bus.emit("text_delta", { text: event.text });
        break;
      }
      case "tool_call_start": {
        calls.set(event.index, { id: event.id, name: event.name, args: "" });
        break;
      }
      case "tool_call_arguments_delta": {
        const entry = calls.get(event.index);
        if (entry) {
          entry.args += event.delta;
        } else {
          // 容错：先收到参数、后收到 start 的适配器
          calls.set(event.index, { id: `call_${event.index}`, name: "", args: event.delta });
        }
        break;
      }
      case "usage": {
        inputTokens += event.inputTokens ?? 0;
        outputTokens += event.outputTokens ?? 0;
        bus.emit("usage", { inputTokens: event.inputTokens, outputTokens: event.outputTokens });
        break;
      }
      case "finish": {
        finish = event.reason;
        error = event.error;
        break;
      }
      default: {
        break;
      }
    }
  }

  return {
    text,
    calls: [...calls.values()].map((call) => ({ id: call.id, name: call.name, arguments: call.args })),
    finish,
    error,
    inputTokens,
    outputTokens,
  };
}

/**
 * 本地 Agent 主循环：模型 → 校验 → 工具 → 观察 → 下一轮，最后跑检查并产出 diff。
 * 结束时一定发出 status 与 terminal 事件。
 */
export async function runTask(options: RunTaskOptions): Promise<RunTaskResult> {
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  if (options.maxSteps !== undefined) limits.maxSteps = options.maxSteps;

  const workspace = await Workspace.open(options.projectDir);
  const taskId = options.taskId ?? `task_${randomUUID()}`;
  const createdAt = new Date().toISOString();
  const task: TaskRecord = {
    id: taskId,
    projectDir: workspace.root,
    prompt: options.prompt,
    status: "queued",
    workspaceDir: workspace.root,
    createdAt,
    updatedAt: createdAt,
  };

  const artifactsDir = path.resolve(
    options.artifactsDir ?? path.join(os.tmpdir(), "xingzhou", taskId),
  );
  const backupDir = path.join(artifactsDir, "backup");
  const journal = new FileJournal(backupDir);
  const bus = new TaskEventBus(taskId);
  const unsubscribe = options.onEvent ? bus.subscribe(options.onEvent) : () => {};
  const { controller, detach } = linkSignals(options.signal);
  const signal = controller.signal;
  const policy = new CommandPolicy(options.authorization);
  const tools = createTools();
  const specs = toolSpecs(tools);
  const maxValidationRetries = options.maxValidationRetries ?? 3;

  let status: TaskStatus = "queued";
  let terminalError: string | undefined;
  let checkResults: CheckResult[] = [];
  let diff: DiffFile[] = [];
  let text = "";
  let inputTokens = 0;
  let outputTokens = 0;

  const toolContext: ToolContext = {
    workspace,
    journal,
    policy,
    limits,
    signal,
    onFileChanged: ({ path: changedPath, change }) => {
      bus.emit("file_changed", { path: changedPath, change });
    },
  };

  try {
    task.status = "running";
    status = "running";
    bus.emit("status", { status: "running" });

    const messages: ModelMessage[] = [
      { role: "system", content: options.systemPrompt ?? buildSystemPrompt(tools, workspace.root) },
      { role: "user", content: options.prompt },
    ];
    const collectedText: string[] = [];
    let validationFailures = 0;
    let completed = false;

    for (let step = 1; step <= limits.maxSteps; step += 1) {
      throwIfCancelled(signal);

      const turn = await collectTurn(options.model, messages, specs, signal, bus);
      inputTokens += turn.inputTokens;
      outputTokens += turn.outputTokens;
      if (turn.text.trim().length > 0) collectedText.push(turn.text);

      if (turn.finish === "cancelled") throw new CancelledError();
      if (turn.finish === "error") {
        throw new EngineError("model_error", turn.error ?? "模型返回错误");
      }
      if (turn.finish === "tool_calls" && turn.calls.length === 0) {
        throw new EngineError("model_error", "模型声明了工具调用，但没有下发完整调用");
      }
      if (turn.calls.length === 0) {
        messages.push({ role: "assistant", content: turn.text || null });
        completed = true;
        break;
      }

      messages.push({ role: "assistant", content: turn.text || null, toolCalls: turn.calls });

      for (const call of turn.calls) {
        throwIfCancelled(signal);
        const tool = findTool(tools, call.name);
        const parsed = tool ? parseAndValidate(tool.parameters, call.arguments) : null;
        bus.emit("tool_started", {
          toolCallId: call.id,
          tool: call.name,
          input: parsed && parsed.ok ? parsed.value : { rawArguments: call.arguments },
        });

        if (!tool) {
          const message = `未知工具：${call.name || "(空名称)"}`;
          bus.emit("tool_result", { toolCallId: call.id, error: message });
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: safeJson({ ok: false, error: message }, limits.maxToolResultChars),
          });
          validationFailures += 1;
          continue;
        }

        if (!parsed || !parsed.ok) {
          const message = `参数校验失败，工具未执行：${parsed && !parsed.ok ? parsed.errors.join("；") : "参数不可解析"}`;
          bus.emit("tool_result", { toolCallId: call.id, error: message });
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: safeJson({ ok: false, error: message }, limits.maxToolResultChars),
          });
          validationFailures += 1;
          continue;
        }

        try {
          const output = await tool.execute(parsed.value, toolContext);
          validationFailures = 0;
          bus.emit("tool_result", { toolCallId: call.id, output });
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: safeJson({ ok: true, result: output }, limits.maxToolResultChars),
          });
        } catch (error) {
          if (isCancelled(error) || signal.aborted) throw new CancelledError();
          const message = errorMessage(error);
          validationFailures = 0;
          bus.emit("tool_result", {
            toolCallId: call.id,
            error: message,
          });
          messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: safeJson({ ok: false, error: message }, limits.maxToolResultChars),
          });
        }
      }

      if (validationFailures >= maxValidationRetries) {
        throw new EngineError(
          "validation_error",
          `连续 ${validationFailures} 次工具参数校验失败，已停止任务`,
        );
      }
      if (turn.finish === "length") {
        throw new EngineError("model_error", "模型输出被长度限制截断，任务未完成");
      }
    }

    if (!completed) {
      throw new EngineError("max_steps", `达到最大步数 ${limits.maxSteps}，任务未完成`);
    }

    if (options.checks && options.checks.length > 0) {
      throwIfCancelled(signal);
      checkResults = await runChecks(options.checks, {
        workspace,
        policy,
        limits,
        signal,
        onResult: (result) => {
          bus.emit("check_result", {
            name: result.name,
            passed: result.passed,
            detail: result.detail,
          });
        },
      });
      const failed = checkResults.filter((result) => result.required && !result.passed);
      if (failed.length > 0) {
        throw new EngineError(
          "check_failed",
          `检查未通过：${failed.map((result) => result.name).join("、")}`,
        );
      }
    }

    text = collectedText.join("\n").trim();
    status = "completed";
  } catch (error) {
    if (isCancelled(error) || signal.aborted) {
      status = "cancelled";
      terminalError = errorMessage(error) || "任务已取消";
    } else {
      status = "failed";
      terminalError = errorMessage(error);
    }
  } finally {
    task.status = status;
    task.updatedAt = new Date().toISOString();
    bus.emit("status", { status });
    bus.emit("terminal", {
      status:
        status === "cancelled" ? "cancelled" : status === "failed" ? "failed" : "completed",
      ...(terminalError ? { error: terminalError } : {}),
    });
    unsubscribe();
    detach();
  }

  // 无论成功、失败还是取消，都基于改动记录生成净 diff
  diff = diffFromJournal(journal.diffInputs());

  return {
    task,
    events: bus.getEvents(),
    diff,
    journal: [...journal.entries],
    checks: checkResults,
    text,
    usage: { inputTokens, outputTokens },
    artifactsDir,
    backupDir,
    undo: () => journal.undo(workspace),
    undoDetailed: () => journal.undoDetailed(workspace),
    previewUndo: () => journal.previewUndo(workspace),
    get lastUndo() {
      return journal.lastUndo;
    },
  };
}
