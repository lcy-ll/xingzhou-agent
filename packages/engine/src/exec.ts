import { spawn } from "node:child_process";
import { EngineError } from "./errors.js";
import type { CommandResult } from "./types.js";

export interface ExecOptions {
  cwd: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
  maxOutputBytes?: number;
  /** SIGTERM 之后等待多久再 SIGKILL */
  graceMs?: number;
  /** 终止后等待进程收尾的上限，超时强制结算（保证有限等待） */
  killWaitMs?: number;
  /** 子进程退出后等待 stdout/stderr 关闭的上限（后代可能继承管道） */
  closeGraceMs?: number;
}

/**
 * 是否使用独立进程组：
 * POSIX（macOS / Linux）上 `detached: true` 让子进程成为组长，`kill(-pid)` 可作用于整组；
 * Windows 没有负 pid 的信号语义，只能终止直接子进程（后代可能残留），故返回 false。
 */
const USE_PROCESS_GROUP = process.platform !== "win32";

/** 终止后轮询进程组是否真的空了的时间间隔 */
const GROUP_POLL_MS = 20;

/** 子进程只继承运行本地开发所需的最小环境变量，避免把密钥透传出去。 */
const INHERITED_ENV_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "NODE_ENV",
  "NODE_OPTIONS",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "USER",
  "SHELL",
  "TERM",
];

function buildEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of INHERITED_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

/** 保留首尾、中间省略的截断，便于在有限上下文里同时看到报错开头与结尾。 */
export function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const headSize = Math.floor(maxChars * 0.6);
  const tailSize = Math.max(0, maxChars - headSize - 40);
  const removed = text.length - headSize - tailSize;
  return {
    text: `${text.slice(0, headSize)}\n…（已截断 ${removed} 个字符）…\n${text.slice(text.length - tailSize)}`,
    truncated: true,
  };
}

function summarizeStream(label: string, text: string, maxChars = 2_000): string[] {
  if (text.trim().length === 0) return [];
  const { text: clipped, truncated } = truncateText(text.trimEnd(), maxChars);
  const firstLine = `${label}${truncated ? "（截断）" : ""}:`;
  return [firstLine, ...clipped.split("\n").map((line) => `  ${line}`)];
}

export function summarizeCommandResult(result: CommandResult): string {
  const status: string[] = [];
  if (result.cancelled) status.push("已取消");
  else if (result.timedOut) status.push("超时终止");
  status.push(`退出码 ${result.exitCode === null ? "无" : result.exitCode}`);
  if ((result.cancelled || result.timedOut) && result.killedGroup) {
    status.push("已终止整个进程组");
  } else if ((result.cancelled || result.timedOut) && !USE_PROCESS_GROUP) {
    status.push("仅终止直接子进程");
  }
  if (result.forced) status.push("等待超限后强制结束");
  const lines = [`$ ${result.command} ${result.args.join(" ")}`.trimEnd()];
  lines.push(`(${status.join("，")}，耗时 ${result.durationMs}ms)`);
  lines.push(...summarizeStream("stdout", result.stdout));
  lines.push(...summarizeStream("stderr", result.stderr));
  return lines.join("\n");
}

/**
 * 受控执行：不经 shell、独立进程组内终止、超时与取消都会杀掉子进程，
 * 输出按字节上限保留并生成摘要。
 *
 * 进程清理语义：
 * - POSIX：子进程以 `detached: true` 启动成为进程组组长，取消/超时用 `kill(-pid)` 终止整组，
 *   所以"直接子进程先退出、后代仍存活"时后代也会被清理；先 SIGTERM，`graceMs` 后升级 SIGKILL。
 * - `exit` / `close` 只代表直接子进程结束、管道关闭，不能当作整组后代已退出：
 *   终止后用 `kill(-pid, 0)` 轮询进程组，确认组内没有成员后才结算，验收点是返回时后代已不在运行。
 * - 直接子进程退出后若后代仍持有 stdout/stderr 管道，`close` 事件可能永远不来；
 *   此时会在 `closeGraceMs` 后终止该组并等待组空，避免无限等待（也会清掉遗留后代）。
 * - 正常退出时若同组后代仍存活，同样按 `closeGraceMs` 有界清理后再结算。
 * - 取消/超时后最多等待 `graceMs + killWaitMs`，到点强制结算，保证有限等待。
 * - 清理只发往本次 spawn 的进程组，不按进程名做全局匹配，不会波及其他任务。
 * - Windows：Node 无进程组信号，只终止直接子进程，后代可能残留（结果里 `killedGroup` 为 false）。
 */
