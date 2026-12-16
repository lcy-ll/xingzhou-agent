import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import type { DiffFile, PendingInstruction, TaskEvent, TaskRecord, TaskStatus } from "@xingzhou/protocol";
import { runChecks } from "./checks.js";
import { assistantFact, ContextHistory, jsonBytes, toolFacts, type HistoryTurn } from "./context-history.js";
import { diffFromJournal } from "./diff.js";
import { CancelledError, EngineError, errorMessage, isCancelled } from "./errors.js";
import { TaskEventBus } from "./events.js";
import { truncateText } from "./exec.js";
import { FileJournal } from "./journal.js";
import { CommandPolicy, type CommandAuthorization } from "./policy.js";
import { buildSystemPrompt, loadProjectInstructions } from "./prompt.js";
import { parseAndValidate } from "./schema.js";
import { createTools, findTool, toolSpecs, type ToolContext, type ToolDefinition } from "./tools/index.js";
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
  promptImageIds?: string[];
  model: ModelAdapter;
  taskId?: string;
  maxSteps?: number;
  /** 覆盖默认系统提示 */
  systemPrompt?: string;
  /** 同一任务先前轮次的对话消息（用于多轮追问） */
  priorMessages?: ModelMessage[];
  /** pending 返回不可变快照，apply 在发送该次模型请求前确认消息。 */
  steering?: {
    pending(): readonly PendingInstruction[] | undefined;
    apply(instructions: readonly PendingInstruction[]): void;
  };
  /** 本轮仅提供只读工具，跳过项目检查命令。 */
  planOnly?: boolean;
  /** 宿主提供的只读工具，也可用于计划模式。 */
  readOnlyTools?: readonly ToolDefinition[];
  /** 任务结束后执行的检查项 */
  checks?: import("./types.js").CheckSpec[];
  /** 命令授权；缺省时 run_command 一律拒绝 */
  authorization?: CommandAuthorization;
  limits?: Partial<Limits>;
  /** 备份与产物目录，默认 <os.tmpdir>/xingzhou/<taskId> */
  artifactsDir?: string;
  /** 由调用方提供的文件 journal，独立于任务上下文产物。 */
  journal?: FileJournal;
  signal?: AbortSignal;
  onEvent?: (event: TaskEvent) => void;
  /** 连续参数校验失败多少次后终止，默认 3 */
  maxValidationRetries?: number;
}

interface AssembledTurn {
  text: string;
  reasoningContent: string;
  calls: ModelToolCall[];
  finish: ModelFinishReason;
  error?: string;
}

type Usage = RunTaskResult["usage"];
const MAX_COUNT = Number.MAX_SAFE_INTEGER;

function addCount(a: number, b: number): number {
  return a + Math.min(b, MAX_COUNT - a);
}

