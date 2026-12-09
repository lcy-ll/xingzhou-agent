import * as fs from "node:fs/promises";
import {
  OpenAICompatibleModelAdapter,
  ScriptedModelAdapter,
  type ModelAdapter,
  type ScriptedTurn,
} from "@xingzhou/engine";
import { UsageError } from "./args.js";

export interface ModelOptions {
  kind: string;
  scriptPath?: string;
  baseUrl?: string;
  modelName?: string;
  apiKeyEnv?: string;
  temperature?: number;
}

interface ScriptFile {
  turns?: ScriptedTurn[];
  usage?: { inputTokens?: number; outputTokens?: number };
  chunkSize?: number;
}

function validateTurns(value: unknown, source: string): ScriptedTurn[] {
  if (!Array.isArray(value)) {
    throw new UsageError(`${source} 需要 turns 数组`);
  }
  return value.map((item, index) => {
    if (typeof item !== "object" || item === null) {
      throw new UsageError(`${source} 第 ${index + 1} 轮不是对象`);
    }
    const turn = item as Record<string, unknown>;
    const text = typeof turn.text === "string" ? turn.text : undefined;
    const toolCalls: ScriptedTurn["toolCalls"] = Array.isArray(turn.toolCalls)
      ? turn.toolCalls.map((call, callIndex) => {
          if (typeof call !== "object" || call === null) {
            throw new UsageError(`${source} 第 ${index + 1} 轮第 ${callIndex + 1} 个工具调用不是对象`);
          }
          const record = call as Record<string, unknown>;
          if (typeof record.name !== "string" || record.name.length === 0) {
            throw new UsageError(`${source} 第 ${index + 1} 轮第 ${callIndex + 1} 个工具调用缺少 name`);
          }
          return { name: record.name, arguments: record.arguments ?? {} };
        })
      : undefined;
    const finishReason =
      turn.finishReason === "stop" || turn.finishReason === "tool_calls" || turn.finishReason === "length"
        ? turn.finishReason
        : undefined;
    return { text, toolCalls, finishReason };
  });
}

async function loadScript(scriptPath: string): Promise<{ turns: ScriptedTurn[]; usage?: ScriptFile["usage"]; chunkSize?: number }> {
  let raw: string;
  try {
    raw = await fs.readFile(scriptPath, "utf8");
  } catch (error) {
    throw new UsageError(`无法读取脚本模型文件：${scriptPath}（${(error as Error).message}）`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new UsageError(`脚本模型文件不是合法 JSON：${(error as Error).message}`);
  }
  if (Array.isArray(parsed)) {
    return { turns: validateTurns(parsed, scriptPath) };
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new UsageError(`${scriptPath} 需要是数组或 { turns: [...] } 对象`);
  }
  const file = parsed as ScriptFile;
  return {
    turns: validateTurns(file.turns ?? [], scriptPath),
    usage: file.usage,
    chunkSize: file.chunkSize,
  };
}

/** 模型工厂：默认确定性脚本适配器；openai 走单个可配置的兼容接口适配器。 */
export async function createModel(options: ModelOptions): Promise<ModelAdapter> {
  if (options.kind === "scripted") {
    if (!options.scriptPath) {
      throw new UsageError("scripted 模型需要 --script <file>，或改用 demo 命令体验内置脚本");
    }
    const script = await loadScript(options.scriptPath);
    return new ScriptedModelAdapter(script.turns, { chunkSize: script.chunkSize, usage: script.usage });
  }
  if (options.kind === "openai") {
    const modelName = options.modelName ?? process.env.XINGZHOU_MODEL_NAME;
    if (!modelName) {
      throw new UsageError("openai 模型需要 --model-name，或设置环境变量 XINGZHOU_MODEL_NAME");
    }
    return new OpenAICompatibleModelAdapter({
      model: modelName,
      baseUrl: options.baseUrl ?? process.env.XINGZHOU_MODEL_BASE_URL,
      apiKeyEnv: options.apiKeyEnv ?? "XINGZHOU_MODEL_API_KEY",
      temperature: options.temperature,
    });
  }
  throw new UsageError(`未知模型类型：${options.kind}（可选 scripted、openai）`);
}
