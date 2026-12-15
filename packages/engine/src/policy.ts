import * as path from "node:path";
import { EngineError } from "./errors.js";

/**
 * 命令授权：调用方可指定允许的命令，也可授权使用 PATH 中的命令。
 * 未提供授权时 run_command 直接拒绝，而不是退回默认放行。
 */
export interface CommandAuthorization {
  /** 允许的可执行文件名（不含路径），如 ["node", "npm", "git"] */
  allowedCommands: string[];
  /** 跳过命令名称名单校验，继续应用拒绝规则和路径校验。 */
  allowAnyCommand?: boolean;
  /** 追加的拒绝正则（匹配 "command args"） */
  deniedPatterns?: string[];
  /** 单次命令最长超时上限 */
  maxTimeoutMs?: number;
  /** 是否允许参数中出现项目外的绝对路径，默认 false */
  allowOutsideProjectPaths?: boolean;
}

export const DEFAULT_ALLOWED_COMMANDS = ["node", "npm", "npx", "tsc", "git", "ls", "pwd", "cat", "echo"];

const ALWAYS_DENIED = new Set([
  "sudo",
  "su",
  "rm",
  "rmdir",
  "dd",
  "mkfs",
  "shutdown",
  "reboot",
  "halt",
  "kill",
  "killall",
  "chmod",
  "chown",
  "launchctl",
  "systemctl",
  "diskutil",
]);

const DEFAULT_DENIED_PATTERNS = [
  // 破坏性 / 远程写入的 git 操作
  String.raw`\bgit\s+(push|commit|reset|clean|checkout|switch|rebase|merge|tag|remote|submodule)\b`,
  // 依赖与锁文件变更、发布
  String.raw`\bnpm\s+(install|i|add|remove|uninstall|publish|link|update|exec|ci)\b`,
  // 网络访问
  String.raw`\b(curl|wget|ssh|scp|nc|telnet|ftp)\b`,
  // 直接执行任意代码片段
  String.raw`\bnode\s+(-e|--eval|-p|--print)\b`,
  // 提权与权限修改
  String.raw`\b(chmod|chown|sudo)\b`,
];

export interface CommandContext {
  /** 项目根绝对路径 */
  root: string;
  /** 相对项目根的 cwd */
  cwdRel: string;
}

export class CommandPolicy {
  private readonly allowed: Set<string>;
  private readonly denied: RegExp[];
  readonly enabled: boolean;

  constructor(private readonly authorization?: CommandAuthorization) {
    this.enabled = Boolean(authorization && (authorization.allowAnyCommand === true || authorization.allowedCommands.length > 0));
    this.allowed = new Set((authorization?.allowedCommands ?? []).map((name) => name.trim()).filter(Boolean));
    const extra = (authorization?.deniedPatterns ?? []).map((source) => new RegExp(source));
    this.denied = [...DEFAULT_DENIED_PATTERNS.map((source) => new RegExp(source)), ...extra];
  }

  get allowedCommands(): string[] {
    return [...this.allowed];
  }

  assertEnabled(): void {
    if (!this.enabled) {
      throw new EngineError(
        "command_not_authorized",
        "当前任务未授权运行命令；需要用户在启动任务时提供允许的命令列表（如 --allow-command node,npm）。",
      );
    }
  }

  /** 校验失败直接抛出 EngineError，调用方据此拒绝执行。 */
  validate(command: string, args: string[], context: CommandContext): void {
    this.assertEnabled();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(command)) {
      throw new EngineError("command_denied", `命令必须是可执行文件名，不能包含路径：${command}`, { command });
    }
    if (ALWAYS_DENIED.has(command)) {
      throw new EngineError("command_denied", `命令属于始终禁止列表：${command}`, { command });
    }
    if (this.authorization?.allowAnyCommand !== true && !this.allowed.has(command)) {
      throw new EngineError(
        "command_denied",
        `命令 ${command} 不在授权列表内（允许：${this.allowedCommands.join(", ")}）`,
        { command, allowed: this.allowedCommands },
      );
    }
    const joined = [command, ...args].join(" ");
    for (const pattern of this.denied) {
      if (pattern.test(joined)) {
        throw new EngineError("command_denied", `命令命中禁止规则 ${pattern.source}：${joined}`, {
          command,
          args,
          pattern: pattern.source,
        });
      }
    }
    for (const arg of args) {
      if (arg.includes("\0")) {
        throw new EngineError("command_denied", "命令参数不能包含空字符", { command });
      }
      const optionEquals = arg.startsWith("-") ? arg.indexOf("=") : -1;
      const argPath = arg.startsWith("@") ? arg.slice(1) : arg.slice(optionEquals + 1);
      if (path.isAbsolute(argPath) || path.win32.isAbsolute(argPath) || /^file:/i.test(argPath)) {
        if (!this.authorization?.allowOutsideProjectPaths) {
          throw new EngineError("command_denied", `参数中不允许项目外的绝对路径：${arg}`, { command, arg });
        }
        continue;
      }
      if (argPath.split(/[\\/]/).includes("..")) {
        const resolved = path.resolve(context.root, context.cwdRel, argPath);
        if (resolved !== context.root && !resolved.startsWith(context.root + path.sep)) {
          throw new EngineError("command_denied", `参数路径越出项目目录：${arg}`, { command, arg });
        }
      }
    }
  }

  clampTimeout(requested: number | undefined, fallback: number): number {
    const configured = this.authorization?.maxTimeoutMs;
    const candidates = [requested, fallback, configured].filter(
      (value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0,
    );
    return Math.min(...candidates);
  }
}
