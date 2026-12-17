/** 消息表情反馈条：快捷满意/不满意表情、更多表情面板与已选反馈胶囊。 */

import { useState } from 'react';

/** 快捷反馈栏展示的表情（与 Orca 群聊保持一致，再点一次可取消）。 */
export const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

/** 「更多」面板中可选的全部表情。 */
export const MORE_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏', '👎', '🎉', '🤔', '✅', '❌', '🔥', '👀'];

/** 表情对应的中文含义，用于按钮提示与反馈胶囊展示。 */
export const REACTION_LABELS: Record<string, string> = {
  '👍': '满意',
  '❤️': '喜欢',
  '😂': '有趣',
  '😮': '惊喜',
  '😢': '不满意',
  '🙏': '感谢',
  '👎': '不认可',
  '🎉': '赞',
  '🤔': '有疑问',
  '✅': '认可',
  '❌': '有误',
  '🔥': '非常认可',
  '👀': '关注',
};

interface Props {
  reaction?: string;
  onChange: (reaction: string) => void;
  className?: string;
}

/** 渲染消息表情反馈条，选中同一表情时再次点击表示取消反馈。 */
export function ReactionBar({ reaction = '', onChange, className = '' }: Props) {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const pick = (emoji: string) => {
    onChange(reaction === emoji ? '' : emoji);
  };
  return (
    <div className={`reaction-wrap ${reaction ? 'has-reaction' : ''} ${className}`.trim()}>
      <div className="reaction-bar" role="group" aria-label="表情反馈">
        {QUICK_REACTIONS.map((emoji) => (
          <button
            key={emoji}
            type="button"
            className={`reaction-btn ${reaction === emoji ? 'active' : ''}`}
            title={`${REACTION_LABELS[emoji] || '表情反馈'}（再点一次可取消）`}
            aria-label={REACTION_LABELS[emoji] || '表情反馈'}
            aria-pressed={reaction === emoji}
            onClick={() => pick(emoji)}
          >
            {emoji}
          </button>
        ))}
        <div className="reaction-more">
          <button
            type="button"
            className="reaction-btn plus"
            title="更多表情"
            aria-label="更多表情"
            aria-expanded={paletteOpen}
            onClick={() => setPaletteOpen((open) => !open)}
          >
            ＋
          </button>
          {paletteOpen && (
            <div className="reaction-palette" role="menu" aria-label="更多表情">
              {MORE_REACTIONS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  role="menuitem"
                  className={`reaction-btn ${reaction === emoji ? 'active' : ''}`}
                  title={REACTION_LABELS[emoji] || '表情反馈'}
                  onClick={() => {
                    pick(emoji);
                    setPaletteOpen(false);
                  }}
                >
                  {emoji}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      {reaction && (
        <button
          type="button"
          className="reaction-pill"
          title={`${REACTION_LABELS[reaction] || '表情反馈'}（点击移除）`}
          onClick={() => onChange('')}
        >
          <span>{reaction}</span>
          <em>{REACTION_LABELS[reaction] || ''}</em>
        </button>
      )}
    </div>
  );
}
