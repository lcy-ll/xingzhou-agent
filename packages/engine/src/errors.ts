/**
 * 引擎错误：工具、策略与循环共用的可分类错误。
 * code 用于 CLI 输出与测试断言，message 面向用户（中文）。
 */
export type EngineErrorCode =
  | "invalid_argument"
  | "invalid_path"
  | "path_escape"
  | "write_denied"
  | "not_found"
  | "not_a_file"
  | "not_a_directory"
  | "file_too_large"
  | "invalid_utf8"
  | "journal_failed"
  | "write_failed"
  | "edit_no_match"
  | "edit_not_unique"
  | "command_not_authorized"
  | "command_denied"
  | "command_failed"
  | "timeout"
  | "cancelled"
  | "validation_error"
  | "check_failed"
  | "model_error"
  | "max_steps"
  | "unsupported";

export class EngineError extends Error {
  readonly code: EngineErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: EngineErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "EngineError";
    this.code = code;
    this.details = details;
  }
}

export class ToolError extends EngineError {
  constructor(code: EngineErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(code, message, details);
    this.name = "ToolError";
  }
}

export class CancelledError extends EngineError {
  constructor(message = "任务已取消", details: Record<string, unknown> = {}) {
    super("cancelled", message, details);
    this.name = "CancelledError";
  }
}

export function isCancelled(error: unknown): boolean {
  return error instanceof CancelledError || (error instanceof EngineError && error.code === "cancelled");
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
