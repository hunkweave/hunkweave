import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  buildRibbonDiffModel,
  computeRibbonMaxScroll,
  computeRibbonTimelineOffsets,
  ribbonConnectorTimelineTop,
  type DiffLineRow,
  type ElasticScrollAnchor,
  type FileMinimapModel,
  type MinimapStyle,
  type RibbonConnector,
  type RibbonFoldRegion,
  type WordSegment,
} from "../../lib/diff";
import type { HighlightedToken } from "../../lib/shiki";
import {
  computeBlockFoldRanges,
  computeHiddenLines,
  countFoldedVisibleLines,
  filterVisibleFoldRanges,
  mergeFoldRanges,
} from "../../lib/folding";
import type { FoldRange, IdeDiagnostic } from "../../types/ideIntel";
import { IconChevronDown, IconChevronRight, IconSparkles } from "../ui/Icons";
import { FileMinimap, type MinimapDiagnosticTick } from "./FileMinimap";
import { renderCodeContent, renderPlainTokens } from "./diffCodeRender";

export interface RibbonHunkMarker {
  hunkId: string;
  active: boolean;
  reviewed: boolean;
}

export interface RibbonDiffViewProps {
  rows: DiffLineRow[];
  above: string[];
  below: string[];
  aboveStart: number;
  newFirst: number;
  oldFirst: number;
  newLast: number;
  oldLast: number;
  highlightedRows: HighlightedToken[][] | null;
  highlightedAbove: HighlightedToken[][] | null;
  highlightedBelow: HighlightedToken[][] | null;
  intralinePairs: Map<number, WordSegment[]>;
  rowToHunkId?: Map<number, string>;
  hunkMarkersByRow?: Map<number, RibbonHunkMarker>;
  onActivateHunk?: (hunkId: string) => void;
  foldsBeforeRow?: Map<number, RibbonFoldRegion>;
  onExpandFold?: (foldId: string) => void;
  ribbonFullFile?: boolean;
  onToggleRibbonFullFile?: () => void;
  minimapEnabled?: boolean;
  minimapStyle?: MinimapStyle;
  minimapModel?: FileMinimapModel;
  diagnosticTicks?: MinimapDiagnosticTick[];
  diagnosticsByLine?: Map<number, IdeDiagnostic[]>;
  canIdeNavigate?: boolean;
  onLineHover?: (e: React.MouseEvent<HTMLElement>, lineNo: number | null, lineText: string) => void;
  onLineHoverLeave?: () => void;
  onLineTokenClick?: (e: React.MouseEvent<HTMLElement>, lineNo: number | null, lineText: string) => void;
  foldRanges?: FoldRange[];
  collapsedFoldStarts?: Set<number>;
  onToggleFoldStart?: (startLine: number) => void;
  onExplainFunction?: (startLine: number, endLine: number, label: string) => void;
  fillHeight?: boolean;
}

const ROW_HEIGHT_FALLBACK = 20;
const GUTTER_WIDTH = 40;
const DEFAULT_MAX_VIEWPORT = 520;

const CONNECTOR_STYLE: Record<
  RibbonConnector["kind"],
  { fill: string; hoverFill: string; stroke: string; activeRing: string }
> = {
  modify: {
    fill: "rgba(14, 165, 233, 0.16)",
    hoverFill: "rgba(14, 165, 233, 0.34)",
    stroke: "rgba(2, 132, 199, 0.72)",
    activeRing: "",
  },
  add: {
    fill: "rgba(16, 185, 129, 0.16)",
    hoverFill: "rgba(16, 185, 129, 0.34)",
    stroke: "rgba(5, 150, 105, 0.72)",
    activeRing: "",
  },
  del: {
    fill: "rgba(244, 63, 94, 0.16)",
    hoverFill: "rgba(244, 63, 94, 0.34)",
    stroke: "rgba(225, 29, 72, 0.72)",
    activeRing: "",
  },
  move: {
    fill: "rgba(139, 92, 246, 0.2)",
    hoverFill: "rgba(139, 92, 246, 0.4)",
    stroke: "rgba(124, 58, 237, 0.85)",
    activeRing: "",
  },
};

interface MeasuredConnectorSpan {
  connector: RibbonConnector;
  ly1: number;
  ly2: number;
  ry1: number;
  ry2: number;
  timelineTop: number;
}

interface MeasuredMetrics {
  pixelSegments: ElasticScrollAnchor[];
  connectorSpans: MeasuredConnectorSpan[];
  totalLeftH: number;
  totalRightH: number;
  maxScroll: number;
  viewportH: number;
}

function describeConnector(c: RibbonConnector): string {
  const leftLines = c.leftEnd - c.leftStart;
  const rightLines = c.rightEnd - c.rightStart;
  switch (c.kind) {
    case "modify":
      return `Modified · −${leftLines} / +${rightLines}`;
    case "add":
      return `Added · +${rightLines}`;
    case "del":
      return `Deleted · −${leftLines}`;
    case "move":
      return `Moved · ⇄ ${leftLines} ${leftLines === 1 ? "line" : "lines"}`;
  }
}

function rowOffsetTop(
  refs: Array<HTMLDivElement | null>,
  idx: number,
  totalCount: number
): number {
  if (idx <= 0) return 0;
  if (idx >= totalCount) {
    for (let i = totalCount - 1; i >= 0; i -= 1) {
      const last = refs[i];
      if (last && last.offsetHeight > 0) {
        return last.offsetTop + last.offsetHeight;
      }
    }
    return totalCount * ROW_HEIGHT_FALLBACK;
  }
  const el = refs[idx];
  if (el && el.offsetHeight > 0) return el.offsetTop;
  // Folded/hidden rows have no DOM element: anchor to nearest visible neighbor.
  for (let i = idx - 1; i >= 0; i -= 1) {
    const prev = refs[i];
    if (prev && prev.offsetHeight > 0) {
      return prev.offsetTop + prev.offsetHeight;
    }
  }
  for (let i = idx + 1; i < totalCount; i += 1) {
    const next = refs[i];
    if (next && next.offsetHeight > 0) {
      return next.offsetTop;
    }
  }
  return idx * ROW_HEIGHT_FALLBACK;
}

