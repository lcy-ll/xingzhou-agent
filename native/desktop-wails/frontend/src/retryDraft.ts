import type { ComposerContext, FileReference, RetryDraft } from './types';

const referencesHeading = '任务引用（项目相对路径，请按需通过文件工具读取）：';

// 旧版把文件引用拼接在消息末尾，只解码完整匹配该格式的一段。
export function restoreRetryContent(retry: RetryDraft): { text: string; context: ComposerContext } {
  if (retry.draft) {
    return {
      text: retry.draft.text,
      context: { ...retry.draft.context, references: retry.draft.context.references || [], planOnly: retry.planOnly },
    };
  }
  const context: ComposerContext = { references: [], goal: '', quote: '', planOnly: retry.planOnly };
  const tail = retry.text.lastIndexOf(`\n\n${referencesHeading}\n`);
  const onlyReferences = retry.text.startsWith(`${referencesHeading}\n`);
  if (tail < 0 && !onlyReferences) return { text: retry.text, context };
  const text = onlyReferences ? '' : retry.text.slice(0, tail);
  const suffix = onlyReferences ? retry.text : retry.text.slice(tail + 2);
  const references: FileReference[] = [];
  for (const line of suffix.slice(referencesHeading.length + 1).split('\n')) {
    const match = line.match(/^- (文件夹|文件) (".+")$/);
    if (!match) return { text: retry.text, context };
    try {
      const path: unknown = JSON.parse(match[2]);
      if (typeof path !== 'string' || !path) return { text: retry.text, context };
      references.push({
        path, name: path.split('/').filter(Boolean).at(-1) || path,
        kind: match[1] === '文件夹' ? 'directory' : 'file',
      });
    } catch {
      return { text: retry.text, context };
    }
  }
  return { text, context: { ...context, references } };
}