export async function execCommand(
  command: string,
  args: string[],
  options: ExecOptions,
): Promise<CommandResult> {
  const startedAt = Date.now();
  const maxOutputBytes = options.maxOutputBytes ?? 64 * 1024;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const graceMs = options.graceMs ?? 500;
  const killWaitMs = options.killWaitMs ?? 2_000;
  const closeGraceMs = options.closeGraceMs ?? 1_000;

  return new Promise<CommandResult>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let terminating = false;
    let killedGroup = false;
    let forced = false;
    let exitCode: number | null = null;
    let exitSignal: string | null = null;
    let closeTimer: NodeJS.Timeout | undefined;
    let termTimer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;
    let groupPollTimer: NodeJS.Timeout | undefined;
    /** 直接子进程的 close 是否已到达（只代表它自己和管道，不代表同组后代） */
    let closed = false;

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: buildEnv(options.env),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      // POSIX：独立进程组，取消/超时可整组终止
      detached: USE_PROCESS_GROUP,
    });

    const killTimer = setTimeout(() => terminate("timeout"), timeoutMs);

    const cleanup = () => {
      clearTimeout(killTimer);
      if (closeTimer) clearTimeout(closeTimer);
      if (termTimer) clearTimeout(termTimer);
      if (forceTimer) clearTimeout(forceTimer);
      if (groupPollTimer) clearTimeout(groupPollTimer);
      options.signal?.removeEventListener("abort", abortListener);
    };

    /**
     * 向进程组发信号。直接子进程可能已经退出而后代仍留在同一进程组里，
     * 因此组信号与 leader 的存活状态无关；组不存在（ESRCH）时退回直接子进程。
     */
    const signalChild = (signal: NodeJS.Signals) => {
      const pid = child.pid;
      if (pid === undefined) return;
      if (USE_PROCESS_GROUP) {
        try {
          process.kill(-pid, signal);
          killedGroup = true;
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ESRCH") {
            // 无权限等情况下无法整组终止，退回直接子进程
          }
        }
      }
      try {
        child.kill(signal);
      } catch {
        // 进程已退出
      }
    };

    const dropStreams = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const settleResult = (code: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      const result: CommandResult = {
        command,
        args,
        cwd: options.cwd,
        exitCode: code,
        signal,
        stdout,
        stderr,
        stdoutBytes,
        stderrBytes,
        truncated: stdoutTruncated || stderrTruncated,
        timedOut,
        cancelled,
        durationMs: Date.now() - startedAt,
        killedGroup,
        forced,
        summary: "",
      };
      result.summary = summarizeCommandResult(result);
      resolve(result);
    };

    /**
     * 进程组里是否还有成员。直接子进程的 exit/close 只说明它自己结束、管道关闭，
     * 同组后代可能仍活着；终止流程必须以此为准，不能把 close 当成"整组已退出"。
     * POSIX 用 `kill(-pgid, 0)` 探测：ESRCH 表示整组都不在了，EPERM 表示还在但无权限。
     */
    const groupHasMembers = (): boolean => {
      const pid = child.pid;
      // pid 尚未就绪时不做"空组"假设，交给有限等待收尾，避免过早结算
      if (pid === undefined) return true;
      if (!USE_PROCESS_GROUP) return !closed;
      try {
        process.kill(-pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    };

    /** 进程组空了才结算；否则短轮询，直到组内成员消失或强制结算兜底。 */
    const pollGroupGone = (): void => {
      if (settled) return;
      if (!groupHasMembers()) {
        settleResult(exitCode, exitSignal);
        return;
      }
      if (groupPollTimer) return;
      groupPollTimer = setTimeout(() => {
        groupPollTimer = undefined;
        pollGroupGone();
      }, GROUP_POLL_MS);
    };

    /**
     * 直接子进程已退出但同组后代仍在：SIGKILL 整组，并等到组内成员真的消失再结算。
     * 只作用于本次 spawn 的进程组（`-pid`），不按进程名做全局匹配，避免误伤其他任务。
     */
    const cleanupLeftovers = (): void => {
      if (settled) return;
      terminating = true;
      forced = true;
      if (!groupHasMembers()) {
        // 宽限期内后代已经自行退出：不需要再发信号
        settleResult(exitCode, exitSignal);
        return;
      }
      signalChild("SIGKILL");
      forceTimer = setTimeout(() => {
        // 仍有成员赖在组里（例如不可中断状态）时不再等：补一次 SIGKILL 并强制结算
        signalChild("SIGKILL");
        dropStreams();
        settleResult(exitCode, exitSignal);
      }, killWaitMs);
      pollGroupGone();
    };

    const scheduleCloseCleanup = (): void => {
      if (settled || terminating || closeTimer) return;
      closeTimer = setTimeout(() => {
        closeTimer = undefined;
        if (settled) return;
        cleanupLeftovers();
      }, closeGraceMs);
    };

    /** 取消 / 超时的统一终止流程：整组 SIGTERM → graceMs 后 SIGKILL → 有限等待后强制结算。 */
    function terminate(reason: "timeout" | "cancel"): void {
      if (settled) return;
      if (reason === "timeout") timedOut = true;
      else cancelled = true;
      if (terminating) return;
      terminating = true;
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = undefined;
      }
      signalChild("SIGTERM");
      termTimer = setTimeout(() => {
        // 整组升级 SIGKILL；close 是否到过都不作为整组退出的依据，轮询到组空才结算
        signalChild("SIGKILL");
        pollGroupGone();
      }, graceMs);
      forceTimer = setTimeout(() => {
        // 后代占着管道或忽略信号时不再等：补一次 SIGKILL 并强制结算
        signalChild("SIGKILL");
        forced = true;
        dropStreams();
        settleResult(exitCode, exitSignal);
      }, graceMs + killWaitMs);
    }

    function abortListener(): void {
      terminate("cancel");
    }

    const collect = (chunk: Buffer, stream: "stdout" | "stderr") => {
      const total = stream === "stdout" ? stdoutBytes : stderrBytes;
      if (total >= maxOutputBytes) {
        if (stream === "stdout") stdoutTruncated = true;
        else stderrTruncated = true;
        return;
      }
      const remaining = maxOutputBytes - total;
      const piece = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      if (chunk.length > remaining) {
        if (stream === "stdout") stdoutTruncated = true;
        else stderrTruncated = true;
      }
      const text = piece.toString("utf8");
      if (stream === "stdout") {
        stdout += text;
        stdoutBytes += chunk.length;
      } else {
        stderr += text;
        stderrBytes += chunk.length;
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => collect(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => collect(chunk, "stderr"));

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new EngineError("command_failed", `无法执行命令 ${command}：${error.message}`, { command }));
    });

    // 直接子进程退出不代表任务结束：后代可能仍持有管道，或在同组里继续运行
    child.on("exit", (code, signal) => {
      exitCode = code;
      exitSignal = signal ?? null;
      if (settled || terminating) return;
      scheduleCloseCleanup();
    });

    child.on("close", (code, signal) => {
      closed = true;
      exitCode = code ?? exitCode;
      exitSignal = signal ?? exitSignal;
      if (settled) return;
      if (terminating) {
        // 终止中：close 只说明直接子进程结束、管道关闭；等整组清空后再返回
        pollGroupGone();
        return;
      }
      if (groupHasMembers()) {
        // 直接子进程正常退出，但同组后代还活着：先有界清理，不能仅凭 close 结算
        scheduleCloseCleanup();
        return;
      }
      settleResult(exitCode, exitSignal);
    });

    // 信号在 spawn 前就已取消时，addEventListener 不会再触发
    if (options.signal?.aborted) {
      terminate("cancel");
    } else {
      options.signal?.addEventListener("abort", abortListener, { once: true });
    }
  });
}
