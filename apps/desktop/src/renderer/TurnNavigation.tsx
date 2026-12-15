import { useState } from 'react';

export type ConversationTurnLink = { key: number; prompt: string; reply: string };

export function TurnNavigation({ turns, current, jump }: {
  turns: ConversationTurnLink[]; current: number; jump: (key: number) => void;
}) {
  const [hovered, setHovered] = useState<number>();
  const [focused, setFocused] = useState<number>();
  const preview = turns.find(turn => turn.key === (hovered ?? focused));
  if (turns.length < 2) return null;

  return <nav className="turn-navigation" aria-label="会话导航">
    <div className="turn-markers" onMouseLeave={() => setHovered(undefined)}>
      {turns.map((turn, index) => <button key={turn.key} type="button"
        aria-current={current === turn.key ? 'location' : undefined}
        aria-label={`跳到第 ${index + 1} 条消息：${turn.prompt}`}
        onMouseEnter={() => setHovered(turn.key)} onFocus={() => setFocused(turn.key)} onBlur={() => setFocused(undefined)}
        onClick={() => jump(turn.key)}><span /></button>)}
    </div>
    {preview && <div className="turn-preview" aria-hidden="true">
      <strong>{preview.prompt}</strong>
      {preview.reply && <p>{preview.reply}</p>}
    </div>}
  </nav>;
}
