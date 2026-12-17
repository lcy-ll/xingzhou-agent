/** 基于 IntersectionObserver 的长会话消息行虚拟化容器，离屏时保留高度占位并卸载重节点。 */

import { useEffect, useRef, useState, type ReactNode } from 'react';

/** 包裹单条消息节点：视口外卸载内容以降低 DOM 压力，同时维持滚动高度与锚点。 */
export function VirtualRow({
  id,
  role,
  children,
  pinned,
}: {
  id: string;
  role: string;
  children: ReactNode;
  pinned: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const [visible, setVisible] = useState(pinned);
  useEffect(() => {
    const node = ref.current!;
    if (pinned) return;
    const watch = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting && node.firstChild) setHeight(node.offsetHeight);
        setVisible(entry.isIntersecting);
      },
      { rootMargin: '1000px 0px' },
    );
    watch.observe(node);
    return () => watch.disconnect();
  }, [pinned]);
  const show = pinned || visible;
  return (
    <div
      ref={ref}
      data-message-id={id}
      className={'msg-row ' + role}
      style={show ? undefined : { height: height || (role === 'user' ? 68 : 220) }}
    >
      {show && children}
    </div>
  );
}