function buildConnectorPath(ly1: number, ly2: number, ry1: number, ry2: number): string {
  const cx1 = GUTTER_WIDTH * 0.45;
  const cx2 = GUTTER_WIDTH * 0.55;
  return `M 0 ${ly1} C ${cx1} ${ly1}, ${cx2} ${ry1}, ${GUTTER_WIDTH} ${ry1} L ${GUTTER_WIDTH} ${ry2} C ${cx2} ${ry2}, ${cx1} ${ly2}, 0 ${ly2} Z`;
}

function RibbonScrollMinimap({
  scrollerRef,
  viewportH,
  spacerH,
  style,
  model,
  diagnosticTicks,
  onJumpToPct,
  onJumpToHunk,
}: {
  scrollerRef: RefObject<HTMLDivElement | null>;
  viewportH: number;
  spacerH: number;
  style: MinimapStyle;
  model: FileMinimapModel;
  diagnosticTicks?: MinimapDiagnosticTick[];
  onJumpToPct: (pct: number) => void;
  onJumpToHunk: (hunkId: string, fallbackPct: number) => void;
}) {
  const [scrollTop, setScrollTop] = useState(0);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const sync = () => setScrollTop(el.scrollTop);
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    return () => el.removeEventListener("scroll", sync);
  }, [scrollerRef, viewportH, spacerH]);

  const viewportHeightPct = spacerH > 0 ? Math.min(1, viewportH / spacerH) : 1;
  const viewportTopPct =
    spacerH > 0 ? Math.max(0, Math.min(1 - viewportHeightPct, scrollTop / spacerH)) : 0;

  return (
    <FileMinimap
      style={style}
      segments={model.segments}
      codeLines={model.codeLines}
      diagnosticTicks={diagnosticTicks}
      viewportTopPct={viewportTopPct}
      viewportHeightPct={viewportHeightPct}
      heightPx={viewportH}
      onJumpToPct={onJumpToPct}
      onSelectSegment={(seg) => onJumpToHunk(seg.hunkId, seg.topPct)}
    />
  );
}