function reportedCount(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(Math.ceil(value), MAX_COUNT);
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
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
 * 为模型生成无冗余的工具观察结果（不影响发往事件总线与界面的完整 tool_result）：
 * - run_command 去掉与 stdout/stderr 重复的 summary；成功输出适度收紧首尾，失败保留完整报错堆栈。
 * - 同一命令连续失败时附带防死循环提示，不改写原始输出内容。
 */
function buildModelObservation(
  toolName: string,
  outcome: { output: unknown } | { error: string },
  commandFailureTracker: {
    lastFailedKey: string | null;
    consecutiveFailures: number;
    totalFailuresByKey: Map<string, number>;
  },
): unknown {
  if ("error" in outcome) {
    return { ok: false, error: outcome.error };
  }
  if (toolName !== "run_command" || !outcome.output || typeof outcome.output !== "object") {
    return { ok: true, result: outcome.output };
  }
  const raw = outcome.output as Record<string, unknown>;
  const { summary: _omitSummary, ...rest } = raw;
  const succeeded = raw.exitCode === 0 && !raw.timedOut && !raw.cancelled;
  const commandKey = `${String(raw.command ?? "")} ${Array.isArray(raw.args) ? raw.args.join(" ") : ""}`.trim();

  let loopHint: string | undefined;
  if (succeeded) {
    commandFailureTracker.lastFailedKey = null;
    commandFailureTracker.consecutiveFailures = 0;
  } else {
    const total = (commandFailureTracker.totalFailuresByKey.get(commandKey) ?? 0) + 1;
    commandFailureTracker.totalFailuresByKey.set(commandKey, total);
    if (commandFailureTracker.lastFailedKey === commandKey) {
      commandFailureTracker.consecutiveFailures += 1;
    } else {
      commandFailureTracker.lastFailedKey = commandKey;
      commandFailureTracker.consecutiveFailures = 1;
    }
    if (commandFailureTracker.consecutiveFailures >= 2 || total >= 3) {
      loopHint = `命令「${commandKey}」已失败 ${total} 次（连续 ${commandFailureTracker.consecutiveFailures} 次）。请先根据报错定位根因并做针对性修改，不要重复运行相同命令；若受当前环境限制无法通过，请如实总结现状后结束本轮。`;
    }
  }

  const maxStreamChars = succeeded ? 4_000 : 10_000;
  const slimmed: Record<string, unknown> = { ...rest };
  let streamTrimmed = false;
  if (typeof rest.stdout === "string" && rest.stdout.length > maxStreamChars) {
    const clipped = truncateText(rest.stdout, maxStreamChars);
    slimmed.stdout = clipped.text;
    streamTrimmed = streamTrimmed || clipped.truncated;
  }
  if (typeof rest.stderr === "string" && rest.stderr.length > maxStreamChars) {
    const clipped = truncateText(rest.stderr, maxStreamChars);
    slimmed.stderr = clipped.text;
    streamTrimmed = streamTrimmed || clipped.truncated;
  }
  if (streamTrimmed) slimmed.truncated = true;
  if (loopHint) slimmed.hint = loopHint;
  return { ok: true, result: slimmed };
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
  requestBytes: number,
  usage: Usage,
  budgetUsage: Usage,
  collectedText: string[],
): Promise<AssembledTurn> {
  const calls = new Map<number, { id: string; name: string; args: string }>();
  let text = "";
  let reasoningContent = "";
  let finish: ModelFinishReason = "stop";
  let error: string | undefined;
  let hasInput = false;
  let hasOutput = false;

  try {
    for await (const event of model.stream({ messages, tools, signal })) {
      switch (event.type) {
        case "text_delta": {
          text += event.text;
          bus.emit("text_delta", { text: event.text });
          break;
        }
        case "reasoning_delta": {
          reasoningContent += event.text;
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
          const input = reportedCount(event.inputTokens);
          const output = reportedCount(event.outputTokens);
          if (input !== undefined) {
            hasInput = true;
            usage.inputTokens = addCount(usage.inputTokens, input);
            budgetUsage.inputTokens = addCount(budgetUsage.inputTokens, input);
          }
          if (output !== undefined) {
            hasOutput = true;
            usage.outputTokens = addCount(usage.outputTokens, output);
            budgetUsage.outputTokens = addCount(budgetUsage.outputTokens, output);
          }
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
  } finally {
    if (text.trim()) collectedText.push(text);
    // 缺失项按序列化 UTF-8 字节与固定余量计数，最终仍由步数封顶。
    if (!hasInput) budgetUsage.inputTokens = addCount(budgetUsage.inputTokens, requestBytes + 64);
    if (!hasOutput) {
      const outputBytes = jsonBytes({ text, reasoningContent, calls: [...calls.values()] });
      budgetUsage.outputTokens = addCount(budgetUsage.outputTokens, outputBytes + 64);
    }
  }

  return {
    text,
    reasoningContent,
    calls: [...calls.values()].map((call) => ({ id: call.id, name: call.name, arguments: call.args })),
    finish,
    error,
  };
}

/**
 * 本地 Agent 主循环：模型 → 校验 → 工具 → 观察 → 下一轮，最后跑检查并产出 diff。
 * 结束时一定发出 status 与 terminal 事件。
 */
export async function runTask(options: RunTaskOptions): Promise<RunTaskResult> {
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const maxSteps = options.maxSteps ?? limits.maxSteps;
  limits.maxSteps = Number.isFinite(maxSteps) ? Math.min(maxSteps, MAX_COUNT) : DEFAULT_LIMITS.maxSteps;
  const maxContextBytes = positiveLimit(limits.maxContextBytes, DEFAULT_LIMITS.maxContextBytes);
  const maxTaskTokens = limits.maxTaskTokens === null
    ? null
    : positiveLimit(limits.maxTaskTokens, DEFAULT_LIMITS.maxTaskTokens);
  const recentToolTurns = positiveLimit(limits.recentToolTurns, DEFAULT_LIMITS.recentToolTurns);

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
  const journal = options.journal ?? new FileJournal(path.join(artifactsDir, "backup"));
  const backupDir = journal.backupDir;
  await journal.assertWorkspace(workspace);
  const bus = new TaskEventBus(taskId);
  const unsubscribe = options.onEvent ? bus.subscribe(options.onEvent) : () => {};
  const { controller, detach } = linkSignals(options.signal);
  const signal = controller.signal;
  const policy = new CommandPolicy(options.authorization);
  const tools = createTools({ planOnly: options.planOnly, readOnlyTools: options.readOnlyTools });
  const specs = toolSpecs(tools);
  const maxValidationRetries = options.maxValidationRetries ?? 3;

  let status: TaskStatus = "queued";
  let terminalError: string | undefined;
  let checkResults: CheckResult[] = [];
  let diff: DiffFile[] = [];
  let text = "";
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  const budgetUsage: Usage = { inputTokens: 0, outputTokens: 0 };
  const history = new ContextHistory(artifactsDir);
  const collectedText: string[] = [];
  const commandFailureTracker = {
    lastFailedKey: null as string | null,
    consecutiveFailures: 0,
    totalFailuresByKey: new Map<string, number>(),
  };
  let executedTurns = 0;
  const noInstructions: readonly PendingInstruction[] = [];
  const pendingInstructions = () => options.steering?.pending() ?? noInstructions;

  function stopForBudget(reason: string): never {
    text = [
      `${reason}，任务未完成。已处理 ${executedTurns} 轮工具调用。`,
      history.progress(journal.entries),
      "原始目标及最终检查仍需核对；已落地的改动保留并生成 diff。",
    ].join("\n");
    throw new Error(text);
  }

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

    const rawPrior = (options.priorMessages ?? []).filter(
      (message) =>
        (message.role === "user" || message.role === "assistant") &&
        typeof message.content === "string" &&
        (message.content.trim().length > 0 || !!message.imageIds?.length),
    );
    const maxPriorBytes = Math.floor(maxContextBytes * 0.45);
    const prior = [...rawPrior];
    const pinned = prior[0]?.role === "user" && jsonBytes([prior[0]]) <= maxPriorBytes ? 1 : 0;
    while (prior.length > pinned && jsonBytes(prior) > maxPriorBytes) {
      prior.splice(pinned, prior[pinned].role === "user" && prior[pinned + 1]?.role === "assistant" ? 2 : 1);
    }

    const systemPrompt =
      options.systemPrompt ?? buildSystemPrompt(tools, workspace.root, await loadProjectInstructions(workspace));
    const prefix: ModelMessage[] = [
      { role: "system", content: options.planOnly
        ? `${systemPrompt}\n\n本轮为只读计划。先调查相关文件，再给出实施步骤和验收办法。不要声称已写入文件或已运行检查。`
        : systemPrompt },
      ...prior,
      { role: "user", content: options.prompt, ...(options.promptImageIds?.length ? { imageIds: options.promptImageIds } : {}) },
    ];
    let validationFailures = 0;
    let completed = false;

    for (let step = 1; step <= limits.maxSteps; step += 1) {
      throwIfCancelled(signal);

      let pending: readonly PendingInstruction[];
      let instructionMessages: ModelMessage[];
      let request: Awaited<ReturnType<ContextHistory["prepare"]>>;
      do {
        pending = pendingInstructions();
        instructionMessages = pending.map(({ text, imageIds }) => ({ role: "user", content: text, ...(imageIds?.length ? { imageIds } : {}) }));
        request = await history.prepare(prefix, specs, maxContextBytes, recentToolTurns, journal.entries, instructionMessages);
        throwIfCancelled(signal);
      } while (pending !== pendingInstructions());
      const { messages, bytes } = request;
      throwIfCancelled(signal);
      if (bytes > maxContextBytes) {
        stopForBudget(`达到上下文预算，请求需 ${bytes} 字节，上限 ${maxContextBytes} 字节`);
      }
      if (pending.length) {
        options.steering?.apply(pending);
        validationFailures = 0;
      }
      const turn = await collectTurn(options.model, messages, specs, signal, bus, bytes, usage, budgetUsage, collectedText);
      throwIfCancelled(signal);

      if (turn.finish === "cancelled") throw new CancelledError();
      if (turn.finish === "error") {
        throw new EngineError("model_error", turn.error ?? "模型返回错误");
      }
      if (turn.finish === "tool_calls" && turn.calls.length === 0) {
        throw new EngineError("model_error", "模型声明了工具调用，但没有下发完整调用");
      }
      if (
        maxTaskTokens !== null &&
        turn.calls.length &&
        budgetUsage.inputTokens >= maxTaskTokens - budgetUsage.outputTokens
      ) {
        stopForBudget(`达到累计 token 预算（输入 ${budgetUsage.inputTokens}、输出 ${budgetUsage.outputTokens}，上限 ${maxTaskTokens}）；本轮 ${turn.calls.length} 项调用未执行`);
      }

      const group: HistoryTurn = {
        step,
        messages: [...instructionMessages],
        facts: [
          ...pending.map(({ text }) => ({ kind: "用户补充指令" as const, text: text.slice(0, 300) })),
          ...assistantFact(turn.text),
        ],
      };

      const executedCalls: ModelToolCall[] = [];
      for (const call of turn.calls) {
        throwIfCancelled(signal);
        // 已收到的补充优先于模型这次下发、但尚未启动的剩余调用。
        if (pendingInstructions().length) break;
        executedCalls.push(call);
        const tool = findTool(tools, call.name);
        const parsed = tool ? parseAndValidate(tool.parameters, call.arguments) : null;
        bus.emit("tool_started", {
          toolCallId: call.id,
          tool: call.name,
          input: parsed && parsed.ok ? parsed.value : { rawArguments: call.arguments },
        });

        const record = (outcome: { output: unknown } | { error: string }) => {
          bus.emit("tool_result", { toolCallId: call.id, ...outcome });
          group.facts.push(...toolFacts(call.name, parsed?.ok ? parsed.value : call.arguments, outcome));
          const observation = buildModelObservation(call.name, outcome, commandFailureTracker);
          group.messages.push({
            role: "tool",
            toolCallId: call.id,
            name: call.name,
            content: safeJson(observation, limits.maxToolResultChars),
          });
        };

        if (!tool) {
          record({ error: `未知工具：${call.name || "(空名称)"}` });
          validationFailures += 1;
          continue;
        }

        if (!parsed || !parsed.ok) {
          record({ error: `参数校验失败，工具未执行：${parsed && !parsed.ok ? parsed.errors.join("；") : "参数不可解析"}` });
          validationFailures += 1;
          continue;
        }

        let output: unknown;
        try {
          const archived = call.name === "read_lines" ? history.archiveRead(parsed.value, toolContext) : undefined;
          output = await tool.execute(archived?.input ?? parsed.value, archived?.context ?? toolContext);
          if (archived) output = { ...(output as object), path: archived.alias };
        } catch (error) {
          if (isCancelled(error) || signal.aborted) throw new CancelledError();
          record({ error: errorMessage(error) });
          validationFailures = 0;
          continue;
        }
        record({ output });
        validationFailures = 0;
      }
      if (turn.text || executedCalls.length) group.messages.splice(instructionMessages.length, 0, {
        role: "assistant",
        content: turn.text || null,
        ...(turn.reasoningContent ? { reasoningContent: turn.reasoningContent } : {}),
        ...(executedCalls.length ? { toolCalls: executedCalls } : {}),
      });
      if (group.messages.length) history.add(group);
      if (executedCalls.length) executedTurns += 1;

      if (pendingInstructions().length) continue;
      if (validationFailures >= maxValidationRetries) {
        throw new EngineError(
          "validation_error",
          `连续 ${validationFailures} 次工具参数校验失败，已停止任务`,
        );
      }
      if (turn.finish === "length") {
        throw new EngineError("model_error", "模型输出被长度限制截断，任务未完成");
      }
      if (turn.calls.length) continue;

      if (!options.planOnly && options.checks?.length) {
        checkResults = await runChecks(options.checks, {
          workspace,
          policy,
          limits,
          signal,
          onResult: ({ name, passed, detail }) => bus.emit("check_result", { name, passed, detail }),
        });
        throwIfCancelled(signal);
        if (pendingInstructions().length) continue;
        const failed = checkResults.filter(result => result.required && !result.passed);
        if (failed.length) {
          throw new EngineError("check_failed", `检查未通过：${failed.map(result => result.name).join("、")}`);
        }
      }
      completed = true;
      break;
    }

    if (!completed) {
      stopForBudget(`达到最大步数 ${limits.maxSteps}`);
    }

    text = collectedText.join("\n").trim();
    status = "completed";
  } catch (error) {
    if (!text) text = collectedText.join("\n").trim();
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
    usage,
    budgetUsage,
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
