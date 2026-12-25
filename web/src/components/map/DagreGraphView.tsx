import { useEffect, useMemo, useRef } from "react";
import dagre from "@dagrejs/dagre";
import {
  Background,
  Handle,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useTheme } from "../../lib/theme";
import type { Chapter, ChapterEdge, RiskLevel } from "../../types/api";

const FIT_OPTIONS = { padding: 0.06, minZoom: 0.6, maxZoom: 1 };
const NODE_W = 210;
const NODE_H = 94;

const RISK_STYLES: Record<RiskLevel, string> = {
  high: "bg-rose-50 text-rose-800 border-rose-200",
  medium: "bg-amber-50 text-amber-800 border-amber-200",
  low: "bg-emerald-50 text-emerald-800 border-emerald-200",
};

const RISK_STRIPE: Record<RiskLevel, string> = {
  high: "border-l-rose-500",
  medium: "border-l-amber-500",
  low: "border-l-emerald-500",
};

interface ChapterNodeData extends Record<string, unknown> {
  chapter: Chapter;
  reviewedCount: number;
  totalCount: number;
  active: boolean;
  onSelect: (id: string) => void;
}

function countChapterReviewed(
  chapter: Chapter,
  reviewedHashes: Set<string>,
  hunkContentHashes: Map<string, string>
): { reviewed: number; total: number } {
  let reviewed = 0;
  for (const hunkId of chapter.hunk_ids) {
    const hash = hunkContentHashes.get(hunkId);
    if (hash && reviewedHashes.has(hash)) {
      reviewed += 1;
    }
  }
  return { reviewed, total: chapter.hunk_ids.length };
}

