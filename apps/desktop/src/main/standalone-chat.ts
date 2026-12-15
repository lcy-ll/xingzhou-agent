import { userAddressInstruction, type ModelAdapter, type ModelMessage } from '@xingzhou/engine';
import type { ConversationTurn } from './task-store';

export const defaultChatContextBytes = 256 * 1024;
export const chatSystemMessage: ModelMessage = {
  role: 'system',
  content: `你是行舟。当前未选择项目，本轮通过文本回复，不使用项目文件或命令。直接回答用户的问题。\n${userAddressInstruction}`,
};

export function chatRequest(
  previous: ConversationTurn[],
  instructions: ConversationTurn[],
  maxContextBytes = defaultChatContextBytes,
): ModelMessage[] {
  const limit = Number.isSafeInteger(maxContextBytes) && maxContextBytes >= 32 * 1024
    ? maxContextBytes : defaultChatContextBytes;
  const messages = [chatSystemMessage, ...previous, ...instructions];
  const minimum = 1 + instructions.length;
  while (Buffer.byteLength(JSON.stringify(messages)) > limit) {
    if (messages.length <= minimum) throw new Error('这次发送的消息超出聊天上下文大小，请缩短后重试。');
    messages.splice(1, 1);
  }
  while (messages.length > minimum && messages[1].role === 'assistant') messages.splice(1, 1);
  return messages;
}

export async function streamChat(
  model: ModelAdapter,
  messages: ModelMessage[],
  signal: AbortSignal,
  onText: (text: string) => void,
  onUsage?: (usage: { inputTokens?: number; outputTokens?: number }) => void,
) {
  for await (const event of model.stream({ messages, tools: [], signal })) {
    signal.throwIfAborted();
    if (event.type === 'text_delta') onText(event.text);
    if (event.type === 'usage') onUsage?.({ inputTokens: event.inputTokens, outputTokens: event.outputTokens });
    if (event.type === 'finish' && event.reason !== 'stop') {
      if (event.reason === 'length') throw new Error('回复达到模型输出上限。');
      if (event.reason === 'cancelled') throw new DOMException('已停止', 'AbortError');
      throw new Error(event.error ?? '模型未能完成文本回复。');
    }
  }
}
