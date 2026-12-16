import { parseAndValidate, userAddressInstruction, type ModelAdapter, type ModelMessage, type ModelToolCall, type ModelToolSpec } from '@xingzhou/engine';
import type { TaskEventData } from '@xingzhou/protocol';
import type { ConversationTurn } from './task-store';
import { searchWeb, webSearchSpec } from './web-search';

export const defaultChatContextBytes = 256 * 1024;
const maxSearchesPerReply = 4;
export const chatSystemMessage: ModelMessage = {
  role: 'system',
  content: `你是行舟。当前未选择项目，可以联网搜索公开网页。用户要求搜索或查证时，调用 web_search 并在回答中附上实际返回的来源链接。\n${userAddressInstruction}`,
};

function contextLimit(bytes: number) {
  return Number.isSafeInteger(bytes) && bytes >= 32 * 1024 ? bytes : defaultChatContextBytes;
}

function fitChatContext(history: ModelMessage[], latestCount: number, maxBytes: number) {
  const minimum = 1 + latestCount;
  while (Buffer.byteLength(JSON.stringify(history)) > maxBytes) {
    if (history.length <= minimum) throw new Error('这次发送的消息超出聊天上下文大小，请缩短后重试。');
    history.splice(1, 1);
  }
  while (history.length > minimum && history[1].role === 'assistant') history.splice(1, 1);
}

export function chatRequest(
  previous: ConversationTurn[],
  instructions: ConversationTurn[],
  maxContextBytes = defaultChatContextBytes,
): ModelMessage[] {
  const messages = [chatSystemMessage, ...previous, ...instructions];
  fitChatContext(messages, instructions.length, contextLimit(maxContextBytes));
  return messages;
}

type ChatEventType = 'text_delta' | 'usage' | 'tool_started' | 'tool_result';
type ChatEvent = { [K in ChatEventType]: { type: K; data: TaskEventData[K] } }[ChatEventType];

async function collectChatTurn(model: ModelAdapter, messages: ModelMessage[], tools: ModelToolSpec[],
  signal: AbortSignal, emit: (event: ChatEvent) => void) {
  const calls = new Map<number, ModelToolCall>();
  let content = '';
  let reasoningContent = '';
  for await (const event of model.stream({ messages, tools, signal })) {
    signal.throwIfAborted();
    if (event.type === 'text_delta') {
      content += event.text;
      emit({ type: 'text_delta', data: { text: event.text } });
    } else if (event.type === 'reasoning_delta') {
      reasoningContent += event.text;
    } else if (event.type === 'usage') {
      emit({ type: 'usage', data: { inputTokens: event.inputTokens, outputTokens: event.outputTokens } });
    } else if (event.type === 'tool_call_start') {
      calls.set(event.index, { id: event.id, name: event.name, arguments: '' });
    } else if (event.type === 'tool_call_arguments_delta') {
      const call = calls.get(event.index);
      if (call) call.arguments += event.delta;
    } else if (event.type === 'finish' && event.reason !== 'stop') {
      if (event.reason === 'tool_calls' && calls.size) break;
      if (event.reason === 'length') throw new Error('回复达到模型输出上限。');
      if (event.reason === 'cancelled') throw new DOMException('已停止', 'AbortError');
      throw new Error(event.error ?? '模型未能完成文本回复。');
    }
  }
  return { content, reasoningContent, calls: [...calls.values()] };
}

export async function streamChat(model: ModelAdapter, messages: ModelMessage[], options: {
  signal: AbortSignal; userMessages: number; maxContextBytes?: number;
  hasPending: () => boolean; emit: (event: ChatEvent) => void;
}) {
  const { signal, hasPending, emit } = options;
  const conversation = [...messages];
  let protectedCount = options.userMessages;
  let remainingSearches = maxSearchesPerReply;
  while (true) {
    const tools = remainingSearches > 0 ? [webSearchSpec] : [];
    const maxBytes = contextLimit(options.maxContextBytes ?? defaultChatContextBytes);
    fitChatContext(conversation, protectedCount, maxBytes - Buffer.byteLength(JSON.stringify(tools)));
    const turn = await collectChatTurn(model, conversation, tools, signal, emit);
    if (!turn.calls.length || hasPending()) return;
    if (turn.calls.length > remainingSearches) throw new Error('本轮网页搜索次数已用完。');
    remainingSearches -= turn.calls.length;
    conversation.push({
      role: 'assistant', content: turn.content || null, toolCalls: turn.calls,
      ...(turn.reasoningContent ? { reasoningContent: turn.reasoningContent } : {}),
    });
    for (const call of turn.calls) {
      if (hasPending()) return;
      const parsed = call.name === webSearchSpec.name ? parseAndValidate(webSearchSpec.parameters, call.arguments) : undefined;
      emit({ type: 'tool_started', data: { toolCallId: call.id, tool: call.name, ...(parsed?.ok ? { input: parsed.value } : {}) } });
      let result: { output: unknown } | { error: string };
      try {
        if (!parsed) throw new Error(`未知工具：${call.name}`);
        if (!parsed.ok) throw new Error(`搜索参数无效：${parsed.errors.join('；')}`);
        result = { output: await searchWeb(parsed.value as { query: string }, signal) };
      } catch (error) {
        signal.throwIfAborted();
        result = { error: error instanceof Error ? error.message : String(error) };
      }
      emit({ type: 'tool_result', data: { toolCallId: call.id, ...result } });
      conversation.push({ role: 'tool', name: call.name, toolCallId: call.id, content: JSON.stringify(result) });
    }
    protectedCount += 1 + turn.calls.length;
    if (hasPending()) return;
  }
}
