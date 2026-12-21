/** Bot 会话标题：判断是否仍是默认占位标题，并从首条用户消息精简出简短标题。 */

const DEFAULT_TITLE_RE = /^(?:新对话|新聊天|对话\s*\d+)$/;

/** 仅用户对话且标题仍为默认占位（新对话/新聊天/对话 N）时自动命名，主对话与用户手动改过的标题不动。 */
export function shouldAutoTitleChat(chat: { kind?: string; title?: string } | null | undefined): boolean {
  if (!chat || chat.kind === 'main') return false;
  const title = (chat.title || '').trim();
  return !title || DEFAULT_TITLE_RE.test(title);
}

const LEADING_FILLERS =
  /^(?:请|麻烦你?|帮我|帮忙|帮个忙|你给我|给我|你帮我|你能不能|你可不可以|你能|你可以|我想|我要|我需要|我想要)+/u;
const LEADING_ASK = /^(?:出个方案|给个方案|想个方案|出个主意|想个办法|写个方案)[，,。.!！?？:：;；\s]*/u;
const EDGE_PUNCT = /^[，,。.!！?？:：;；、\s]+/u;
const TRAIL_PUNCT = /[，,。.!！?？:：;；、\s]+$/u;

/** 把用户消息精简为不超过 max 个字符的会话标题（去掉口头前缀与填充词，过长按逗号/空格截断）。 */
export function deriveChatTitle(raw: string, max = 18): string {
  let text = String(raw || '').replace(/\r/g, '\n').trim();
  if (!text) return '';
  text = text.split('\n').map((line) => line.trim()).find(Boolean) || '';
  text = text.replace(/^[#>*\-•\s]+/, '').replace(/^\d+[.、)）]\s*/, '');
  let prev = '';
  let guard = 0;
  while (text !== prev && guard < 6) {
    prev = text;
    guard += 1;
    text = text
      .replace(LEADING_FILLERS, '')
      .replace(LEADING_ASK, '')
      .replace(EDGE_PUNCT, '')
      .trim();
  }
  text = text.replace(/一个(可以|能)?/g, '$1').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const sentence = text.split(/[。！？!?；;\n]/)[0].trim() || text;
  if ([...sentence].length <= max) return sentence.replace(EDGE_PUNCT, '').replace(TRAIL_PUNCT, '');
  const clauses = sentence.split(/[，,]/).map((part) => part.trim()).filter(Boolean);
  if (clauses.length > 1) {
    const first = [...clauses[0]].length;
    if (first >= 6 && first <= max) return clauses[0];
  }
  let out = [...sentence].slice(0, max).join('');
  const cut = Math.max(out.lastIndexOf(' '), out.lastIndexOf('，'), out.lastIndexOf(','));
  if (cut >= Math.floor(max * 0.5)) out = out.slice(0, cut);
  out = out.trim().replace(TRAIL_PUNCT, '');
  return out ? `${out}…` : '';
}
