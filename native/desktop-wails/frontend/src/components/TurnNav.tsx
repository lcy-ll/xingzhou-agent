/** 左侧极简轮次导航条：悬停展示轮次摘要，点击跳转对应消息。 */

import { useState } from 'react';
import { plainExcerpt } from '../format';
import { isTeamBriefMessage, parseTeamBrief } from '../teamBrief';
import type { MessageRecord } from '../types';

/** 单个对话轮次的导航锚点摘要。 */
export interface TurnMarker {
  id: string;
  index: number;
  question: string;
  answer: string;
}

/** 从消息列表中提取每轮问答摘要，用于生成左侧轮次导航节点。 */
export function extractTurnMarkers(messages: MessageRecord[]): TurnMarker[] {
  const turns: TurnMarker[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    const next = messages[i + 1];
    let question: string;
    if (isTeamBriefMessage(msg)) {
      const brief = parseTeamBrief(msg.text || '');
      question = plainExcerpt(`协作指令 · ${brief.label}${brief.goal ? `：${brief.goal}` : ''}`, 60);
    } else {
      question = plainExcerpt(msg.text || (msg.images.length ? `[${msg.images.length} 张图片]` : ''), 60);
    }
    turns.push({
      id: msg.id,
      index: turns.length + 1,
      question,
      answer: next && next.role === 'assistant' ? plainExcerpt(next.text, 76) : '',
    });
  }
  return turns;
}

/** 轮次导航条属性。 */
interface TurnNavProps {
  turns: TurnMarker[];
  activeTurnId: string | null;
  onJump: (messageId: string) => void;
}

/** 渲染会话左侧轮次节点条及悬停预览卡片。 */
export function TurnNav({ turns, activeTurnId, onJump }: TurnNavProps) {
  const [hovered, setHovered] = useState<TurnMarker | null>(null);

  if (turns.length === 0) return null;

  return (
    <nav className="turn-nav" aria-label="对话轮次导航" onMouseLeave={() => setHovered(null)}>
      <div className="turn-markers">
        {turns.map((turn) => {
          const isCurrent = turn.id === activeTurnId;
          return (
            <button
              key={turn.id}
              type="button"
              className={isCurrent ? 'current' : ''}
              aria-current={isCurrent ? 'true' : undefined}
              aria-label={`跳到第 ${turn.index} 轮`}
              onMouseEnter={() => setHovered(turn)}
              onFocus={() => setHovered(turn)}
              onClick={() => onJump(turn.id)}
            >
              <span />
            </button>
          );
        })}
      </div>

      {hovered && (
        <div className="turn-preview">
          <div className="turn-preview-idx">第 {hovered.index} 轮</div>
          <strong>{hovered.question}</strong>
          {hovered.answer && <p>{hovered.answer}</p>}
        </div>
      )}
    </nav>
  );
}
