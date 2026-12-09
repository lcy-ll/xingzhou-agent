import { EngineError, errorMessage } from "../errors.js";
import type {
  ModelAdapter,
  ModelFinishReason,
  ModelMessage,
  ModelRequest,
  ModelStreamEvent,
  ModelToolSpec,
} from "./types.js";

/**
 * 单个可配置的模型 API 适配器：兼容 OpenAI Chat Completions 协议
 * （OpenAI、DeepSeek 以及其他兼容网关），只用内置 fetch，不引入 SDK 依赖。
 */
export interface OpenAICompatibleOptions {
  model: string;
  /** 形如 https://api.deepseek.com/v1 或 https://api.openai.com/v1 */
  baseUrl?: string;
  apiKey?: string;
  /** 未显式传 apiKey 时从该环境变量读取，默认 XINGZHOU_MODEL_API_KEY */
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  temperature?: number;
  maxOutputTokens?: number;
  /** 单轮请求超时，默认 120000ms */
  timeoutMs?: number;
}

interface ApiToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface ApiStreamChunk {
  choices?: Array<{
    delta?: {
      role?: string;
      content?: string | null;
      tool_calls?: ApiToolCallDelta[];
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

function toApiMessages(messages: ModelMessage[]): unknown[] {
  return messages.map((message) => {
    if (message.role === "tool") {
      return {
        role: "tool",
        tool_call_id: message.toolCallId ?? "",
        content: message.content ?? "",
      };
    }
    if (message.role === "assistant") {
      const payload: Record<string, unknown> = { role: "assistant", content: message.content ?? null };
      if (message.toolCalls && message.toolCalls.length > 0) {
        payload.tool_calls = message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        }));
      }
      return payload;
    }
    return { role: message.role, content: message.content ?? "" };
  });
}

function toApiTools(tools: ModelToolSpec[]): unknown[] | undefined {
  if (tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
}

function mapFinishReason(reason: string | null | undefined): ModelFinishReason {
  if (reason === "tool_calls" || reason === "stop" || reason === "length") return reason;
  return "stop";
}

export class OpenAICompatibleModelAdapter implements ModelAdapter {
  readonly id: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.id = `openai-compatible:${options.model}`;
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  private endpoint(): string {
    return this.baseUrl.endsWith("/chat/completions")
      ? this.baseUrl
      : `${this.baseUrl}/chat/completions`;
  }

  private apiKey(): string | undefined {
    if (this.options.apiKey) return this.options.apiKey;
    const envName = this.options.apiKeyEnv ?? "XINGZHOU_MODEL_API_KEY";
    const value = process.env[envName];
    return value && value.length > 0 ? value : undefined;
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelStreamEvent> {
    const apiKey = this.apiKey();
    if (!apiKey) {
      throw new EngineError(
        "model_error",
        `缺少模型 API Key：请设置环境变量 ${this.options.apiKeyEnv ?? "XINGZHOU_MODEL_API_KEY"}，或改用 scripted 适配器。`,
      );
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const onAbort = () => controller.abort();
    request.signal?.addEventListener("abort", onAbort, { once: true });

    const body: Record<string, unknown> = {
      model: this.options.model,
      messages: toApiMessages(request.messages),
      stream: true,
      stream_options: { include_usage: true },
    };
    const tools = toApiTools(request.tools);
    if (tools) {
      body.tools = tools;
      body.tool_choice = "auto";
    }
    if (this.options.temperature !== undefined) body.temperature = this.options.temperature;
    if (this.options.maxOutputTokens !== undefined) body.max_tokens = this.options.maxOutputTokens;

    try {
      let response: Response;
      try {
        response = await fetch(this.endpoint(), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            authorization: `Bearer ${apiKey}`,
            ...this.options.headers,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (error) {
        if (timedOut) {
          throw new EngineError("timeout", `模型请求超时（${this.timeoutMs}ms）`, { model: this.options.model });
        }
        if (request.signal?.aborted) throw new EngineError("cancelled", "模型请求已取消");
        throw new EngineError("model_error", `模型请求失败：${errorMessage(error)}`, {
          model: this.options.model,
        });
      }

      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 800);
        throw new EngineError(
          "model_error",
          `模型接口返回 HTTP ${response.status}${detail ? `：${detail}` : ""}`,
          { status: response.status, model: this.options.model },
        );
      }
      if (!response.body) {
        throw new EngineError("model_error", "模型接口没有返回可读流", { model: this.options.model });
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finishReason: ModelFinishReason | null = null;
      const startedCalls = new Map<number, { id: string; name: string }>();
      let usage: { inputTokens?: number; outputTokens?: number } | null = null;

      while (true) {
        let read: Awaited<ReturnType<typeof reader.read>>;
        try {
          read = await reader.read();
        } catch (error) {
          if (timedOut) {
            throw new EngineError("timeout", `模型流读取超时（${this.timeoutMs}ms）`);
          }
          if (request.signal?.aborted) throw new EngineError("cancelled", "模型流读取已取消");
          throw new EngineError("model_error", `模型流读取失败：${errorMessage(error)}`);
        }
        if (read.done) break;
        buffer += decoder.decode(read.value, { stream: true });

        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (!line.startsWith("data:")) continue;
          const payload = line.slice("data:".length).trim();
          if (payload === "" ) continue;
          if (payload === "[DONE]") {
            finishReason = finishReason ?? "stop";
            continue;
          }
          let chunk: ApiStreamChunk;
          try {
            chunk = JSON.parse(payload) as ApiStreamChunk;
          } catch {
            continue; // 忽略无法解析的保活/注释行
          }

          if (chunk.usage) {
            usage = {
              inputTokens: chunk.usage.prompt_tokens,
              outputTokens: chunk.usage.completion_tokens,
            };
          }

          const choice = chunk.choices?.[0];
          if (!choice) continue;
          const content = choice.delta?.content;
          if (typeof content === "string" && content.length > 0) {
            yield { type: "text_delta", text: content };
          }
          for (const delta of choice.delta?.tool_calls ?? []) {
            const index = delta.index ?? 0;
            if (!startedCalls.has(index)) {
              const id = delta.id ?? `call_${index}`;
              const name = delta.function?.name ?? "";
              startedCalls.set(index, { id, name });
              yield { type: "tool_call_start", index, id, name };
            }
            const piece = delta.function?.arguments;
            if (typeof piece === "string" && piece.length > 0) {
              yield { type: "tool_call_arguments_delta", index, delta: piece };
            }
          }
          if (choice.finish_reason) {
            finishReason = mapFinishReason(choice.finish_reason);
          }
        }
      }

      if (usage) yield { type: "usage", inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
      yield { type: "finish", reason: finishReason ?? "stop" };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
    }
  }
}
