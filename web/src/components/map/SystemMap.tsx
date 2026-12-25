import { Suspense, lazy, useMemo, useState } from "react";
import type { Chapter, ChapterEdge, RiskLevel } from "../../types/api";
import {
  IconCheck,
  IconColumns,
  IconCrosshair,
  IconFit,
  IconGitBranch,
  IconListOrdered,
  IconMaximize,
  IconMinimize,
  IconTable,
} from "../ui/Icons";

const LazyDagreGraphView = lazy(() => import("./DagreGraphView"));

export type MapViewKind = "story" | "graph" | "lanes" | "table";

export interface HunkFileLocation {
  repoId: string;
  relPath: string;
}

export interface SystemMapProps {
  chapters: Chapter[];
  edges: ChapterEdge[];
  activeChapterId: string | null;
  reviewedHashes: Set<string>;
  hunkContentHashes: Map<string, string>;
  hunkFiles?: Map<string, HunkFileLocation>;
  compact: boolean;
  /** Map-only view: the map fills the page and a side panel summarises the selected chapter. */
  full: boolean;
  onSelectChapter: (chapterId: string) => void;
  onToggleCompact: () => void;
  onToggleFull: () => void;
  /** Leaves the map-only view and opens the chapter's diff. */
  onOpenChapter: (chapterId: string) => void;
}

const RISK_STYLES: Record<RiskLevel, string> = {
  high: "bg-rose-50 text-rose-800 border-rose-200",
  medium: "bg-amber-50 text-amber-800 border-amber-200",
  low: "bg-emerald-50 text-emerald-800 border-emerald-200",
};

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

interface IndexedChapterEdges {
  chapterById: Map<string, Chapter>;
  incomingByChapter: Map<string, ChapterEdge[]>;
  outgoingByChapter: Map<string, ChapterEdge[]>;
}

function indexChapterEdges(chapters: Chapter[], edges: ChapterEdge[]): IndexedChapterEdges {
  const chapterById = new Map(chapters.map((c) => [c.id, c]));
  const incomingByChapter = new Map<string, ChapterEdge[]>();
  const outgoingByChapter = new Map<string, ChapterEdge[]>();
  for (const e of edges) {
    if (!chapterById.has(e.from_chapter) || !chapterById.has(e.to_chapter)) continue;
    const outList = outgoingByChapter.get(e.from_chapter) ?? [];
    outList.push(e);
    outgoingByChapter.set(e.from_chapter, outList);

    const inList = incomingByChapter.get(e.to_chapter) ?? [];
    inList.push(e);
    incomingByChapter.set(e.to_chapter, inList);
  }
  return { chapterById, incomingByChapter, outgoingByChapter };
}