function ChapterNode({ data }: NodeProps<Node<ChapterNodeData>>) {
  const { chapter, reviewedCount, totalCount, active, onSelect } = data;
  const complete = totalCount > 0 && reviewedCount === totalCount;
  const pct = totalCount > 0 ? Math.round((reviewedCount / totalCount) * 100) : 0;

  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        onSelect(chapter.id);
      }}
      className={`w-[210px] rounded-lg border border-l-4 px-3 py-2 text-left shadow-sm transition ${
        RISK_STRIPE[chapter.risk]
      } ${
        active
          ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] ring-2 ring-[var(--hw-accent)]/25"
          : "border-[var(--hw-border-strong)] bg-[var(--hw-card)] hover:border-[var(--hw-accent)]"
      }`}
    >
      <Handle type="target" position={Position.Left} className="!bg-slate-400" />
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[11px] text-slate-500">#{chapter.order}</span>
        <span
          className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
            RISK_STYLES[chapter.risk]
          }`}
        >
          {chapter.risk}
        </span>
      </div>
      <div className="mt-1 line-clamp-2 text-xs font-semibold leading-snug text-slate-900" title={chapter.title}>
        {chapter.title}
      </div>
      <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-600">
        <span>
          {reviewedCount}/{totalCount} hunks
        </span>
        {complete && <span className="font-medium text-emerald-700">Reviewed</span>}
      </div>
      <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-[var(--hw-subtle)]">
        <div className="h-full rounded-full bg-emerald-500 transition-all" style={{ width: `${pct}%` }} />
      </div>
      <Handle type="source" position={Position.Right} className="!bg-slate-400" />
    </button>
  );
}

const NODE_TYPES = { chapterNode: ChapterNode };

function edgeOpacity(edge: ChapterEdge, activeChapterId: string | null): number {
  if (!activeChapterId) return 0.9;
  return edge.from_chapter === activeChapterId || edge.to_chapter === activeChapterId ? 1 : 0.35;
}

function buildDagreLayout(
  featureChapters: Chapter[],
  edges: ChapterEdge[],
  activeChapterId: string | null,
  reviewedHashes: Set<string>,
  hunkContentHashes: Map<string, string>,
  onSelectChapter: (id: string) => void,
  labelAll: boolean,
  isDark: boolean
): { nodes: Array<Node<ChapterNodeData>>; flowEdges: Edge[]; graphHeight: number } {
  const featureIds = new Set(featureChapters.map((c) => c.id));
  const validEdges = edges.filter(
    (e) => featureIds.has(e.from_chapter) && featureIds.has(e.to_chapter)
  );

  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: labelAll ? 40 : 22, ranksep: labelAll ? 260 : 120 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const ch of featureChapters) {
    g.setNode(ch.id, { width: NODE_W, height: NODE_H });
  }
  if (validEdges.length > 0) {
    for (const edge of validEdges) g.setEdge(edge.from_chapter, edge.to_chapter);
  } else {
    // No dependency data: lay chapters out as a single reading-order row.
    for (let i = 1; i < featureChapters.length; i += 1) {
      g.setEdge(featureChapters[i - 1].id, featureChapters[i].id);
    }
  }
  dagre.layout(g);

  const nodes: Array<Node<ChapterNodeData>> = featureChapters.map((ch, idx) => {
    const pos = g.node(ch.id) ?? { x: idx * (NODE_W + 64), y: 40 };
    const { reviewed, total } = countChapterReviewed(ch, reviewedHashes, hunkContentHashes);
    return {
      id: ch.id,
      type: "chapterNode",
      position: { x: pos.x - NODE_W / 2, y: pos.y - NODE_H / 2 },
      data: {
        chapter: ch,
        reviewedCount: reviewed,
        totalCount: total,
        active: ch.id === activeChapterId,
        onSelect: onSelectChapter,
      },
    };
  });

  const flowEdges: Edge[] = validEdges.map((e, idx) => ({
    id: `${e.from_chapter}->${e.to_chapter}-${idx}`,
    source: e.from_chapter,
    target: e.to_chapter,
    // Only the active chapter's links are labelled; labelling all of them makes the map unreadable.
    label:
      labelAll || e.from_chapter === activeChapterId || e.to_chapter === activeChapterId
        ? e.label.length > 34 && !labelAll
          ? `${e.label.slice(0, 33)}…`
          : e.label
        : undefined,
    zIndex: e.from_chapter === activeChapterId || e.to_chapter === activeChapterId ? 1 : 0,
    animated: false,
    style:
      e.kind === "static"
        ? {
            stroke: "var(--hw-accent)",
            strokeWidth: 2,
            opacity: edgeOpacity(e, activeChapterId),
          }
        : {
            stroke: isDark ? "#94a3b8" : "#64748b",
            strokeWidth: 2,
            strokeDasharray: "6 4",
            opacity: edgeOpacity(e, activeChapterId),
          },
    labelStyle: { fill: isDark ? "#cbd5e1" : "#334155", fontSize: 10 },
    labelBgStyle: { fill: isDark ? "#151925" : "#ffffff", fillOpacity: 0.95 },
  }));

  return { nodes, flowEdges, graphHeight: g.graph().height ?? NODE_H };
}

export interface DagreGraphViewProps {
  chapters: Chapter[];
  edges: ChapterEdge[];
  activeChapterId: string | null;
  reviewedHashes: Set<string>;
  hunkContentHashes: Map<string, string>;
  full: boolean;
  focusOnly: boolean;
  fitNonce: number;
  onSelectChapter: (id: string) => void;
}

export default function DagreGraphView({
  chapters,
  edges,
  activeChapterId,
  reviewedHashes,
  hunkContentHashes,
  full,
  focusOnly,
  fitNonce,
  onSelectChapter,
}: DagreGraphViewProps) {
  const flowRef = useRef<ReactFlowInstance<Node<ChapterNodeData>, Edge> | null>(null);
  const { resolved: theme } = useTheme();
  const isDark = theme === "dark";

  const { visibleGraphChapters, visibleGraphEdges } = useMemo(() => {
    if (!focusOnly || !activeChapterId) {
      return { visibleGraphChapters: chapters, visibleGraphEdges: edges };
    }
    const relatedIds = new Set<string>([activeChapterId]);
    for (const e of edges) {
      if (e.from_chapter === activeChapterId) relatedIds.add(e.to_chapter);
      if (e.to_chapter === activeChapterId) relatedIds.add(e.from_chapter);
    }
    return {
      visibleGraphChapters: chapters.filter((c) => relatedIds.has(c.id)),
      visibleGraphEdges: edges.filter(
        (e) => relatedIds.has(e.from_chapter) && relatedIds.has(e.to_chapter)
      ),
    };
  }, [focusOnly, activeChapterId, chapters, edges]);

  const { nodes, flowEdges, graphHeight } = useMemo(
    () =>
      buildDagreLayout(
        visibleGraphChapters,
        visibleGraphEdges,
        activeChapterId,
        reviewedHashes,
        hunkContentHashes,
        onSelectChapter,
        full || focusOnly,
        isDark
      ),
    [
      visibleGraphChapters,
      visibleGraphEdges,
      activeChapterId,
      reviewedHashes,
      hunkContentHashes,
      onSelectChapter,
      full,
      focusOnly,
      isDark,
    ]
  );

  const layoutKey = useMemo(
    () =>
      visibleGraphChapters.map((c) => c.id).join("|") +
      `#${flowEdges.length}#${full ? "full" : "strip"}#${focusOnly ? "focus" : "all"}`,
    [visibleGraphChapters, flowEdges.length, full, focusOnly]
  );

  useEffect(() => {
    if (fitNonce > 0) {
      void flowRef.current?.fitView(FIT_OPTIONS);
    }
  }, [fitNonce]);

  return (
    <div
      data-testid="system-map-graph"
      className={`bg-slate-50 ${full ? "min-h-0 min-w-0 flex-1" : "w-full"}`}
      style={
        full
          ? undefined
          : {
              height: Math.min(340, Math.max(130, Math.round(graphHeight * 0.8) + 24)),
              maxHeight: "38vh",
            }
      }
    >
      <ReactFlow
        key={layoutKey}
        nodes={nodes}
        edges={flowEdges}
        nodeTypes={NODE_TYPES}
        colorMode={theme}
        style={{ background: isDark ? "#0f172a" : "#f8fafc" }}
        fitView
        fitViewOptions={FIT_OPTIONS}
        onInit={(instance) => {
          flowRef.current = instance;
        }}
        zoomOnDoubleClick={false}
        minZoom={0.3}
        maxZoom={1.5}
        panOnScroll
        zoomOnScroll={false}
        nodesDraggable={false}
        nodesConnectable={false}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_event, node) => onSelectChapter(node.id)}
      >
        <Background color={isDark ? "#334155" : "#cbd5e1"} gap={18} />
      </ReactFlow>
    </div>
  );
}
