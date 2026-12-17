/** 上下文用量浮层里的「查看上下文洞察详情」入口。 */

/** 跳转洞察抽屉链接属性。 */
interface OpenInsightsLinkProps {
  onOpen: () => void;
}

/** 在上下文用量浮层底部渲染的洞察详情跳转按钮。 */
export function OpenInsightsLink({ onOpen }: OpenInsightsLinkProps) {
  return (
    <button type="button" className="usage-open-insights" onClick={onOpen}>
      查看上下文洞察详情 →
    </button>
  );
}
