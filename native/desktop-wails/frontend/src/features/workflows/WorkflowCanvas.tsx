/** 工作流画布：按定义自动分层布局步骤节点与流转连线，支持拖拽平移、滚轮缩放、节点选中与任务状态高亮。 */

import { useCallback, useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type { WorkflowDefinition, WorkflowStep } from './types';
import { KETTU_MODE_LABEL } from './types';

/** 画布节点上由调用方补充的展示信息（模型/权限摘要、任务状态、运行次数等）。 */
export interface WorkflowCanvasStepInfo {
  lines?: string[];
  status?: string;
  statusLabel?: string;
  badge?: string;
}

interface Props {
  definition: WorkflowDefinition;
  selectedStepId?: string | null;
  onSelectStep?: (stepId: string) => void;
  stepInfo?: (step: WorkflowStep, index: number) => WorkflowCanvasStepInfo;
  height?: number;
  /** 撑满父容器高度（工作台全屏编辑器使用），优先级低于全屏切换。 */
  fill?: boolean;
  /** 初始视图策略：all 完整适配全图（蓝图总览），comfortable 保持 100% 可读、纵向超出时平移查看（编辑器）。 */
  fitMode?: 'all' | 'comfortable';
  /** 可选：画布左上角额外操作区（例如编辑器中的「+ 添加步骤」）。 */
  toolbarExtra?: ReactNode;
}

/** 画布高度：按窗口高度自适应，保证流程图在小屏不局促、大屏更舒展。 */
export function useWorkflowCanvasHeight(min = 520, max = 760, ratio = 0.68): number {
  const compute = () => {
    if (typeof window === 'undefined') return min;
    return Math.round(Math.max(min, Math.min(max, window.innerHeight * ratio)));
  };
  const [height, setHeight] = useState(compute);
  useEffect(() => {
    const onResize = () => setHeight(compute());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [min, max, ratio]);
  return height;
}

const NODE_W = 272;
const NODE_H = 136;
const GAP_X = 46;
const GAP_Y = 78;
const END_W = 36;
const END_H = 36;
const PAD = 36;
const END_ID = '__end__';

interface CanvasNode {
  id: string;
  kind: 'step' | 'end';
  index: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface CanvasEdge {
  key: string;
  from: string;
  to: string;
  labels: string[];
  back: boolean;
  path: string;
  labelX: number;
  labelY: number;
}

interface CanvasLayout {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  width: number;
  height: number;
}

interface StepOutcomeLike {
  name: string;
  to: string[];
}

/** 读取步骤的出边；兼容旧 next 与 branches 写法。 */
function stepOutcomes(step: WorkflowStep): StepOutcomeLike[] {
  const outcomes = (step.outcomes || [])
    .map((oc) => ({ name: oc.name || '', to: (oc.to || []).filter(Boolean) }))
    .filter((oc) => oc.to.length > 0);
  if (outcomes.length > 0) return outcomes;
  if (step.next && step.next.length > 0) return [{ name: '', to: step.next.filter(Boolean) }];
  if (step.branches && step.branches.length > 0) {
    return step.branches
      .map((b) => ({ name: b.label || '', to: [b.to, b.end].filter(Boolean) as string[] }))
      .filter((b) => b.to.length > 0);
  }
  return [];
}

/** 计算步骤与连线的画布坐标：按前向边拓扑分层，层内按定义顺序并排，回边不参与分层。 */
export function layoutWorkflow(definition: WorkflowDefinition): CanvasLayout {
  const steps = definition.steps || [];
  if (steps.length === 0) return { nodes: [], edges: [], width: 0, height: 0 };
  const indexOf = new Map<string, number>();
  steps.forEach((s, i) => indexOf.set(s.id, i));

  const forwardAdj = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  steps.forEach((s) => {
    forwardAdj.set(s.id, []);
    indegree.set(s.id, 0);
  });

  // 合并同一起点与终点的多条结果，避免重复连线。
  const rawEdges: { from: string; to: string; labels: string[]; back: boolean }[] = [];
  const edgeByKey = new Map<string, { from: string; to: string; labels: string[]; back: boolean }>();
  steps.forEach((step, fromIdx) => {
    for (const outcome of stepOutcomes(step)) {
      for (const to of outcome.to) {
        if (to !== 'end' && !indexOf.has(to)) continue;
        const toIdx = to === 'end' ? Number.POSITIVE_INFINITY : (indexOf.get(to) as number);
        const back = to !== 'end' && toIdx <= fromIdx;
        const key = `${step.id}->${to}`;
        let edge = edgeByKey.get(key);
        if (!edge) {
          edge = { from: step.id, to, labels: [], back };
          edgeByKey.set(key, edge);
          rawEdges.push(edge);
        }
        if (outcome.name && !edge.labels.includes(outcome.name)) edge.labels.push(outcome.name);
        if (!back && to !== 'end') {
          const list = forwardAdj.get(step.id) as string[];
          if (!list.includes(to)) {
            list.push(to);
            indegree.set(to, (indegree.get(to) || 0) + 1);
          }
        }
      }
    }
  });

  // Kahn 拓扑分层：无入边的步骤从第 0 层开始，前向边逐层递增。
  const rank = new Map<string, number>();
  const queue: string[] = [];
  steps.forEach((s) => {
    if ((indegree.get(s.id) || 0) === 0) {
      queue.push(s.id);
      rank.set(s.id, 0);
    }
  });
  if (queue.length === 0) {
    queue.push(steps[0].id);
    rank.set(steps[0].id, 0);
  }
  for (let head = 0; head < queue.length; head++) {
    const u = queue[head];
    const base = rank.get(u) || 0;
    for (const v of forwardAdj.get(u) || []) {
      rank.set(v, Math.max(rank.get(v) || 0, base + 1));
      const remaining = (indegree.get(v) || 0) - 1;
      indegree.set(v, remaining);
      if (remaining === 0) queue.push(v);
    }
  }
  // 环内节点（无入度 0 可达）按定义顺序挂在其前驱之后。
  steps.forEach((step, idx) => {
    if (rank.has(step.id)) return;
    let level = 0;
    steps.forEach((prev, prevIdx) => {
      if (prevIdx >= idx) return;
      const links = forwardAdj.get(prev.id) || [];
      if (links.includes(step.id)) level = Math.max(level, (rank.get(prev.id) || 0) + 1);
    });
    rank.set(step.id, level);
  });

  const maxRank = Math.max(0, ...Array.from(rank.values()));
  const hasEnd = rawEdges.some((e) => e.to === 'end');
  const endRank = maxRank + 1;
  const layerCount = hasEnd ? maxRank + 2 : maxRank + 1;

  const layers: string[][] = Array.from({ length: layerCount }, () => []);
  steps.forEach((s) => layers[rank.get(s.id) || 0].push(s.id));
  layers.forEach((list) => list.sort((a, b) => (indexOf.get(a) || 0) - (indexOf.get(b) || 0)));

  const layerWidths = layers.map((list, r) => {
    if (hasEnd && r === endRank) return END_W;
    if (list.length === 0) return 0;
    return list.length * NODE_W + (list.length - 1) * GAP_X;
  });
  const contentW = Math.max(NODE_W, ...layerWidths);
  // 回边弧线绕到节点右侧，画布右侧预留绕行与标签空间。
  const backTotal = rawEdges.filter((e) => e.back).length;
  const backSpace = backTotal > 0 ? 96 + Math.min(backTotal, 4) * 28 : 0;
  const width = contentW + PAD * 2 + backSpace;

  const rowY: number[] = [];
  let cursor = PAD;
  for (let r = 0; r < layerCount; r++) {
    rowY[r] = cursor;
    const h = hasEnd && r === endRank ? END_H : NODE_H;
    cursor += h + GAP_Y;
  }
  const height = cursor - GAP_Y + PAD;

  const nodes: CanvasNode[] = [];
  layers.forEach((list, r) => {
    if (hasEnd && r === endRank) return;
    const startX = PAD + (contentW - layerWidths[r]) / 2;
    list.forEach((id, i) => {
      nodes.push({
        id,
        kind: 'step',
        index: indexOf.get(id) || 0,
        x: startX + i * (NODE_W + GAP_X),
        y: rowY[r],
        w: NODE_W,
        h: NODE_H,
      });
    });
  });
  if (hasEnd) {
    nodes.push({
      id: END_ID,
      kind: 'end',
      index: -1,
      x: PAD + (contentW - END_W) / 2,
      y: rowY[endRank],
      w: END_W,
      h: END_H,
    });
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const backCount = new Map<string, number>();
  const edges: CanvasEdge[] = [];
  for (const edge of rawEdges) {
    const fromNode = nodeById.get(edge.from);
    const toNode = nodeById.get(edge.to === 'end' ? END_ID : edge.to);
    if (!fromNode || !toNode) continue;
    const fromRank = rank.get(edge.from) || 0;
    const toRank = edge.to === 'end' ? endRank : (rank.get(edge.to) || 0);
    let path = '';
    let labelX = 0;
    let labelY = 0;
    if (edge.back) {
      // 回边（打回/重试）走节点右侧外弧，虚线表示反向流转。
      const ordinal = backCount.get(edge.from) || 0;
      backCount.set(edge.from, ordinal + 1);
      const x1 = fromNode.x + fromNode.w;
      const y1 = fromNode.y + fromNode.h / 2;
      if (edge.from === edge.to) {
        const bulge = 46 + ordinal * 18;
        path = `M ${x1} ${y1} C ${x1 + bulge} ${y1 - 34}, ${x1 + bulge} ${y1 + 34}, ${x1} ${y1 + 26}`;
        labelX = x1 + bulge * 0.72;
        labelY = y1 - 30;
      } else {
        const x2 = toNode.x + toNode.w;
        const y2 = toNode.y + toNode.h / 2;
        const offset = 68 + ordinal * 30;
        const cx = Math.max(x1, x2) + offset;
        path = `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`;
        labelX = cx;
        labelY = (y1 + y2) / 2;
      }
    } else if (toRank === fromRank) {
      // 同层前向边：从右侧绕到目标左侧。
      const x1 = fromNode.x + fromNode.w;
      const y1 = fromNode.y + fromNode.h / 2;
      const x2 = toNode.x;
      const y2 = toNode.y + toNode.h / 2;
      const cx = (x1 + x2) / 2;
      path = `M ${x1} ${y1} C ${cx} ${y1 - 40}, ${cx} ${y2 + 40}, ${x2} ${y2}`;
      labelX = cx;
      labelY = (y1 + y2) / 2 - 38;
    } else {
      // 前向边：从源底部连到目标顶部，垂直方向用平滑曲线。
      const x1 = fromNode.x + fromNode.w / 2;
      const y1 = fromNode.y + fromNode.h;
      const x2 = toNode.x + toNode.w / 2;
      const y2 = toNode.y;
      if (Math.abs(x1 - x2) < 2) {
        path = `M ${x1} ${y1} L ${x2} ${y2}`;
      } else {
        const dy = Math.max(36, (y2 - y1) * 0.5);
        path = `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
      }
      labelX = (x1 + x2) / 2;
      labelY = (y1 + y2) / 2;
    }
    edges.push({
      key: `${edge.from}->${edge.to}`,
      from: edge.from,
      to: edge.to,
      labels: edge.labels,
      back: edge.back,
      path,
      labelX,
      labelY,
    });
  }

  return { nodes, edges, width, height };
}

export function WorkflowCanvas({
  definition,
  selectedStepId,
  onSelectStep,
  stepInfo,
  height = 460,
  fill = false,
  fitMode = 'all',
  toolbarExtra,
}: Props) {
  const markerBase = useId().replace(/:/g, '');
  const arrowId = `wf-arrow-${markerBase}`;
  const arrowBackId = `wf-arrow-back-${markerBase}`;
  const arrowActiveId = `wf-arrow-active-${markerBase}`;

  const layout = useMemo(() => layoutWorkflow(definition), [definition]);
  const steps = definition.steps || [];

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState({ x: 0, y: 0, scale: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const [panning, setPanning] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const interactedRef = useRef(false);
  const dragRef = useRef<{ px: number; py: number; vx: number; vy: number } | null>(null);
  const [innerSelected, setInnerSelected] = useState<string | null>(null);
  const activeStepId = selectedStepId !== undefined ? selectedStepId : innerSelected;

  const fitView = useCallback(
    (fitAll = fitMode === 'all') => {
      const el = wrapRef.current;
      if (!el || layout.width === 0 || layout.height === 0) return;
      const rect = el.getBoundingClientRect();
      const w = rect.width || 800;
      const h = rect.height || height;
      interactedRef.current = false;
      let scale: number;
      if (fitAll) {
        scale = Math.max(0.35, Math.min(1.15, Math.min((w - 32) / layout.width, (h - 32) / layout.height)));
      } else {
        // 舒服视图：尽量维持 100% 可读，只在横向放不下时缩小；纵向超出时从顶部开始，由用户平移浏览。
        scale = Math.max(0.55, Math.min(1, (w - 32) / layout.width));
      }
      const totalH = layout.height * scale;
      const fitsHeight = totalH <= h - 28;
      setView({
        scale,
        x: (w - layout.width * scale) / 2,
        y: fitsHeight ? Math.max(14, (h - totalH) / 2) : fitAll ? 16 : 22,
      });
    },
    [layout.width, layout.height, height, fitMode],
  );

  useEffect(() => {
    fitView();
  }, [fitView]);

  // 容器尺寸变化时（首次布局完成、窗口缩放、全屏切换）自动重新适配，用户手动缩放/平移后不再打扰。
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (interactedRef.current) return;
      if (el.getBoundingClientRect().width > 0) fitView(fitMode === 'all');
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [fitView]);

  // 进入/退出全屏后容器尺寸变化，重新适配视图（首次挂载不覆盖 fitMode）。
  const wasExpandedRef = useRef(false);
  useEffect(() => {
    if (wasExpandedRef.current === expanded) return;
    wasExpandedRef.current = expanded;
    const timer = window.setTimeout(() => fitView(true), 0);
    return () => window.clearTimeout(timer);
  }, [expanded, fitView]);

  // 全屏时按 Esc 退出。
  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [expanded]);

  // 滚轮缩放以光标为中心；需要非 passive 监听才能阻止页面滚动。
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      interactedRef.current = true;
      const current = viewRef.current;
      const factor = Math.exp(-event.deltaY * 0.0015);
      const nextScale = Math.min(1.8, Math.max(0.3, current.scale * factor));
      const ratio = nextScale / current.scale;
      setView({
        scale: nextScale,
        x: px - (px - current.x) * ratio,
        y: py - (py - current.y) * ratio,
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const zoomBy = (factor: number) => {
    interactedRef.current = true;
    const el = wrapRef.current;
    const rect = el?.getBoundingClientRect();
    const cx = (rect?.width || 800) / 2;
    const cy = (rect?.height || height) / 2;
    setView((current) => {
      const nextScale = Math.min(1.8, Math.max(0.3, current.scale * factor));
      const ratio = nextScale / current.scale;
      return {
        scale: nextScale,
        x: cx - (cx - current.x) * ratio,
        y: cy - (cy - current.y) * ratio,
      };
    });
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('.wf-cv-node, .wf-cv-end, .wf-canvas-tools, .wf-canvas-top-tools')) return;
    interactedRef.current = true;
    dragRef.current = { px: event.clientX, py: event.clientY, vx: viewRef.current.x, vy: viewRef.current.y };
    setPanning(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 合成事件或旧环境不支持指针捕获时忽略
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    setView((current) => ({
      ...current,
      x: drag.vx + (event.clientX - drag.px),
      y: drag.vy + (event.clientY - drag.py),
    }));
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setPanning(false);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // 忽略释放失败
    }
  };

  const selectStep = (stepId: string) => {
    if (selectedStepId === undefined) setInnerSelected(stepId);
    onSelectStep?.(stepId);
  };

  const edgeActive = (edge: CanvasEdge) =>
    !!activeStepId && (edge.from === activeStepId || edge.to === activeStepId);

  return (
    <div
      ref={wrapRef}
      className={`wf-canvas${panning ? ' panning' : ''}${expanded ? ' expanded' : ''}${fill ? ' wf-canvas-fill' : ''}`}
      style={expanded ? undefined : fill ? { height: '100%' } : { height }}
      data-fullscreen={expanded ? 'true' : 'false'}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      {toolbarExtra && <div className="wf-canvas-top-tools">{toolbarExtra}</div>}

      <div
        className="wf-canvas-stage"
        style={{ width: layout.width, height: layout.height, transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
      >
        <svg className="wf-canvas-svg" width={layout.width} height={layout.height} aria-hidden="true">
          <defs>
            <marker id={arrowId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--line-strong)" />
            </marker>
            <marker id={arrowBackId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--status-needs)" />
            </marker>
            <marker id={arrowActiveId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--accent)" />
            </marker>
          </defs>
          {layout.edges.map((edge) => {
            const active = edgeActive(edge);
            return (
              <path
                key={edge.key}
                d={edge.path}
                className={`wf-cv-edge${edge.back ? ' back' : ''}${active ? ' active' : ''}`}
                markerEnd={`url(#${active ? arrowActiveId : edge.back ? arrowBackId : arrowId})`}
                data-edge={`${edge.from}->${edge.to}`}
              />
            );
          })}
        </svg>

        {layout.nodes.map((node) => {
          if (node.kind === 'end') {
            return (
              <div
                key={node.id}
                className="wf-cv-end"
                title="流程结束"
                style={{ left: node.x, top: node.y, width: node.w, height: node.h }}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              </div>
            );
          }
          const step = steps[node.index];
          if (!step) return null;
          const info = stepInfo?.(step, node.index) || {};
          const selected = activeStepId === step.id;
          const mode = step.mode || 'auto';
          const isInput = mode === 'input';
          const parallel = (step.outcomes || []).some((oc) => (oc.to || []).length > 1);
          const promptSummary = (
            (isInput ? step.input?.placeholder || step.prompt : step.prompt) || ''
          )
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 96);

          return (
            <button
              key={step.id}
              type="button"
              data-step-id={step.id}
              className={`wf-cv-node${isInput ? ' kind-input' : ''}${selected ? ' selected' : ''}${info.status ? ` status-${info.status}` : ''}`}
              style={{ left: node.x, top: node.y, width: node.w, height: node.h }}
              onClick={(event) => {
                event.stopPropagation();
                selectStep(step.id);
              }}
            >
              <span className="wf-cv-node-head">
                <span className={`wf-cv-node-index${isInput ? ' is-input' : ''}`}>
                  {isInput ? (
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="12" cy="8" r="4" />
                      <path d="M5 20a7 7 0 0 1 14 0" />
                    </svg>
                  ) : (
                    String(node.index + 1).padStart(2, '0')
                  )}
                </span>
                <span className="wf-cv-node-name">{step.name || step.id}</span>
                <span className={`wf-cv-mode mode-${mode}`}>{KETTU_MODE_LABEL[mode] || mode}</span>
              </span>
              {isInput && (
                <span className="wf-cv-node-hint">
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" />
                  </svg>
                  由你决定
                </span>
              )}
              <span className="wf-cv-node-desc">
                {info.lines && info.lines.length > 0 ? (
                  info.lines.slice(0, 2).map((line, i) => (
                    <span key={i} className="wf-cv-node-line">
                      {line}
                    </span>
                  ))
                ) : (
                  <span className="wf-cv-node-line">{promptSummary || step.id}</span>
                )}
              </span>
              <span className="wf-cv-node-foot">
                {info.statusLabel ? (
                  <span className={`wf-cv-status ${info.status || ''}`}>
                    {(info.status === 'running' || info.status === 'needs_you') && <span className="wf-cv-status-dot" />}
                    {info.statusLabel}
                  </span>
                ) : (
                  <span className="wf-cv-node-id">{step.id}</span>
                )}
                {info.badge && <span className="wf-cv-badge">{info.badge}</span>}
              </span>
              {parallel && <span className="wf-cv-parallel">并行</span>}
            </button>
          );
        })}

        {layout.edges.map((edge) => {
          if (edge.labels.length === 0) return null;
          const active = edgeActive(edge);
          return (
            <div
              key={`label-${edge.key}`}
              className={`wf-cv-edge-label${edge.back ? ' back' : ''}${active ? ' active' : ''}`}
              style={{ left: edge.labelX, top: edge.labelY }}
              title={edge.labels.join(' / ')}
            >
              {edge.labels.join(' / ')}
            </div>
          );
        })}
      </div>

      <div className="wf-canvas-tools">
        <button type="button" aria-label="缩小" title="缩小" onClick={() => zoomBy(1 / 1.2)}>
          −
        </button>
        <span className="wf-canvas-zoom">{Math.round(view.scale * 100)}%</span>
        <button type="button" aria-label="放大" title="放大" onClick={() => zoomBy(1.2)}>
          +
        </button>
        <button type="button" className="wf-canvas-fit" title="适应画布" onClick={() => fitView(true)}>
          适应
        </button>
        <button
          type="button"
          className="wf-canvas-expand"
          aria-label={expanded ? '退出全屏' : '全屏查看'}
          title={expanded ? '退出全屏（Esc）' : '全屏查看流程图'}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? '退出全屏' : '全屏'}
        </button>
      </div>
      <div className="wf-canvas-hint">拖动画布平移 · 滚轮缩放 · 点击节点查看</div>
    </div>
  );
}
