/** 对话类滚动区通用的「回到最新消息」悬浮按钮与贴底判定阈值。 */

import './scrollToLatest.css';

/** 距底部小于该像素时视为仍贴底，继续自动跟随新消息。 */
export const STICK_BOTTOM_THRESHOLD = 160;

/** 距底部超过该像素时显示「回到最新消息」按钮。 */
export const JUMP_LATEST_THRESHOLD = 180;

/** 判断滚动容器当前是否贴底。 */
export function isNearBottom(el: HTMLElement, threshold = STICK_BOTTOM_THRESHOLD): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
}

/** 判断滚动容器是否已向上翻阅较远、需要显示回到底部按钮。 */
export function isFarFromBottom(el: HTMLElement, threshold = JUMP_LATEST_THRESHOLD): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight > threshold;
}

/** 回到最新消息的圆形下箭头按钮。 */
export function ScrollToLatestButton({
  show,
  onClick,
  placement,
}: {
  show: boolean;
  onClick: () => void;
  placement: 'thread' | 'side-ask';
}) {
  if (!show) return null;
  return (
    <button
      type="button"
      className={`scroll-latest-btn ${placement === 'thread' ? 'thread-jump' : 'side-ask-jump'}`}
      onClick={onClick}
      title="回到最新消息"
      aria-label="回到最新消息"
    >
      <svg className="ico sm" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M10 4.5v11M5 10.5l5 5 5-5" />
      </svg>
    </button>
  );
}
