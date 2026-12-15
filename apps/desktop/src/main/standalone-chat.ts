import type { ModelAdapter, ModelMessage } from '@xingzhou/engine';
import type { ConversationTurn } from './task-store';

const chatContextBytes = 256 * 1024;
const chatSystemMessage: ModelMessage = {
  role: 'system',
  content: '你是行舟的聊天助手。当前会话仅支持文本对话，不连接项目、文件或命令。直接回答用户的问题。',
};

export function chatRequest(previous: ConversationTurn[], instructions: ConversationTurn[]): ModelMessage[] {
  const messages = [chatSystemMessage, ...previous, ...instructions];
  const minimum = 1 + instructions.length;
  while (Buffer.byteLength(JSON.stringify(messages)) > chatContextBytes) {
    if (messages.length <= minimum) throw new Error('这次发送的消息超出聊天上下文大小，请缩短后重试。');
    messages.splice(1, 1);
  }
  while (messages.length > minimum && messages[1].role === 'assistant') messages.splice(1, 1);
  return messages;
}

export async function streamChat(model: ModelAdapter, messages: ModelMessage[], signal: AbortSignal, onText: (text: string) => void) {
  for await (const event of model.stream({ messages, tools: [], signal })) {
    signal.throwIfAborted();
    if (event.type === 'text_delta') onText(event.text);
    if (event.type === 'finish' && event.reason !== 'stop') {
      if (event.reason === 'length') throw new Error('回复达到模型输出上限。');
      if (event.reason === 'cancelled') throw new DOMException('已停止', 'AbortError');
      throw new Error(event.error ?? '模型未能完成文本回复。');
    }
  }
}
