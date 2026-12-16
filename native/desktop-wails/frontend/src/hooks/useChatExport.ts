import { useCallback } from 'react';
import { engineCall, saveTextFile } from '../bridge';
import type { ChatRecord, Notice, MessageRecord } from '../types';

interface Options {
  messagesByChat: Record<string, MessageRecord[]>;
  raiseNotice: (level: Notice['level'], message: string) => void;
  reportError: (error: unknown) => void;
}

export function useChatExport({ messagesByChat, raiseNotice, reportError }: Options) {
  const formatChatMarkdown = useCallback(
    async (chat: ChatRecord): Promise<string> => {
      let list = messagesByChat[chat.id];
      if (!list) {
        const page = await engineCall<{ items: MessageRecord[] }>('chat.messages', {
          chatId: chat.id,
          limit: 50,
        });
        list = page.items || [];
      }
      const lines = [`# ${chat.title || '新聊天'}`, ''];
      for (const msg of list) {
        lines.push(msg.role === 'user' ? '## 你' : '## 行舟', '');
        if (msg.images.length > 0) {
          lines.push(`*[附 ${msg.images.length} 张图片]*`, '');
        }
        if (msg.text) lines.push(msg.text, '');
      }
      return lines.join('\n');
    },
    [messagesByChat],
  );

  const copyChatPart = useCallback(
    async (chat: ChatRecord, part: 'name' | 'transcript' | 'id') => {
      try {
        const content =
          part === 'name' ? chat.title || '新聊天' : part === 'id' ? chat.id : await formatChatMarkdown(chat);
        await navigator.clipboard.writeText(content);
        raiseNotice('info', '已复制到剪贴板。');
      } catch (err) {
        reportError(err);
      }
    },
    [formatChatMarkdown, raiseNotice, reportError],
  );

  const exportChatMarkdown = useCallback(
    async (chat: ChatRecord) => {
      try {
        const md = await formatChatMarkdown(chat);
        const safeName = `${(chat.title || 'chat').replace(/[\\/:*?"<>|]/g, '_')}.md`;
        const saved = await saveTextFile(safeName, md);
        if (saved) raiseNotice('info', '聊天记录已导出。');
      } catch (err) {
        reportError(err);
      }
    },
    [formatChatMarkdown, raiseNotice, reportError],
  );

  return { copyChatPart, exportChatMarkdown };
}
