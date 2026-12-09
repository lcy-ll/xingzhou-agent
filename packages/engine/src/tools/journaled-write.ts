import { ToolError } from "../errors.js";
import type { JournalEntry } from "../types.js";
import type { ToolContext } from "./index.js";

/** 把写入结果定案为面向模型与用户的说明：未应用 / 已应用 / 无法确认。 */
export function describeWriteFailure(entry: JournalEntry): string {
  const suffix = entry.error ? `：${entry.error}` : "";
  if (entry.state === "applied") {
    return `写入过程中出现错误，但文件内容已是新版本（记录已定案为已应用，可撤销）${suffix}`;
  }
  if (entry.state === "not_applied") {
    return `写入失败，文件保持改前内容（记录已定案为未应用）${suffix}`;
  }
  if (entry.state === "unknown") {
    return `写入失败且无法确认文件当前状态（记录标记为待核验，不会被自动撤销）${suffix}`;
  }
  return `写入失败（记录状态 ${entry.state}）${suffix}`;
}

/**
 * 写入前的顺序保证：先把改前状态（内容备份 + 前后指纹 + 记录清单）持久化，再改项目文件。
 * 备份或记录写不进去就直接放弃，项目文件保持原样。
 */
export async function persistBeforeWrite(
  context: ToolContext,
  input: { rel: string; before: string | null; after: string | null },
): Promise<JournalEntry> {
  try {
    return await context.journal.prepare(input);
  } catch (error) {
    throw new ToolError(
      "journal_failed",
      `未能持久化改前状态，已放弃写入 ${input.rel}：${error instanceof Error ? error.message : String(error)}`,
      { path: input.rel },
    );
  }
}
