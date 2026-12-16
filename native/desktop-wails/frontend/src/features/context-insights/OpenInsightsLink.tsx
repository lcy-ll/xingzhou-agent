/** 上下文用量浮层里的「查看上下文洞察详情」入口。 */

interface OpenInsightsLinkProps {
  onOpen: () => void;
}

export function OpenInsightsLink({ onOpen }: OpenInsightsLinkProps) {
  return (
    <button type="button" className="usage-open-insights" onClick={onOpen}>
      查看上下文洞察详情 →
    </button>
  );
}
