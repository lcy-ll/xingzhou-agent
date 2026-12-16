import { useEffect, useRef, useState, type ReactNode } from 'react';

// 保留占位和导航锚点，远离视口时卸载图片和代码块。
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
