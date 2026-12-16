import type { JsonSchema } from "../schema.js";
import type { CommandPolicy } from "../policy.js";
import type { Limits } from "../types.js";
import type { Workspace } from "../workspace.js";
import type { FileJournal } from "../journal.js";
import type { ModelToolSpec } from "../model/types.js";
import { createListDirTool } from "./list-dir.js";
import { createFindFilesTool } from "./find-files.js";
import { createSearchTool } from "./search.js";
import { createReadLinesTool } from "./read-lines.js";
import { createCreateFileTool } from "./create-file.js";
import { createEditFileTool } from "./edit-file.js";
import { createDeleteFileTool } from "./delete-file.js";
import { createRunCommandTool } from "./run-command.js";

export interface ToolContext {
  workspace: Workspace;
  journal: FileJournal;
  policy: CommandPolicy;
  limits: Limits;
  signal: AbortSignal;
  onFileChanged(event: { path: string; change: "added" | "modified" | "deleted" }): void;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: JsonSchema;
  /** 参数已由引擎按 parameters 校验，实现内只需做业务校验 */
  execute(input: unknown, context: ToolContext): Promise<unknown>;
}

export function defineTool<I>(spec: {
  name: string;
  description: string;
  parameters: JsonSchema;
  run(input: I, context: ToolContext): Promise<unknown>;
}): ToolDefinition {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    execute: (input, context) => spec.run(input as I, context),
  };
}

export function createTools({ planOnly = false, readOnlyTools = [] }: {
  planOnly?: boolean;
  readOnlyTools?: readonly ToolDefinition[];
} = {}): ToolDefinition[] {
  const readers = [
    createListDirTool(),
    ...(planOnly ? [] : [createFindFilesTool()]),
    createSearchTool(),
    createReadLinesTool(),
    ...readOnlyTools,
  ];
  if (planOnly) return readers;
  return [
    ...readers,
    createCreateFileTool(),
    createEditFileTool(),
    createDeleteFileTool(),
    createRunCommandTool(),
  ];
}

export function toolSpecs(tools: ToolDefinition[]): ModelToolSpec[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
}

export function findTool(tools: ToolDefinition[], name: string): ToolDefinition | undefined {
  return tools.find((tool) => tool.name === name);
}