/** Interactive JetBrains-style connected ribbon diff with a single native scroller and GPU-synced panes. */
export function RibbonDiffView({
  rows,
  above,
  below,
  aboveStart,
  newFirst,
  oldFirst,
  newLast,
  oldLast,
  highlightedRows,
  highlightedAbove,
  highlightedBelow,
  intralinePairs,
  rowToHunkId,
  hunkMarkersByRow,
  onActivateHunk,
  foldsBeforeRow,
  onExpandFold,
  minimapEnabled = false,
  minimapStyle = "ruler",
  minimapModel: minimapModelProp,
  diagnosticTicks,
  diagnosticsByLine,
  canIdeNavigate = false,
  onLineHover,
  onLineHoverLeave,
  onLineTokenClick,
  foldRanges,
  collapsedFoldStarts,
  onToggleFoldStart,
  onExplainFunction,
  fillHeight = false,
}: RibbonDiffViewProps) {
  const model = useMemo(() => buildRibbonDiffModel(rows), [rows]);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const leftContentRef = useRef<HTMLDivElement | null>(null);
  const rightContentRef = useRef<HTMLDivElement | null>(null);
  const leftRowRefs = useRef<Array<HTMLDivElement | null>>([]);
  const rightRowRefs = useRef<Array<HTMLDivElement | null>>([]);
  const pathRefs = useRef<Array<SVGPathElement | null>>([]);
  const metricsRef = useRef<MeasuredMetrics | null>(null);

  const leftCount = above.length + model.leftLines.length + below.length;
  const rightCount = above.length + model.rightLines.length + below.length;
  const offset = above.length;

  const fallbackTotal = Math.max(1, Math.max(leftCount, rightCount) * ROW_HEIGHT_FALLBACK);
  const [layoutHeights, setLayoutHeights] = useState<{ spacer: number; viewport: number }>({
    spacer: fallbackTotal,
    viewport: Math.min(DEFAULT_MAX_VIEWPORT, fallbackTotal),
  });
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    setHoveredId(null);
    setSelectedId(null);
    if (scrollerRef.current) scrollerRef.current.scrollTop = 0;
  }, [model.connectors]);

  const {
    leftRowConnector,
    rightRowConnector,
    movedLeftRows,
    movedRightRows,
    leftInsertionBoundaries,
    rightDeletionBoundaries,
    segmentRowBounds,
  } = useMemo(() => {
    const leftMap = new Map<number, RibbonConnector>();
    const rightMap = new Map<number, RibbonConnector>();
    const movedLeft = new Set<number>();
    const movedRight = new Set<number>();
    const leftInsertions = new Set<number>();
    const rightDeletions = new Set<number>();

    for (const c of model.connectors) {
      for (let idx = c.leftStart; idx < c.leftEnd; idx += 1) {
        leftMap.set(idx, c);
        if (c.kind === "move") movedLeft.add(idx);
      }
      for (let idx = c.rightStart; idx < c.rightEnd; idx += 1) {
        rightMap.set(idx, c);
        if (c.kind === "move") movedRight.add(idx);
      }
      if (c.leftStart === c.leftEnd && c.rightEnd > c.rightStart) {
        leftInsertions.add(c.leftStart);
      }
      if (c.rightStart === c.rightEnd && c.leftEnd > c.leftStart) {
        rightDeletions.add(c.rightStart);
      }
    }

    const nonMove = model.connectors
      .filter((c) => c.kind !== "move")
      .sort((a, b) => a.leftStart - b.leftStart || a.rightStart - b.rightStart);

    const bounds: ElasticScrollAnchor[] = [];
    let curL = 0;
    let curR = 0;
    for (const c of nonMove) {
      const cL0 = offset + c.leftStart;
      const cL1 = offset + c.leftEnd;
      const cR0 = offset + c.rightStart;
      const cR1 = offset + c.rightEnd;
      if (cL0 > curL || cR0 > curR) {
        bounds.push({ leftStart: curL, leftEnd: cL0, rightStart: curR, rightEnd: cR0 });
      }
      bounds.push({ leftStart: cL0, leftEnd: cL1, rightStart: cR0, rightEnd: cR1 });
      curL = cL1;
      curR = cR1;
    }
    if (curL < leftCount || curR < rightCount) {
      bounds.push({ leftStart: curL, leftEnd: leftCount, rightStart: curR, rightEnd: rightCount });
    }

    return {
      leftRowConnector: leftMap,
      rightRowConnector: rightMap,
      movedLeftRows: movedLeft,
      movedRightRows: movedRight,
      leftInsertionBoundaries: leftInsertions,
      rightDeletionBoundaries: rightDeletions,
      segmentRowBounds: bounds,
    };
  }, [model.connectors, offset, leftCount, rightCount]);

  // Initial synchronous SVG path strings so first render (and JSDOM tests) immediately have valid Bezier curves.
  const initialPaths = useMemo(
    () =>
      model.connectors.map((c) => {
        const lStart = offset + c.leftStart;
        const lEnd = offset + c.leftEnd;
        const rStart = offset + c.rightStart;
        const rEnd = offset + c.rightEnd;
        const ly1 = lStart * ROW_HEIGHT_FALLBACK;
        const ly2 = lEnd > lStart ? lEnd * ROW_HEIGHT_FALLBACK : ly1 + 2;
        const ry1 = rStart * ROW_HEIGHT_FALLBACK;
        const ry2 = rEnd > rStart ? rEnd * ROW_HEIGHT_FALLBACK : ry1 + 2;
        return buildConnectorPath(ly1, ly2, ry1, ry2);
      }),
    [model.connectors, offset]
  );

  const applyScrollFrame = useCallback(() => {
    const metrics = metricsRef.current;
    if (!metrics) return;

    const rawScroll = scrollerRef.current?.scrollTop ?? 0;
    const { totalLeftH, totalRightH, maxScroll, viewportH, pixelSegments, connectorSpans } =
      metrics;
    const maxLeft = Math.max(0, totalLeftH - viewportH);
    const maxRight = Math.max(0, totalRightH - viewportH);

    let leftY = 0;
    let rightY = 0;
    if (maxScroll > 0 && rawScroll > 0) {
      const clampedScroll = Math.min(maxScroll, rawScroll);
      const { leftY: tLeft, rightY: tRight } = computeRibbonTimelineOffsets(
        clampedScroll,
        pixelSegments
      );
      leftY = Math.max(0, Math.min(maxLeft, tLeft));
      rightY = Math.max(0, Math.min(maxRight, tRight));
    }

    if (leftContentRef.current) {
      leftContentRef.current.style.transform = `translate3d(0, ${-leftY}px, 0)`;
    }
    if (rightContentRef.current) {
      rightContentRef.current.style.transform = `translate3d(0, ${-rightY}px, 0)`;
    }
    connectorSpans.forEach((span, idx) => {
      const pathEl = pathRefs.current[idx];
      if (!pathEl) return;
      pathEl.setAttribute(
        "d",
        buildConnectorPath(
          span.ly1 - leftY,
          span.ly2 - leftY,
          span.ry1 - rightY,
          span.ry2 - rightY
        )
      );
    });
  }, []);

  const measureLayout = useCallback(() => {
    leftRowRefs.current.length = leftCount;
    rightRowRefs.current.length = rightCount;
    const totalLeftH = Math.max(
      leftCount > 0 ? rowOffsetTop(leftRowRefs.current, leftCount, leftCount) : 0,
      leftContentRef.current?.offsetHeight ?? 0
    );
    const totalRightH = Math.max(
      rightCount > 0 ? rowOffsetTop(rightRowRefs.current, rightCount, rightCount) : 0,
      rightContentRef.current?.offsetHeight ?? 0
    );

    const pixelSegments: ElasticScrollAnchor[] = segmentRowBounds.map((seg) => ({
      leftStart: rowOffsetTop(leftRowRefs.current, seg.leftStart, leftCount),
      leftEnd: rowOffsetTop(leftRowRefs.current, seg.leftEnd, leftCount),
      rightStart: rowOffsetTop(rightRowRefs.current, seg.rightStart, rightCount),
      rightEnd: rowOffsetTop(rightRowRefs.current, seg.rightEnd, rightCount),
    }));

    const { totalHeight } = computeRibbonTimelineOffsets(0, pixelSegments);
    const totalTimelineH = Math.max(1, totalHeight, totalLeftH, totalRightH);
    const stageHeight = fillHeight ? stageRef.current?.clientHeight ?? 0 : 0;
    const winCap =
      stageHeight > 0
        ? Math.max(160, stageHeight)
        : typeof window !== "undefined" && window.innerHeight > 0
        ? Math.max(240, Math.round(window.innerHeight * 0.65))
        : DEFAULT_MAX_VIEWPORT;
    const viewportH = Math.min(totalTimelineH, winCap);
    const maxLeft = Math.max(0, totalLeftH - viewportH);
    const maxRight = Math.max(0, totalRightH - viewportH);
    const maxScroll = computeRibbonMaxScroll(maxLeft, maxRight, pixelSegments);
    const spacerH = viewportH + maxScroll;

    const connectorSpans: MeasuredConnectorSpan[] = model.connectors.map((c) => {
      const ly1 = rowOffsetTop(leftRowRefs.current, offset + c.leftStart, leftCount);
      const ly2 =
        c.leftEnd > c.leftStart
          ? rowOffsetTop(leftRowRefs.current, offset + c.leftEnd, leftCount)
          : ly1 + 2;
      const ry1 = rowOffsetTop(rightRowRefs.current, offset + c.rightStart, rightCount);
      const ry2 =
        c.rightEnd > c.rightStart
          ? rowOffsetTop(rightRowRefs.current, offset + c.rightEnd, rightCount)
          : ry1 + 2;
      const timelineTop = ribbonConnectorTimelineTop(ly1, ry1, pixelSegments);
      return { connector: c, ly1, ly2, ry1, ry2, timelineTop };
    });

    metricsRef.current = {
      pixelSegments,
      connectorSpans,
      totalLeftH,
      totalRightH,
      maxScroll,
      viewportH,
    };

    setLayoutHeights((prev) =>
      prev.spacer === spacerH && prev.viewport === viewportH
        ? prev
        : { spacer: spacerH, viewport: viewportH }
    );
    applyScrollFrame();
  }, [
    applyScrollFrame,
    collapsedFoldStarts,
    fillHeight,
    leftCount,
    model.connectors,
    offset,
    rightCount,
    segmentRowBounds,
  ]);

  useLayoutEffect(() => {
    measureLayout();
  }, [measureLayout]);

  useEffect(() => {
    const target = (fillHeight ? stageRef.current : null) ?? viewportRef.current ?? scrollerRef.current;
    if (!target) return;
    let rafId: number | null = null;
    const scheduleMeasure = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        measureLayout();
      });
    };
    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleMeasure) : null;
    ro?.observe(target);
    window.addEventListener("resize", scheduleMeasure, { passive: true });
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener("resize", scheduleMeasure);
    };
  }, [fillHeight, measureLayout]);

  const handleMasterScroll = useCallback(() => {
    applyScrollFrame();
  }, [applyScrollFrame]);

  const alignConnector = useCallback(
    (c: RibbonConnector) => {
      setSelectedId(c.id);
      const metrics = metricsRef.current;
      const scroller = scrollerRef.current;
      const span = metrics?.connectorSpans.find((s) => s.connector.id === c.id);
      if (metrics && scroller && span) {
        const target = Math.max(0, span.timelineTop - Math.round(metrics.viewportH * 0.2));
        scroller.scrollTop = Math.min(metrics.maxScroll, target);
        applyScrollFrame();
      }
    },
    [applyScrollFrame]
  );

  const activeConnectorId = hoveredId ?? selectedId;

  const fallbackMinimapModel = useMemo<FileMinimapModel | null>(() => {
    if (!minimapEnabled || minimapModelProp) return null;
    const total = Math.max(leftCount, rightCount, 1);
    const segments = model.connectors.map((c) => {
      const start = offset + (c.rightEnd > c.rightStart ? c.rightStart : c.leftStart);
      const end = offset + (c.rightEnd > c.rightStart ? c.rightEnd : c.leftEnd);
      const span = Math.max(1, end - start);
      return {
        id: c.id,
        hunkId: rowToHunkId?.get(model.rightLines[c.rightStart]?.rowIndex ?? -1) ?? c.id,
        kind: c.kind,
        topPct: Math.max(0, Math.min(0.98, start / total)),
        heightPct: Math.max(0.015, Math.min(1, span / total)),
        label: describeConnector(c),
      };
    });
    const codeLines = model.rightLines.slice(0, 200).map(({ row }) => ({
      indent: (/^(\s*)/.exec(row.text)?.[1].length ?? 0),
      length: row.text.trimEnd().length,
      kind: row.kind === "add" ? ("add" as const) : ("context" as const),
    }));
    return { segments, codeLines, totalLines: total };
  }, [minimapEnabled, minimapModelProp, leftCount, rightCount, model, offset, rowToHunkId]);

  const effectiveMinimapModel = minimapModelProp ?? fallbackMinimapModel;
  const trailingFold = foldsBeforeRow?.get(rows.length);

  const visibleRightLines = useMemo(() => {
    const set = new Set<number>();
    above.forEach((_, i) => set.add(aboveStart + i));
    model.rightLines.forEach(({ row }) => {
      if (row.newLine != null) set.add(row.newLine);
    });
    below.forEach((_, i) => set.add(newLast + 1 + i));
    return set;
  }, [above, aboveStart, below, model.rightLines, newLast]);

  const effectiveFoldRanges = useMemo(
    () =>
      mergeFoldRanges(
        foldRanges,
        computeBlockFoldRanges(
          model.rightLines
            .filter((e) => e.row.newLine != null)
            .map((e) => ({ lineNo: e.row.newLine!, text: e.row.text }))
        )
      ),
    [foldRanges, model.rightLines]
  );
  const activeFolds = useMemo(
    () => filterVisibleFoldRanges(effectiveFoldRanges, visibleRightLines),
    [effectiveFoldRanges, visibleRightLines]
  );
  const hiddenFoldLines = useMemo(
    () => computeHiddenLines(effectiveFoldRanges, collapsedFoldStarts),
    [effectiveFoldRanges, collapsedFoldStarts]
  );
  const hasFoldGutter = activeFolds.size > 0 && Boolean(onToggleFoldStart);

  return (
    <div
      data-testid="ribbon-diff"
      className={fillHeight ? "flex min-h-0 flex-1 flex-col border-collapse bg-white" : "border-collapse"}
    >
      <div
        ref={stageRef}
        className={fillHeight ? "flex min-h-0 flex-1 items-stretch" : "flex items-stretch"}
      >
        <div
          ref={scrollerRef}
          data-testid="ribbon-scroller"
          onScroll={handleMasterScroll}
          style={{ maxHeight: layoutHeights.viewport }}
          className="relative min-w-0 flex-1 overflow-y-auto bg-slate-50/30"
        >
        <div style={{ height: layoutHeights.spacer }} className="relative">
          <div
            ref={viewportRef}
            style={{ height: layoutHeights.viewport }}
            className="sticky top-0 grid grid-cols-[minmax(0,1fr)_40px_minmax(0,1fr)] items-start overflow-hidden"
          >
            {/* Left pane (Before / Old) — single outer scrollbar, GPU-translated inner lines */}
            <div
              data-testid="ribbon-left-pane"
              style={{ height: layoutHeights.viewport }}
              className="relative min-w-0 overflow-hidden border-r border-slate-200 bg-white"
            >
              <div ref={leftContentRef} className="relative will-change-transform">
                {above.map((text, i) => {
                  const newLine = aboveStart + i;
                  const oldLine = newLine - (newFirst - oldFirst);
                  return (
                    <div
                      key={`la-${newLine}`}
                      ref={(el) => {
                        leftRowRefs.current[i] = el;
                      }}
                      className="flex min-h-[20px] bg-slate-50/40 text-slate-600"
                    >
                      <span className="w-11 shrink-0 select-none border-r border-slate-200 px-1.5 text-right text-slate-400">
                        {oldLine}
                      </span>
                      <span className="w-4 shrink-0 select-none" />
                      <div
                        onMouseMove={onLineHover ? (e) => onLineHover(e, newLine, text) : undefined}
                        onMouseLeave={onLineHoverLeave}
                        onClick={onLineTokenClick ? (e) => onLineTokenClick(e, newLine, text) : undefined}
                        className={`min-w-0 flex-1 whitespace-pre-wrap px-2 [overflow-wrap:anywhere] ${
                          canIdeNavigate ? "hw-ide-nav-target" : ""
                        }`}
                      >
                        {renderCodeContent(text, highlightedAbove?.[i], undefined, undefined, diagnosticsByLine?.get(newLine))}
                      </div>
                    </div>
                  );
                })}

                {model.leftLines.map(({ row, rowIndex }, idx) => {
                  const foldBefore = row.kind === "context" ? foldsBeforeRow?.get(rowIndex) : undefined;
                  const isDel = row.kind === "del";
                  const isMoved = movedLeftRows.has(idx);
                  const rowConn = leftRowConnector.get(idx);
                  const isConnActive = Boolean(rowConn && activeConnectorId === rowConn.id);
                  const hasInsertionBefore = leftInsertionBoundaries.has(idx);
                  const marker = row.kind === "del" ? hunkMarkersByRow?.get(rowIndex) : undefined;
                  const hunkId = rowToHunkId?.get(rowIndex);
                  const bg = isMoved
                    ? "bg-violet-50/90"
                    : isDel
                    ? "bg-rose-50/90"
                    : "hover:bg-slate-50";
                  const activeClass =
                    isConnActive && rowConn ? CONNECTOR_STYLE[rowConn.kind].activeRing : "";
                  const markerStripe = marker
                    ? marker.active
                      ? "border-l-2 border-l-sky-500"
                      : marker.reviewed
                      ? "border-l-2 border-l-emerald-500"
                      : "border-l-2 border-l-transparent"
                    : "";
                  const gutter = isMoved
                    ? "bg-violet-100/70 text-violet-700"
                    : isDel
                    ? "bg-rose-100/50 text-rose-700"
                    : "text-slate-400";
                  return (
                    <Fragment key={`l-${idx}`}>
                      {foldBefore && (
                        <button
                          type="button"
                          onClick={() => onExpandFold?.(foldBefore.id)}
                          className="flex h-[22px] w-full items-center justify-center border-y border-slate-200/80 bg-slate-50 px-2 font-sans text-[11px] font-medium text-[var(--hw-accent-text)] hover:bg-[var(--hw-accent-soft)]"
                        >
                          ⋯ {foldBefore.hiddenCount} unchanged {foldBefore.hiddenCount === 1 ? "line" : "lines"} ⋯
                        </button>
                      )}
                      <div
                        data-hunk-id={marker?.hunkId}
                        data-active={marker ? (marker.active ? "true" : "false") : undefined}
                        data-reviewed={marker ? (marker.reviewed ? "true" : "false") : undefined}
                        data-insertion-line={hasInsertionBefore ? "true" : undefined}
                        ref={(el) => {
                          leftRowRefs.current[offset + idx] = el;
                        }}
                        onMouseDown={hunkId && onActivateHunk ? () => onActivateHunk(hunkId) : undefined}
                        onMouseEnter={rowConn ? () => setHoveredId(rowConn.id) : undefined}
                        onMouseLeave={
                          rowConn
                            ? () => setHoveredId((curr) => (curr === rowConn.id ? null : curr))
                            : undefined
                        }
                        className={`flex min-h-[20px] transition-shadow ${bg} ${activeClass} ${markerStripe} ${
                          hasInsertionBefore ? "border-t-2 border-t-emerald-500" : ""
                        }`}
                      >
                        <span
                          className={`w-11 shrink-0 select-none border-r border-slate-200 px-1.5 text-right ${gutter}`}
                        >
                          {row.oldLine ?? ""}
                        </span>
                        <span
                          className={`w-4 shrink-0 select-none text-center font-semibold ${
                            isMoved ? "text-violet-700" : isDel ? "text-rose-700" : "text-slate-400"
                          }`}
                        >
                          {isMoved ? "⇄" : isDel ? "−" : ""}
                        </span>
                        <div className="min-w-0 flex-1 whitespace-pre-wrap px-2 text-slate-900 [overflow-wrap:anywhere]">
                          {renderCodeContent(
                            row.text,
                            highlightedRows?.[rowIndex],
                            intralinePairs.get(rowIndex),
                            isMoved
                              ? "rounded-xs bg-violet-200/80 text-inherit"
                              : "rounded-xs bg-rose-200/80 text-inherit"
                          )}
                        </div>
                      </div>
                    </Fragment>
                  );
                })}

                {trailingFold && (
                  <button
                    type="button"
                    onClick={() => onExpandFold?.(trailingFold.id)}
                    className="flex h-[22px] w-full items-center justify-center border-y border-slate-200/80 bg-slate-50 px-2 font-sans text-[11px] font-medium text-[var(--hw-accent-text)] hover:bg-[var(--hw-accent-soft)]"
                  >
                    ⋯ {trailingFold.hiddenCount} unchanged {trailingFold.hiddenCount === 1 ? "line" : "lines"} ⋯
                  </button>
                )}

                {leftInsertionBoundaries.has(model.leftLines.length) && (
                  <div
                    data-insertion-line="true"
                    className="h-0.5 w-full bg-emerald-500"
                    aria-hidden="true"
                  />
                )}

                {below.map((text, i) => (
                  <div
                    key={`lb-${oldLast + 1 + i}`}
                    ref={(el) => {
                      leftRowRefs.current[offset + model.leftLines.length + i] = el;
                    }}
                    className="flex min-h-[20px] bg-slate-50/40 text-slate-600"
                  >
                    <span className="w-11 shrink-0 select-none border-r border-slate-200 px-1.5 text-right text-slate-400">
                      {oldLast + 1 + i}
                    </span>
                    <span className="w-4 shrink-0 select-none" />
                    <div className="min-w-0 flex-1 whitespace-pre-wrap px-2 [overflow-wrap:anywhere]">
                      {renderPlainTokens(text, highlightedBelow?.[i])}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Center Bezier connector gutter */}
            <div
              style={{ height: layoutHeights.viewport }}
              className="relative w-[40px] select-none overflow-hidden bg-slate-50/60"
            >
              <svg
                width={GUTTER_WIDTH}
                height={layoutHeights.viewport}
                viewBox={`0 0 ${GUTTER_WIDTH} ${layoutHeights.viewport}`}
                preserveAspectRatio="none"
                className="block h-full w-full overflow-visible"
              >
                {model.connectors.map((c, idx) => {
                  const st = CONNECTOR_STYLE[c.kind];
                  const isActive = activeConnectorId === c.id;
                  const dimmed = activeConnectorId !== null && !isActive;
                  const label = `${describeConnector(c)} — click to align`;
                  return (
                    <path
                      key={c.id}
                      ref={(el) => {
                        pathRefs.current[idx] = el;
                      }}
                      d={initialPaths[idx]}
                      role="button"
                      tabIndex={0}
                      aria-label={label}
                      aria-pressed={selectedId === c.id}
                      fill={isActive ? st.hoverFill : st.fill}
                      stroke={st.stroke}
                      strokeWidth={isActive ? 2 : 1}
                      strokeDasharray={c.kind === "move" ? "3 2" : undefined}
                      opacity={dimmed ? 0.45 : 1}
                      className="cursor-pointer transition-opacity focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--hw-accent)]"
                      onMouseEnter={() => setHoveredId(c.id)}
                      onMouseLeave={() => setHoveredId((curr) => (curr === c.id ? null : curr))}
                      onClick={() => alignConnector(c)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          alignConnector(c);
                        }
                      }}
                    >
                      <title>{label}</title>
                    </path>
                  );
                })}
              </svg>
            </div>

            {/* Right pane (After / Final) — single outer scrollbar, GPU-translated inner lines */}
            <div
              data-testid="ribbon-right-pane"
              style={{ height: layoutHeights.viewport }}
              className="relative min-w-0 overflow-hidden border-l border-slate-200 bg-white"
            >
              <div ref={rightContentRef} className="relative will-change-transform">
                {above.map((text, i) => {
                  const newLine = aboveStart + i;
                  return (
                    <div
                      key={`ra-${newLine}`}
                      data-line={newLine}
                      ref={(el) => {
                        rightRowRefs.current[i] = el;
                      }}
                      className="flex min-h-[20px] bg-slate-50/40 text-slate-600"
                    >
                      <span className="w-11 shrink-0 select-none border-r border-slate-200 px-1.5 text-right text-slate-400">
                        {newLine}
                      </span>
                      <span className="w-4 shrink-0 select-none" />
                      <div
                        onMouseMove={onLineHover ? (e) => onLineHover(e, newLine, text) : undefined}
                        onMouseLeave={onLineHoverLeave}
                        onClick={onLineTokenClick ? (e) => onLineTokenClick(e, newLine, text) : undefined}
                        className={`min-w-0 flex-1 whitespace-pre-wrap px-2 [overflow-wrap:anywhere] ${
                          canIdeNavigate ? "hw-ide-nav-target" : ""
                        }`}
                      >
                        {renderCodeContent(text, highlightedAbove?.[i], undefined, undefined, diagnosticsByLine?.get(newLine))}
                      </div>
                    </div>
                  );
                })}

                {model.rightLines.map(({ row, rowIndex }, idx) => {
                  if (row.newLine != null && hiddenFoldLines.has(row.newLine)) return null;
                  const foldBefore = row.kind === "context" ? foldsBeforeRow?.get(rowIndex) : undefined;
                  const foldRange = row.newLine != null ? activeFolds.get(row.newLine) : undefined;
                  const isFoldCollapsed = row.newLine != null && Boolean(collapsedFoldStarts?.has(row.newLine));
                  const isFnLine = foldRange?.kind === "function";
                  const isAdd = row.kind === "add";
                  const isMoved = movedRightRows.has(idx);
                  const rowConn = rightRowConnector.get(idx);
                  const isConnActive = Boolean(rowConn && activeConnectorId === rowConn.id);
                  const hasDeletionBefore = rightDeletionBoundaries.has(idx);
                  const marker = row.kind !== "del" ? hunkMarkersByRow?.get(rowIndex) : undefined;
                  const hunkId = rowToHunkId?.get(rowIndex);
                  const bg = isMoved
                    ? "bg-violet-50/90"
                    : isAdd
                    ? "bg-emerald-50/90"
                    : "hover:bg-slate-50";
                  const activeClass =
                    isConnActive && rowConn ? CONNECTOR_STYLE[rowConn.kind].activeRing : "";
                  const markerStripe = marker
                    ? marker.active
                      ? "border-l-2 border-l-sky-500"
                      : marker.reviewed
                      ? "border-l-2 border-l-emerald-500"
                      : "border-l-2 border-l-transparent"
                    : "";
                  const gutter = isMoved
                    ? "bg-violet-100/70 text-violet-700"
                    : isAdd
                    ? "bg-emerald-100/50 text-emerald-700"
                    : "text-slate-400";
                  return (
                    <Fragment key={`r-${idx}`}>
                      {foldBefore && (
                        <button
                          type="button"
                          data-testid={`ribbon-fold-${foldBefore.id}`}
                          onClick={() => onExpandFold?.(foldBefore.id)}
                          className="flex h-[22px] w-full items-center justify-center border-y border-slate-200/80 bg-slate-50 px-2 font-sans text-[11px] font-medium text-[var(--hw-accent-text)] hover:bg-[var(--hw-accent-soft)]"
                        >
                          ⋯ {foldBefore.hiddenCount} unchanged {foldBefore.hiddenCount === 1 ? "line" : "lines"} ⋯
                        </button>
                      )}
                      <div
                        data-line={row.newLine ?? undefined}
                        data-hunk-id={marker?.hunkId}
                        data-active={marker ? (marker.active ? "true" : "false") : undefined}
                        data-reviewed={marker ? (marker.reviewed ? "true" : "false") : undefined}
                        data-deletion-line={hasDeletionBefore ? "true" : undefined}
                        ref={(el) => {
                          rightRowRefs.current[offset + idx] = el;
                        }}
                        onMouseDown={hunkId && onActivateHunk ? () => onActivateHunk(hunkId) : undefined}
                        onMouseEnter={rowConn ? () => setHoveredId(rowConn.id) : undefined}
                        onMouseLeave={
                          rowConn
                            ? () => setHoveredId((curr) => (curr === rowConn.id ? null : curr))
                            : undefined
                        }
                        className={`group flex min-h-[20px] transition-shadow ${bg} ${activeClass} ${markerStripe} ${
                          hasDeletionBefore ? "border-t-2 border-t-rose-500" : ""
                        }`}
                      >
                        {hasFoldGutter && (
                          <span className="flex w-4 shrink-0 select-none items-center justify-center">
                            {foldRange && row.newLine != null && (
                              <button
                                type="button"
                                aria-label={isFoldCollapsed ? `Expand block at line ${row.newLine}` : `Fold block at line ${row.newLine}`}
                                aria-expanded={!isFoldCollapsed}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onToggleFoldStart?.(row.newLine!);
                                }}
                                className="inline-flex h-4 w-4 items-center justify-center rounded text-slate-400 hover:bg-slate-200/80 hover:text-slate-800"
                              >
                                {isFoldCollapsed ? (
                                  <IconChevronRight className="h-3 w-3" />
                                ) : (
                                  <IconChevronDown className="h-3 w-3" />
                                )}
                              </button>
                            )}
                          </span>
                        )}
                        <span
                          className={`w-11 shrink-0 select-none border-r border-slate-200 px-1.5 text-right ${gutter}`}
                        >
                          {row.newLine ?? ""}
                        </span>
                        <span
                          className={`w-4 shrink-0 select-none text-center font-semibold ${
                            isMoved ? "text-violet-700" : isAdd ? "text-emerald-700" : "text-slate-400"
                          }`}
                        >
                          {isMoved ? "⇄" : isAdd ? "+" : ""}
                        </span>
                        <div
                          onMouseMove={
                            onLineHover && row.newLine != null
                              ? (e) => onLineHover(e, row.newLine, row.text)
                              : undefined
                          }
                          onMouseLeave={onLineHoverLeave}
                          onClick={
                            onLineTokenClick && row.newLine != null
                              ? (e) => onLineTokenClick(e, row.newLine, row.text)
                              : undefined
                          }
                          className={`min-w-0 flex-1 whitespace-pre-wrap px-2 text-slate-900 [overflow-wrap:anywhere] ${
                            canIdeNavigate && row.newLine != null ? "hw-ide-nav-target" : ""
                          }`}
                        >
                          {renderCodeContent(
                            row.text,
                            highlightedRows?.[rowIndex],
                            intralinePairs.get(rowIndex),
                            isMoved
                              ? "rounded-xs bg-violet-200/80 text-inherit"
                              : "rounded-xs bg-emerald-200/80 text-inherit",
                            row.newLine != null ? diagnosticsByLine?.get(row.newLine) : undefined
                          )}
                          {isFoldCollapsed && foldRange && row.newLine != null && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onToggleFoldStart?.(row.newLine!);
                              }}
                              className="ml-2 inline-flex items-center gap-0.5 rounded-full border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-1.5 py-0 font-sans text-[9.5px] font-medium text-slate-600 hover:border-[var(--hw-accent)] hover:text-[var(--hw-accent-text)]"
                            >
                              <IconChevronRight className="h-2.5 w-2.5" />
                              <span>{countFoldedVisibleLines(foldRange, visibleRightLines)} folded</span>
                            </button>
                          )}
                        </div>
                        {isFnLine && onExplainFunction && foldRange && row.newLine != null && (
                          <button
                            type="button"
                            data-testid="line-explain-fn-btn"
                            aria-label="Explain function"
                            title="Explain this function (Black Box + Slides)"
                            onClick={(e) => {
                              e.stopPropagation();
                              onExplainFunction(row.newLine!, foldRange.end_line, foldRange.label ?? row.text.trim());
                            }}
                            className="mr-1.5 hidden h-5 w-5 shrink-0 items-center justify-center self-center rounded text-[var(--hw-accent-text)] hover:bg-[var(--hw-accent-soft)] group-hover:inline-flex"
                          >
                            <IconSparkles className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    </Fragment>
                  );
                })}

                {trailingFold && (
                  <button
                    type="button"
                    data-testid={`ribbon-fold-${trailingFold.id}`}
                    onClick={() => onExpandFold?.(trailingFold.id)}
                    className="flex h-[22px] w-full items-center justify-center border-y border-slate-200/80 bg-slate-50 px-2 font-sans text-[11px] font-medium text-[var(--hw-accent-text)] hover:bg-[var(--hw-accent-soft)]"
                  >
                    ⋯ {trailingFold.hiddenCount} unchanged {trailingFold.hiddenCount === 1 ? "line" : "lines"} ⋯
                  </button>
                )}

                {rightDeletionBoundaries.has(model.rightLines.length) && (
                  <div
                    data-deletion-line="true"
                    className="h-0.5 w-full bg-rose-500"
                    aria-hidden="true"
                  />
                )}

                {below.map((text, i) => {
                  const belowLine = newLast + 1 + i;
                  return (
                    <div
                      key={`rb-${belowLine}`}
                      data-line={belowLine}
                      ref={(el) => {
                        rightRowRefs.current[offset + model.rightLines.length + i] = el;
                      }}
                      className="flex min-h-[20px] bg-slate-50/40 text-slate-600"
                    >
                      <span className="w-11 shrink-0 select-none border-r border-slate-200 px-1.5 text-right text-slate-400">
                        {belowLine}
                      </span>
                      <span className="w-4 shrink-0 select-none" />
                      <div
                        onMouseMove={onLineHover ? (e) => onLineHover(e, belowLine, text) : undefined}
                        onMouseLeave={onLineHoverLeave}
                        onClick={onLineTokenClick ? (e) => onLineTokenClick(e, belowLine, text) : undefined}
                        className={`min-w-0 flex-1 whitespace-pre-wrap px-2 [overflow-wrap:anywhere] ${
                          canIdeNavigate ? "hw-ide-nav-target" : ""
                        }`}
                      >
                        {diagnosticsByLine?.get(belowLine)?.length
                          ? renderCodeContent(text, highlightedBelow?.[i], undefined, undefined, diagnosticsByLine.get(belowLine))
                          : renderPlainTokens(text, highlightedBelow?.[i])}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
        </div>

        {minimapEnabled && effectiveMinimapModel && (
          <RibbonScrollMinimap
            scrollerRef={scrollerRef}
            viewportH={layoutHeights.viewport}
            spacerH={layoutHeights.spacer}
            style={minimapStyle}
            model={effectiveMinimapModel}
            diagnosticTicks={diagnosticTicks}
            onJumpToPct={(pct) => {
              const scroller = scrollerRef.current;
              const maxScroll = Math.max(0, layoutHeights.spacer - layoutHeights.viewport);
              if (scroller) {
                scroller.scrollTop = pct * maxScroll;
                applyScrollFrame();
              }
            }}
            onJumpToHunk={(hunkId, fallbackPct) => {
              onActivateHunk?.(hunkId);
              const metrics = metricsRef.current;
              const scroller = scrollerRef.current;
              if (!metrics || !scroller) return;
              if (rowToHunkId) {
                for (const [rIdx, hId] of rowToHunkId.entries()) {
                  if (hId !== hunkId) continue;
                  const targetLeftIdx = model.leftLines.findIndex((l) => l.rowIndex === rIdx);
                  const targetRightIdx = model.rightLines.findIndex((l) => l.rowIndex === rIdx);
                  const ly =
                    targetLeftIdx >= 0
                      ? rowOffsetTop(leftRowRefs.current, offset + targetLeftIdx, leftCount)
                      : 0;
                  const ry =
                    targetRightIdx >= 0
                      ? rowOffsetTop(rightRowRefs.current, offset + targetRightIdx, rightCount)
                      : 0;
                  const t = ribbonConnectorTimelineTop(ly, ry, metrics.pixelSegments);
                  scroller.scrollTop = Math.min(
                    metrics.maxScroll,
                    Math.max(0, t - Math.round(metrics.viewportH * 0.2))
                  );
                  applyScrollFrame();
                  return;
                }
              }
              scroller.scrollTop = fallbackPct * metrics.maxScroll;
              applyScrollFrame();
            }}
          />
        )}
      </div>
    </div>
  );
}