function MapChapterPanel({
  chapter,
  chapters,
  edges,
  reviewed,
  total,
  onSelectChapter,
  onOpenChapter,
}: {
  chapter: Chapter | null;
  chapters: Chapter[];
  edges: ChapterEdge[];
  reviewed: number;
  total: number;
  onSelectChapter: (id: string) => void;
  onOpenChapter: (id: string) => void;
}) {
  if (!chapter) {
    return (
      <aside className="w-80 shrink-0 border-l border-slate-200 bg-white p-4 text-xs text-slate-500">
        Select a chapter to see what it covers.
      </aside>
    );
  }
  const titleOf = (id: string) => chapters.find((c) => c.id === id)?.title ?? id;
  const links = edges.filter((e) => e.from_chapter === chapter.id || e.to_chapter === chapter.id);
  return (
    <aside
      aria-label="Selected chapter"
      className="flex w-80 shrink-0 flex-col gap-3 overflow-y-auto border-l border-slate-200 bg-white p-4"
    >
      <div>
        <div className="flex items-center gap-2 text-[11px] text-slate-500">
          <span className="font-mono">Chapter {chapter.order}</span>
          <span className={`rounded border px-1.5 py-0.5 font-semibold uppercase ${RISK_STYLES[chapter.risk]}`}>
            {chapter.risk} risk
          </span>
          <span className="font-mono">
            {reviewed}/{total} reviewed
          </span>
        </div>
        <h2 className="mt-1 text-sm font-semibold text-slate-900">{chapter.title}</h2>
      </div>
      <p className="text-xs leading-relaxed text-slate-700">{chapter.summary}</p>
      {links.length > 0 && (
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Links</div>
          <ul className="mt-1 space-y-1.5 text-xs">
            {links.map((e, idx) => {
              const outgoing = e.from_chapter === chapter.id;
              const otherId = outgoing ? e.to_chapter : e.from_chapter;
              return (
                <li key={idx}>
                  <button
                    type="button"
                    onClick={() => onSelectChapter(otherId)}
                    className="text-left text-sky-700 hover:underline"
                  >
                    {outgoing ? "→" : "←"} {titleOf(otherId)}
                  </button>
                  {e.label && <div className="text-slate-600">{e.label}</div>}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <button
        type="button"
        onClick={() => onOpenChapter(chapter.id)}
        className="mt-auto rounded-md bg-[var(--hw-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--hw-accent-btn-text)] transition hover:opacity-90"
      >
        Read this chapter
      </button>
    </aside>
  );
}

function readMapView(): MapViewKind {
  try {
    const raw = window.localStorage.getItem("hunkweave:mapView");
    if (raw === "story" || raw === "graph" || raw === "lanes" || raw === "table") return raw;
  } catch {
    // Ignore storage errors in private browsing/test sandboxes.
  }
  return "story";
}

function writeMapView(view: MapViewKind) {
  try {
    window.localStorage.setItem("hunkweave:mapView", view);
  } catch {
    // Ignore storage errors cleanly.
  }
}

function chapterMetadata(
  chapter: Chapter,
  hunkFiles: Map<string, HunkFileLocation> | undefined
): { fileCount: number; repos: string[] } {
  if (!hunkFiles) return { fileCount: 0, repos: [] };
  const files = new Set<string>();
  const repos = new Set<string>();
  for (const hid of chapter.hunk_ids) {
    const loc = hunkFiles.get(hid);
    if (!loc) continue;
    files.add(`${loc.repoId}:${loc.relPath}`);
    repos.add(loc.repoId);
  }
  return { fileCount: files.size, repos: [...repos].sort() };
}

function RelationChips({
  edges,
  direction,
  chapterById,
  onSelectChapter,
}: {
  edges: ChapterEdge[];
  direction: "in" | "out";
  chapterById: Map<string, Chapter>;
  onSelectChapter: (id: string) => void;
}) {
  if (edges.length === 0) return null;
  const shown = edges.slice(0, 2);
  const rest = edges.length - shown.length;
  return (
    <div className="flex flex-wrap items-center gap-1">
      {shown.map((edge, idx) => {
        const peerId = direction === "in" ? edge.from_chapter : edge.to_chapter;
        const peer = chapterById.get(peerId);
        if (!peer) return null;
        return (
          <button
            key={`${peerId}-${idx}`}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelectChapter(peerId);
            }}
            title={`${direction === "in" ? "Depends on" : "Impacts"} #${peer.order} ${peer.title}${
              edge.label ? `: ${edge.label}` : ""
            }`}
            className={`inline-flex items-center gap-0.5 rounded border px-1 py-0.5 font-mono text-[10px] transition ${
              edge.kind === "static"
                ? "border-[var(--hw-border)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)] hover:opacity-85"
                : "border-[var(--hw-border-strong)] bg-[var(--hw-subtle)] text-slate-700 hover:bg-slate-200"
            }`}
          >
            {direction === "in" ? "←" : "→"} #{peer.order}
          </button>
        );
      })}
      {rest > 0 && <span className="font-mono text-[10px] text-slate-400">+{rest}</span>}
    </div>
  );
}

function StoryFlowView({
  chapters,
  edgeIndex,
  activeChapterId,
  reviewedHashes,
  hunkContentHashes,
  hunkFiles,
  full,
  onSelectChapter,
  onOpenChapter,
}: {
  chapters: Chapter[];
  edgeIndex: IndexedChapterEdges;
  activeChapterId: string | null;
  reviewedHashes: Set<string>;
  hunkContentHashes: Map<string, string>;
  hunkFiles?: Map<string, HunkFileLocation>;
  full: boolean;
  onSelectChapter: (id: string) => void;
  onOpenChapter: (id: string) => void;
}) {
  const { chapterById, incomingByChapter, outgoingByChapter } = edgeIndex;

  return (
    <div
      data-testid="system-map-story"
      className={
        full
          ? "grid flex-1 grid-cols-1 content-start gap-3 overflow-y-auto p-4 md:grid-cols-2 xl:grid-cols-3"
          : "flex gap-2.5 overflow-x-auto px-4 py-3"
      }
    >
      {chapters.map((ch, idx) => {
        const active = ch.id === activeChapterId;
        const { reviewed, total } = countChapterReviewed(ch, reviewedHashes, hunkContentHashes);
        const pct = total > 0 ? Math.round((reviewed / total) * 100) : 0;
        const done = total > 0 && reviewed === total;
        const meta = chapterMetadata(ch, hunkFiles);
        const incoming = incomingByChapter.get(ch.id) ?? [];
        const outgoing = outgoingByChapter.get(ch.id) ?? [];

        return (
          <div key={ch.id} className="flex items-stretch gap-2">
            <div
              role="button"
              tabIndex={0}
              onClick={() => onSelectChapter(ch.id)}
              onDoubleClick={() => onOpenChapter(ch.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelectChapter(ch.id);
                }
              }}
              className={`flex flex-col justify-between rounded-lg border p-2.5 text-left shadow-2xs transition cursor-pointer ${
                full ? "w-full" : "w-64 shrink-0"
              } ${
                active
                  ? "border-sky-500 bg-sky-50/70 ring-2 ring-sky-500/25"
                  : "border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/40"
              }`}
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] font-semibold text-slate-500">#{ch.order}</span>
                  <div className="flex items-center gap-1.5">
                    {done && (
                      <span className="inline-flex items-center gap-0.5 rounded border border-emerald-200 bg-emerald-50 px-1 py-0.5 text-[10px] font-medium text-emerald-700">
                        <IconCheck className="h-2.5 w-2.5" />
                        <span>Done</span>
                      </span>
                    )}
                    <span
                      className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${RISK_STYLES[ch.risk]}`}
                    >
                      {ch.risk}
                    </span>
                  </div>
                </div>
                <div className="mt-1 line-clamp-1 text-xs font-semibold text-slate-900" title={ch.title}>
                  {ch.title}
                </div>
                {ch.summary && (
                  <p className="mt-1 line-clamp-2 text-[11px] leading-snug text-slate-600" title={ch.summary}>
                    {ch.summary}
                  </p>
                )}
              </div>

              <div className="mt-2 space-y-1.5">
                {(incoming.length > 0 || outgoing.length > 0) && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <RelationChips
                      edges={incoming}
                      direction="in"
                      chapterById={chapterById}
                      onSelectChapter={onSelectChapter}
                    />
                    <RelationChips
                      edges={outgoing}
                      direction="out"
                      chapterById={chapterById}
                      onSelectChapter={onSelectChapter}
                    />
                  </div>
                )}
                <div className="flex items-center justify-between gap-2 text-[10px] text-slate-500">
                  <span className="font-mono tabular-nums">
                    {reviewed}/{total} hunks
                    {meta.fileCount > 0 ? ` · ${meta.fileCount} files` : ""}
                  </span>
                  {ch.key_decisions.length > 0 && (
                    <span>{ch.key_decisions.length} decision{ch.key_decisions.length === 1 ? "" : "s"}</span>
                  )}
                </div>
                <div className="h-1 w-full overflow-hidden rounded-full bg-slate-200">
                  <div className="h-full bg-emerald-500 transition-all" style={{ width: `${pct}%` }} />
                </div>
              </div>
            </div>
            {!full && idx < chapters.length - 1 && (
              <span aria-hidden="true" className="self-center text-slate-300">
                →
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

function SwimlanesView({
  chapters,
  edgeIndex,
  activeChapterId,
  reviewedHashes,
  hunkContentHashes,
  hunkFiles,
  full,
  onSelectChapter,
}: {
  chapters: Chapter[];
  edgeIndex: IndexedChapterEdges;
  activeChapterId: string | null;
  reviewedHashes: Set<string>;
  hunkContentHashes: Map<string, string>;
  hunkFiles?: Map<string, HunkFileLocation>;
  full: boolean;
  onSelectChapter: (id: string) => void;
}) {
  const { chapterById, incomingByChapter, outgoingByChapter } = edgeIndex;
  const lanes = useMemo(() => {
    const allRepos = new Set<string>();
    const perChapterMeta = new Map<string, { fileCount: number; repos: string[] }>();
    for (const ch of chapters) {
      const m = chapterMetadata(ch, hunkFiles);
      perChapterMeta.set(ch.id, m);
      for (const r of m.repos) allRepos.add(r);
    }

    if (allRepos.size > 1) {
      const buckets = new Map<string, Chapter[]>();
      for (const ch of chapters) {
        const m = perChapterMeta.get(ch.id)!;
        const laneKey =
          m.repos.length > 1 ? "Cross-repo" : m.repos[0] ?? "Unscoped";
        const list = buckets.get(laneKey) ?? [];
        list.push(ch);
        buckets.set(laneKey, list);
      }
      return Array.from(buckets.entries()).map(([title, items]) => ({ title, items }));
    }

    const tiers: Array<{ title: string; risk: RiskLevel }> = [
      { title: "High risk", risk: "high" },
      { title: "Medium risk", risk: "medium" },
      { title: "Low risk", risk: "low" },
    ];
    return tiers
      .map((t) => ({
        title: t.title,
        items: chapters.filter((c) => c.risk === t.risk),
      }))
      .filter((l) => l.items.length > 0);
  }, [chapters, hunkFiles]);

  return (
    <div
      data-testid="system-map-lanes"
      className={`grid gap-3 p-4 ${full ? "flex-1 overflow-y-auto" : "max-h-[38vh] overflow-y-auto"}`}
      style={{ gridTemplateColumns: `repeat(${Math.max(1, Math.min(lanes.length, 4))}, minmax(14rem, 1fr))` }}
    >
      {lanes.map((lane) => (
        <div key={lane.title} className="flex flex-col gap-2 rounded-lg border border-slate-200 bg-white p-2.5">
          <div className="flex items-center justify-between border-b border-slate-100 pb-1.5">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-600">
              {lane.title}
            </span>
            <span className="font-mono text-[10px] text-slate-400">{lane.items.length}</span>
          </div>
          <div className="space-y-2">
            {lane.items.map((ch) => {
              const active = ch.id === activeChapterId;
              const { reviewed, total } = countChapterReviewed(ch, reviewedHashes, hunkContentHashes);
              const incoming = incomingByChapter.get(ch.id) ?? [];
              const outgoing = outgoingByChapter.get(ch.id) ?? [];

              return (
                <div
                  key={ch.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectChapter(ch.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectChapter(ch.id);
                    }
                  }}
                  className={`cursor-pointer rounded border p-2 text-left transition ${
                    active
                      ? "border-sky-500 bg-sky-50/70 ring-1 ring-sky-500/30"
                      : "border-slate-200 bg-slate-50/50 hover:border-slate-300 hover:bg-white"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-mono text-slate-500">#{ch.order}</span>
                    <span className="font-mono text-[10px] tabular-nums text-slate-500">
                      {reviewed}/{total}
                    </span>
                  </div>
                  <div className="mt-0.5 text-xs font-semibold text-slate-900">{ch.title}</div>
                  {(incoming.length > 0 || outgoing.length > 0) && (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      <RelationChips
                        edges={incoming}
                        direction="in"
                        chapterById={chapterById}
                        onSelectChapter={onSelectChapter}
                      />
                      <RelationChips
                        edges={outgoing}
                        direction="out"
                        chapterById={chapterById}
                        onSelectChapter={onSelectChapter}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function DependencyTableView({
  chapters,
  edgeIndex,
  activeChapterId,
  reviewedHashes,
  hunkContentHashes,
  hunkFiles,
  full,
  onSelectChapter,
}: {
  chapters: Chapter[];
  edgeIndex: IndexedChapterEdges;
  activeChapterId: string | null;
  reviewedHashes: Set<string>;
  hunkContentHashes: Map<string, string>;
  hunkFiles?: Map<string, HunkFileLocation>;
  full: boolean;
  onSelectChapter: (id: string) => void;
}) {
  const { chapterById, incomingByChapter, outgoingByChapter } = edgeIndex;

  return (
    <div
      data-testid="system-map-table"
      className={`overflow-auto ${full ? "flex-1 p-4" : "max-h-[38vh] px-4 py-2"}`}
    >
      <table className="w-full border-collapse rounded border border-slate-200 bg-white text-left text-xs">
        <thead className="sticky top-0 bg-slate-100 text-[11px] uppercase tracking-wide text-slate-600">
          <tr>
            <th className="border-b border-slate-200 px-2.5 py-1.5">#</th>
            <th className="border-b border-slate-200 px-2.5 py-1.5">Chapter</th>
            <th className="border-b border-slate-200 px-2.5 py-1.5">Risk</th>
            <th className="border-b border-slate-200 px-2.5 py-1.5">Depends on</th>
            <th className="border-b border-slate-200 px-2.5 py-1.5">Impacts</th>
            <th className="border-b border-slate-200 px-2.5 py-1.5">Files</th>
            <th className="border-b border-slate-200 px-2.5 py-1.5">Reviewed</th>
          </tr>
        </thead>
        <tbody>
          {chapters.map((ch) => {
            const active = ch.id === activeChapterId;
            const { reviewed, total } = countChapterReviewed(ch, reviewedHashes, hunkContentHashes);
            const meta = chapterMetadata(ch, hunkFiles);
            const incoming = incomingByChapter.get(ch.id) ?? [];
            const outgoing = outgoingByChapter.get(ch.id) ?? [];
            return (
              <tr
                key={ch.id}
                onClick={() => onSelectChapter(ch.id)}
                className={`cursor-pointer border-b border-slate-100 last:border-b-0 ${
                  active ? "bg-sky-50/80" : "hover:bg-slate-50"
                }`}
              >
                <td className="px-2.5 py-1.5 font-mono text-slate-500">#{ch.order}</td>
                <td className="px-2.5 py-1.5 font-medium text-slate-900">
                  <div>{ch.title}</div>
                  {ch.summary && (
                    <div className="line-clamp-1 text-[11px] font-normal text-slate-500">{ch.summary}</div>
                  )}
                </td>
                <td className="px-2.5 py-1.5">
                  <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${RISK_STYLES[ch.risk]}`}>
                    {ch.risk}
                  </span>
                </td>
                <td className="px-2.5 py-1.5">
                  <RelationChips
                    edges={incoming}
                    direction="in"
                    chapterById={chapterById}
                    onSelectChapter={onSelectChapter}
                  />
                </td>
                <td className="px-2.5 py-1.5">
                  <RelationChips
                    edges={outgoing}
                    direction="out"
                    chapterById={chapterById}
                    onSelectChapter={onSelectChapter}
                  />
                </td>
                <td className="px-2.5 py-1.5 font-mono tabular-nums text-slate-600">{meta.fileCount || "—"}</td>
                <td className="px-2.5 py-1.5 font-mono tabular-nums text-slate-600">
                  {reviewed}/{total}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function SystemMap({
  chapters,
  edges,
  activeChapterId,
  reviewedHashes,
  hunkContentHashes,
  hunkFiles,
  compact,
  full,
  onSelectChapter,
  onToggleCompact,
  onToggleFull,
  onOpenChapter,
}: SystemMapProps) {
  const [mapView, setMapView] = useState<MapViewKind>(() => readMapView());
  const [focusOnly, setFocusOnly] = useState(false);
  const [fitNonce, setFitNonce] = useState(0);

  const selectMapView = (next: MapViewKind) => {
    setMapView(next);
    writeMapView(next);
  };

  const featureChapters = useMemo(
    () => chapters.filter((c) => c.kind === "feature").sort((a, b) => a.order - b.order),
    [chapters]
  );

  const edgeIndex = useMemo(
    () => indexChapterEdges(featureChapters, edges),
    [featureChapters, edges]
  );

  const activeChapter = featureChapters.find((c) => c.id === activeChapterId) ?? null;
  const activeCounts = activeChapter
    ? countChapterReviewed(activeChapter, reviewedHashes, hunkContentHashes)
    : { reviewed: 0, total: 0 };

  const viewTabs: Array<{ id: MapViewKind; label: string; Icon: typeof IconListOrdered }> = [
    { id: "story", label: "Story flow view", Icon: IconListOrdered },
    { id: "graph", label: "Architecture graph view", Icon: IconGitBranch },
    { id: "lanes", label: "Swimlanes view", Icon: IconColumns },
    { id: "table", label: "Dependency table view", Icon: IconTable },
  ];

  return (
    <section
      data-testid="system-map-panel"
      data-compact={compact ? "true" : "false"}
      data-view={mapView}
      aria-label="System map"
      data-full={full ? "true" : "false"}
      className={`border-b border-slate-200 bg-slate-50 ${full ? "flex min-h-0 flex-1 flex-col" : "shrink-0"}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 bg-white px-4 py-1">
        <button
          type="button"
          aria-expanded={full || !compact}
          onClick={full ? onToggleFull : onToggleCompact}
          title="Toggle system map (m)"
          className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-600 hover:text-slate-900"
        >
          <span className="w-3">{compact && !full ? "▸" : "▾"}</span>
          System map
          <span className="font-normal normal-case tracking-normal text-slate-500">
            {featureChapters.length} chapters · {edges.length} links
          </span>
        </button>

        {(full || !compact) && (
          <div className="flex items-center gap-2 text-[11px] text-slate-600">
            <div
              role="group"
              aria-label="System map view"
              className="inline-flex rounded border border-slate-300 bg-slate-100 p-0.5"
            >
              {viewTabs.map(({ id, label, Icon }) => {
                const selected = mapView === id;
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={selected}
                    aria-label={label}
                    title={label}
                    onClick={() => selectMapView(id)}
                    className={`inline-flex h-5 w-6 items-center justify-center rounded transition ${
                      selected
                        ? "bg-white text-sky-700 shadow-2xs"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                  </button>
                );
              })}
            </div>

            {mapView === "graph" && (
              <>
                <button
                  type="button"
                  aria-pressed={focusOnly}
                  aria-label="Focus selected chapter"
                  title="Show only the selected chapter and its direct links"
                  onClick={() => setFocusOnly((v) => !v)}
                  className={`inline-flex h-6 w-6 items-center justify-center rounded border transition ${
                    focusOnly
                      ? "border-sky-300 bg-sky-50 text-sky-700 hover:bg-sky-100"
                      : "border-slate-300 bg-white hover:bg-slate-100 hover:text-slate-900"
                  }`}
                >
                  <IconCrosshair className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setFitNonce((n) => n + 1)}
                  aria-label="Fit map"
                  title="Fit map to view"
                  className="inline-flex h-6 w-6 items-center justify-center rounded border border-slate-300 bg-white hover:bg-slate-100 hover:text-slate-900"
                >
                  <IconFit className="h-3.5 w-3.5" />
                </button>
              </>
            )}

            <button
              type="button"
              aria-pressed={full}
              onClick={onToggleFull}
              aria-label={full ? "Back to review" : "Map only"}
              title={full ? "Back to review (Shift+M)" : "Show only the map (Shift+M)"}
              className="inline-flex h-6 w-6 items-center justify-center rounded border border-slate-300 bg-white hover:bg-slate-100 hover:text-slate-900"
            >
              {full ? <IconMinimize className="h-3.5 w-3.5" /> : <IconMaximize className="h-3.5 w-3.5" />}
            </button>
          </div>
        )}

        {(full || !compact) && edges.length > 0 && (
          <span className="flex items-center gap-3 text-[11px] text-slate-600">
            <span className="inline-flex items-center gap-1" title="Dependency verified from imports in the code">
              <span className="inline-block h-0.5 w-4 bg-sky-600" />
              verified import
            </span>
            <span className="inline-flex items-center gap-1" title="Relationship inferred by the AI">
              <span className="inline-block h-0.5 w-4 border-t-2 border-dashed border-violet-600" />
              AI-inferred
            </span>
          </span>
        )}
      </div>

      {(full || !compact) && featureChapters.length > 0 && (
        <div className={full ? "flex min-h-0 flex-1" : "border-t border-slate-200"}>
          {mapView === "story" ? (
            <StoryFlowView
              chapters={featureChapters}
              edgeIndex={edgeIndex}
              activeChapterId={activeChapterId}
              reviewedHashes={reviewedHashes}
              hunkContentHashes={hunkContentHashes}
              hunkFiles={hunkFiles}
              full={full}
              onSelectChapter={onSelectChapter}
              onOpenChapter={onOpenChapter}
            />
          ) : mapView === "lanes" ? (
            <SwimlanesView
              chapters={featureChapters}
              edgeIndex={edgeIndex}
              activeChapterId={activeChapterId}
              reviewedHashes={reviewedHashes}
              hunkContentHashes={hunkContentHashes}
              hunkFiles={hunkFiles}
              full={full}
              onSelectChapter={onSelectChapter}
            />
          ) : mapView === "table" ? (
            <DependencyTableView
              chapters={featureChapters}
              edgeIndex={edgeIndex}
              activeChapterId={activeChapterId}
              reviewedHashes={reviewedHashes}
              hunkContentHashes={hunkContentHashes}
              hunkFiles={hunkFiles}
              full={full}
              onSelectChapter={onSelectChapter}
            />
          ) : (
            <Suspense
              fallback={
                <div className="flex h-40 w-full items-center justify-center text-xs text-slate-500">
                  Loading graph view…
                </div>
              }
            >
              <LazyDagreGraphView
                chapters={featureChapters}
                edges={edges}
                activeChapterId={activeChapterId}
                reviewedHashes={reviewedHashes}
                hunkContentHashes={hunkContentHashes}
                full={full}
                focusOnly={focusOnly}
                fitNonce={fitNonce}
                onSelectChapter={onSelectChapter}
              />
            </Suspense>
          )}
          {full && (
            <MapChapterPanel
              chapter={activeChapter}
              edges={edges}
              chapters={featureChapters}
              reviewed={activeCounts.reviewed}
              total={activeCounts.total}
              onSelectChapter={onSelectChapter}
              onOpenChapter={onOpenChapter}
            />
          )}
        </div>
      )}
    </section>
  );
}
