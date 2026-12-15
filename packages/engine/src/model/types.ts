import type { JsonSchema } from "../schema.js";

export type ModelRole = "system" | "user" | "assistant" | "tool";

export interface ModelToolCall {
  id: string;
  name: string;
  /** 尚未解析的 JSON 参数字符串（流式累积后的完整值） */
  arguments: string;
}

export interface ModelMessage {
  role: ModelRole;
  content: string | null;
  /** 附件引用由宿主在模型请求发出前解析，避免将图片本体计入文本预算。 */
  imageIds?: readonly string[];
  imageUrls?: readonly string[];
  /** 仅 assistant：思考模型的推理内容，多轮工具调用时按需回传 */
  reasoningContent?: string;
  /** 仅 assistant：本轮发起的工具调用 */
  toolCalls?: ModelToolCall[];
  /** 仅 tool：对应的调用 id */
  toolCallId?: string;
  /** 仅 tool：工具名 */
  name?: string;
}

export interface ModelToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export type ModelFinishReason = "stop" | "tool_calls" | "length" | "error" | "cancelled";

/**
 * 模型适配器输出的事件流。工具调用以增量方式给出：
 * tool_call_start 给出 id/name，tool_call_arguments_delta 逐段追加参数文本，
 * 引擎只有在 finish 之后才解析并校验参数，随后才执行工具。
 */
export type ModelStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_call_start"; index: number; id: string; name: string }
  | { type: "tool_call_arguments_delta"; index: number; delta: string }
  | { type: "usage"; inputTokens?: number; outputTokens?: number }
  | { type: "finish"; reason: ModelFinishReason; error?: string };

export interface ModelRequest {
  messages: ModelMessage[];
  tools: ModelToolSpec[];
  signal?: AbortSignal;
}

export interface ModelAdapter {
  readonly id: string;
  stream(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
}
