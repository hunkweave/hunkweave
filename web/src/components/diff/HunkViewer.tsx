import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { HighlighterCore } from "shiki/core";
import type {
  FileContextResponse,
  FileEntry,
  HunkEntry,
  ReviewNote,
  ReviewNoteDraft,
} from "../../types/api";
import {
  buildSplitDiffPairs,
  computeIntralinePairs,
  detectLanguageFromPath,
  hunkEndLine,
  hunkTitle,
  isMetaHunk,
  parseHunkLines,
  type DiffLineRow,
  type DiffViewMode,
  type WordSegment,
} from "../../lib/diff";
import {
  ensureShikiLanguage,
  getShikiHighlighter,
  highlightLinesSync,
  type HighlightedToken,
} from "../../lib/shiki";
import { useTheme } from "../../lib/theme";
import type { ExplainSelectionContext } from "../explain/ExplainDrawer";
import { CleanDiffView } from "./CleanDiffView";
import { lineOfNode, renderCodeContent, useNearViewport } from "./diffCodeRender";
import { HunkFoldedBody, RAW_DIFF_PAGE } from "./HunkFoldedBody";
import { HunkNotesSection } from "./HunkNotesSection";
import { RibbonDiffView } from "./RibbonDiffView";
import { ThreeWayDiffView } from "./ThreeWayDiffView";
import { IconChevronDown, IconChevronUp, IconExpandAll } from "../ui/Icons";

export type { DiffViewMode };

export interface HunkViewerProps {
  hunk: HunkEntry;
  file: FileEntry;
  chapterSummary?: string | null;
  reviewed: boolean;
  active: boolean;
  isFirstInFile?: boolean;
  viewMode: DiffViewMode;
  notes: ReviewNote[];
  noteComposerOpen: boolean;
  prevHunkEnd?: number | null;
  nextHunkStart?: number | null;
  onActivate: (hunkId: string) => void;
  onToggleNoteComposer: (open: boolean) => void;
  onToggleReviewed?: (contentHash: string, nextReviewed: boolean) => void;
  onCreateNote: (draft: ReviewNoteDraft) => Promise<void>;
  onToggleNoteResolved: (noteId: string, resolved: boolean) => Promise<void>;
  onDeleteNote: (noteId: string) => Promise<void>;
  onExplainSelection: (ctx: ExplainSelectionContext) => void;
  onLoadFileContext: (
    repoId: string,
    path: string,
    startLine: number,
    endLine: number,
    side?: "old" | "base" | "head" | "head_commit"
  ) => Promise<FileContextResponse>;
  onLoadFullDiff: (repoId: string, path: string) => Promise<FileContextResponse>;
}

interface LineSelection {
  text: string;
  startLine: number;
  endLine: number;
  x: number;
  y: number;
}

const CONTEXT_STEP = 20;
const SMALL_GAP_MAX = 40;
const ROW_PX = 20;

type ContextExpandAction = "up" | "down" | "between" | "gap_down" | "below_all";

export const HunkViewer = memo(function HunkViewer({
  hunk,
  file,
  chapterSummary,
  reviewed,
  active,
  isFirstInFile = true,
  viewMode,
  notes,
  noteComposerOpen,
  prevHunkEnd = null,
  nextHunkStart = null,
  onActivate,
  onToggleNoteComposer,
  onCreateNote,
  onToggleNoteResolved,
  onDeleteNote,
  onExplainSelection,
  onLoadFileContext,
  onLoadFullDiff,
}: HunkViewerProps) {
  const rootRef = useRef<HTMLElement | null>(null);
  const diffContainerRef = useRef<HTMLDivElement | null>(null);
  const mounted = useNearViewport(rootRef, active);
  const { resolved: theme } = useTheme();

  const [highlighter, setHighlighter] = useState<HighlighterCore | null>(null);
  const [shikiLangTick, setShikiLangTick] = useState(0);
  const [selection, setSelection] = useState<LineSelection | null>(null);
  const [noteRange, setNoteRange] = useState<{ start: number; end: number } | null>(null);

  const [above, setAbove] = useState<string[]>([]);
  const [aboveTop, setAboveTop] = useState<string[]>([]);
  const [below, setBelow] = useState<string[]>([]);
  const [aboveDone, setAboveDone] = useState(false);
  const [belowDone, setBelowDone] = useState(false);
  const [knownTotalLines, setKnownTotalLines] = useState<number | null>(
    () => file.head_line_count ?? null
  );
  const [contextLoading, setContextLoading] = useState<ContextExpandAction | null>(null);

  const [fullDiff, setFullDiff] = useState<string[] | null>(null);
  const [fullDiffShown, setFullDiffShown] = useState(RAW_DIFF_PAGE);
  const [fullDiffLoading, setFullDiffLoading] = useState(false);
  const [viewerError, setViewerError] = useState<string | null>(null);

  useEffect(() => {
    setAbove([]);
    setAboveTop([]);
    setBelow([]);
    setAboveDone(false);
    setBelowDone(false);
    setContextLoading(null);
  }, [hunk.id]);

  useEffect(() => {
    setKnownTotalLines((prev) => file.head_line_count ?? prev);
  }, [file.head_line_count, file.repo_id, file.rel_path]);

  const lang = useMemo(() => detectLanguageFromPath(file.rel_path), [file.rel_path]);

  useEffect(() => {
    if (!mounted) return;
    let alive = true;
    getShikiHighlighter().then(async (hl) => {
      if (!alive || !hl) return;
      const loaded = await ensureShikiLanguage(hl, lang);
      if (!alive) return;
      setHighlighter(hl);
      if (loaded) setShikiLangTick((n) => n + 1);
    });
    return () => {
      alive = false;
    };
  }, [mounted, lang]);

  useEffect(() => {
    if (!selection) return;
    const clear = () => {
      if (!window.getSelection()?.toString().trim()) setSelection(null);
    };
    document.addEventListener("selectionchange", clear);
    return () => document.removeEventListener("selectionchange", clear);
  }, [selection]);

  const rows = useMemo<DiffLineRow[]>(() => (mounted ? parseHunkLines(hunk) : []), [mounted, hunk]);
  const splitPairs = useMemo(() => (mounted ? buildSplitDiffPairs(rows) : []), [mounted, rows]);
  const intralinePairs = useMemo(
    () => (mounted ? computeIntralinePairs(rows) : new Map<number, WordSegment[]>()),
    [mounted, rows]
  );

  const highlightedRows = useMemo(
    () =>
      mounted
        ? highlightLinesSync(
            highlighter,
            rows.map((r) => r.text),
            lang,
            theme
          )
        : null,
    [mounted, highlighter, shikiLangTick, rows, lang, theme]
  );
  const highlightedAbove = useMemo(
    () => (mounted ? highlightLinesSync(highlighter, above, lang, theme) : null),
    [mounted, highlighter, shikiLangTick, above, lang, theme]
  );
  const highlightedAboveTop = useMemo(
    () => (mounted ? highlightLinesSync(highlighter, aboveTop, lang, theme) : null),
    [mounted, highlighter, shikiLangTick, aboveTop, lang, theme]
  );
  const highlightedBelow = useMemo(
    () => (mounted ? highlightLinesSync(highlighter, below, lang, theme) : null),
    [mounted, highlighter, shikiLangTick, below, lang, theme]
  );

  const isFolded = hunk.is_bulk_placeholder || file.noise === "bulk_data" || file.bulk_summary !== null;

  // Hunk bounds on each side; a zero-count side points at the line *before* the change.
  const newFirst = hunk.new_count === 0 ? hunk.new_start + 1 : hunk.new_start;
  const newLast = hunk.new_count === 0 ? hunk.new_start : hunk.new_start + hunk.new_count - 1;
  const oldFirst = hunk.old_count === 0 ? hunk.old_start + 1 : hunk.old_start;
  const oldLast = hunk.old_count === 0 ? hunk.old_start : hunk.old_start + hunk.old_count - 1;

  const minAboveLine = prevHunkEnd !== null && prevHunkEnd < newFirst ? prevHunkEnd + 1 : 1;
  const gapStart = minAboveLine + aboveTop.length;
  const aboveStart = newFirst - above.length;
  const gapEnd = aboveStart - 1;
  const remainingAbove = Math.max(0, gapEnd - gapStart + 1);

  const maxBelowLine =
    nextHunkStart !== null && nextHunkStart > newLast ? nextHunkStart - 1 : knownTotalLines;
  const currentBelowEnd = newLast + below.length;
  const remainingBelow =
    maxBelowLine !== null ? Math.max(0, maxBelowLine - currentBelowEnd) : null;

  const canExpand = !isFolded && !file.is_binary && file.status !== "deleted" && !isMetaHunk(hunk);
  const canExpandUp = canExpand && !aboveDone && remainingAbove > 0;
  // Gaps between consecutive hunks belong to the lower hunk's "between" bar; only the final hunk expands below toward EOF.
  const canExpandDown =
    canExpand && nextHunkStart === null && !belowDone && (remainingBelow === null || remainingBelow > 0);

  const hashMatchedNotes = notes.filter((n) => n.content_hash === hunk.content_hash);
  const attachedNotes =
    hashMatchedNotes.length > 0
      ? hashMatchedNotes
      : notes.filter((n) => !n.content_hash && n.hunk_id === hunk.id);

  const title = hunkTitle(hunk);

  const captureSelection = () => {
    if (file.is_sensitive) {
      setSelection(null);
      return;
    }
    const sel = window.getSelection();
    const text = sel?.toString().trim() ?? "";
    const container = diffContainerRef.current;
    if (!sel || !text || !container || sel.rangeCount === 0) {
      setSelection(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (!container.contains(range.startContainer) && !container.contains(range.endContainer)) {
      return;
    }
    const a = lineOfNode(range.startContainer) ?? hunk.new_start;
    const b = lineOfNode(range.endContainer) ?? hunkEndLine(hunk);
    const rect = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
    const hostRect = container.getBoundingClientRect();
    const hasRect = Boolean(rect && (rect.width > 0 || rect.height > 0));
    const maxX = Math.max(4, (hostRect.width || 300) - 210);
    const relX = hasRect && rect ? rect.right - hostRect.left - 190 : maxX;
    const relTop = hasRect && rect ? rect.top - hostRect.top : 0;
    const relBottom = hasRect && rect ? rect.bottom - hostRect.top : 24;
    // Place above the selection when there is room, otherwise directly below so it scrolls with the lines.
    const y = hasRect ? (relTop >= 38 ? relTop - 34 : relBottom + 6) : 8;
    setSelection({
      text,
      startLine: Math.min(a, b),
      endLine: Math.max(a, b),
      x: Math.max(4, Math.min(relX, maxX)),
      y: Math.max(4, y),
    });
  };

  const triggerExplain = (override?: LineSelection | null) => {
    if (file.is_sensitive) return;
    onExplainSelection({
      repoId: file.repo_id,
      filePath: file.rel_path,
      contentHash: hunk.content_hash,
      startLine: override?.startLine ?? hunk.new_start,
      endLine: override?.endLine ?? hunkEndLine(hunk),
      selectedText: override?.text ?? hunk.lines.join("\n"),
      chapterSummary: chapterSummary ?? null,
      symbolName: hunk.context_hint ?? null,
    });
  };

  const openComposer = (range?: { start: number; end: number } | null) => {
    setNoteRange(range ?? null);
    onActivate(hunk.id);
    onToggleNoteComposer(true);
  };

  const expandContext = async (action: ContextExpandAction) => {
    setContextLoading(action);
    setViewerError(null);
    try {
      if (action === "gap_down") {
        const start = gapStart;
        const end = Math.min(gapEnd, start + CONTEXT_STEP - 1);
        if (end < start) {
          setAboveDone(true);
          return;
        }
        const resp = await onLoadFileContext(file.repo_id, file.rel_path, start, end);
        if (typeof resp.total_lines === "number") {
          setKnownTotalLines(resp.total_lines);
        }
        setAboveTop((prev) => [...prev, ...resp.lines]);
        if (end >= gapEnd || resp.lines.length < end - start + 1) {
          setAboveDone(true);
        }
      } else if (action === "up" || action === "between") {
        const end = gapEnd;
        const start =
          action === "between" ? gapStart : Math.max(gapStart, end - CONTEXT_STEP + 1);
        if (end < start) {
          setAboveDone(true);
          return;
        }
        const resp = await onLoadFileContext(file.repo_id, file.rel_path, start, end);
        if (typeof resp.total_lines === "number") {
          setKnownTotalLines(resp.total_lines);
        }
        setAbove((prev) => [...resp.lines, ...prev]);
        if (start <= gapStart || resp.lines.length < end - start + 1) {
          setAboveDone(true);
        }
      } else {
        const start = currentBelowEnd + 1;
        const requestedEnd =
          action === "below_all" && maxBelowLine !== null
            ? maxBelowLine
            : maxBelowLine !== null
            ? Math.min(maxBelowLine, start + CONTEXT_STEP - 1)
            : start + CONTEXT_STEP - 1;
        if (requestedEnd < start) {
          setBelowDone(true);
          return;
        }
        const resp = await onLoadFileContext(file.repo_id, file.rel_path, start, requestedEnd);
        if (typeof resp.total_lines === "number") {
          setKnownTotalLines(resp.total_lines);
        }
        setBelow((prev) => [...prev, ...resp.lines]);
        const expected = requestedEnd - start + 1;
        if (
          resp.lines.length < expected ||
          (maxBelowLine !== null && requestedEnd >= maxBelowLine)
        ) {
          setBelowDone(true);
        }
      }
    } catch (err) {
      setViewerError(err instanceof Error ? err.message : "Failed to load file context");
    } finally {
      setContextLoading(null);
    }
  };

  const handleLoadFullDiff = async () => {
    setFullDiffLoading(true);
    setViewerError(null);
    try {
      const resp = await onLoadFullDiff(file.repo_id, file.rel_path);
      setFullDiff(resp.diff_lines);
      setFullDiffShown(RAW_DIFF_PAGE);
    } catch (err) {
      setViewerError(err instanceof Error ? err.message : "Failed to load full diff");
    } finally {
      setFullDiffLoading(false);
    }
  };

  const contextRow = (
    text: string,
    newLine: number,
    oldLine: number,
    tokens: HighlightedToken[] | undefined,
    key: string,
    splitLayout = viewMode !== "unified"
  ) =>
    !splitLayout ? (
      <tr key={key} data-line={newLine} className="bg-slate-50/40 text-slate-600 hover:bg-slate-100/70">
        <td className="w-12 select-none border-r border-slate-200 px-2 text-right text-slate-400">{oldLine}</td>
        <td className="w-12 select-none border-r border-slate-200 px-2 text-right text-slate-400">{newLine}</td>
        <td className="w-5 select-none px-1.5" />
        <td className="whitespace-pre px-2 text-slate-700">{renderCodeContent(text, tokens)}</td>
      </tr>
    ) : (
      <tr key={key} data-line={newLine} className="bg-slate-50/40 text-slate-600 hover:bg-slate-100/70">
        <td className="w-12 select-none border-r border-slate-200 px-2 text-right align-top text-slate-400">{oldLine}</td>
        <td className="w-5 select-none px-1" />
        <td className="border-r border-slate-200 px-2 align-top text-slate-700">
          <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{renderCodeContent(text, tokens)}</div>
        </td>
        <td className="w-12 select-none border-r border-slate-200 px-2 text-right align-top text-slate-400">{newLine}</td>
        <td className="w-5 select-none px-1" />
        <td className="px-2 align-top text-slate-700">
          <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{renderCodeContent(text, tokens)}</div>
        </td>
      </tr>
    );

  const gutterIconBtnCls =
    "inline-flex flex-1 items-center justify-center text-sky-700 transition hover:bg-sky-100/80 hover:text-sky-900 disabled:cursor-not-allowed disabled:opacity-45";

  const expandButton = (direction: "up" | "down") => {
    const isBetweenGap = direction === "up" && prevHunkEnd !== null;
    const betweenAllNoun = remainingAbove === 1 ? "line" : "lines";
    const belowAllNoun = remainingBelow === 1 ? "line" : "lines";
    const isSmallGapAbove = remainingAbove <= SMALL_GAP_MAX;
    const isSmallGapBelow = remainingBelow !== null && remainingBelow <= SMALL_GAP_MAX;

    return (
      <div
        className={`flex h-7 items-stretch bg-sky-50/45 font-sans text-[11px] ${
          direction === "up" ? "border-b border-slate-200/70" : "border-t border-slate-200/70"
        }`}
      >
        <div className="flex w-24 shrink-0 items-stretch border-r border-slate-200/80 bg-sky-50/70">
          {direction === "up" && isBetweenGap ? (
            isSmallGapAbove ? (
              <button
                type="button"
                onClick={() => void expandContext("between")}
                disabled={contextLoading !== null}
                aria-label={`Show ${remainingAbove} ${betweenAllNoun} between`}
                title={`Expand all ${remainingAbove} hidden ${betweenAllNoun}`}
                className={gutterIconBtnCls}
              >
                <IconExpandAll className="h-3.5 w-3.5" />
              </button>
            ) : (
              <div className="grid w-full grid-cols-2 divide-x divide-slate-200/70">
                <button
                  type="button"
                  onClick={() => void expandContext("gap_down")}
                  disabled={contextLoading !== null}
                  aria-label={`Show ${CONTEXT_STEP} below`}
                  title={`Expand ${CONTEXT_STEP} lines below previous hunk`}
                  className={gutterIconBtnCls}
                >
                  <IconChevronDown className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void expandContext("up")}
                  disabled={contextLoading !== null}
                  aria-label={`Show ${CONTEXT_STEP} above`}
                  title={`Expand ${CONTEXT_STEP} lines above this hunk`}
                  className={gutterIconBtnCls}
                >
                  <IconChevronUp className="h-3.5 w-3.5" />
                </button>
              </div>
            )
          ) : direction === "up" ? (
            <button
              type="button"
              onClick={() => void expandContext(isSmallGapAbove ? "between" : "up")}
              disabled={contextLoading !== null}
              aria-label={
                isSmallGapAbove
                  ? `Show ${remainingAbove} ${betweenAllNoun} above`
                  : `Show ${CONTEXT_STEP} lines above`
              }
              title={
                isSmallGapAbove
                  ? `Expand ${remainingAbove} ${betweenAllNoun} above`
                  : `Expand ${CONTEXT_STEP} lines above`
              }
              className={gutterIconBtnCls}
            >
              <IconChevronUp className="h-3.5 w-3.5" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void expandContext(isSmallGapBelow ? "below_all" : "down")}
              disabled={contextLoading !== null}
              aria-label={
                isSmallGapBelow
                  ? `Show ${remainingBelow} ${belowAllNoun} below`
                  : `Show ${CONTEXT_STEP} lines below`
              }
              title={
                isSmallGapBelow
                  ? `Expand ${remainingBelow} ${belowAllNoun} below`
                  : `Expand ${CONTEXT_STEP} lines below`
              }
              className={gutterIconBtnCls}
            >
              <IconChevronDown className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <div className="flex min-w-0 flex-1 items-center px-3 text-slate-500">
          {contextLoading !== null ? (
            <span>Loading…</span>
          ) : direction === "up" ? (
            isBetweenGap ? (
              <span>
                {remainingAbove} hidden {betweenAllNoun}
              </span>
            ) : isSmallGapAbove ? (
              <span>
                {remainingAbove} hidden {betweenAllNoun} above
              </span>
            ) : (
              <span>Expand {CONTEXT_STEP} lines above</span>
            )
          ) : isSmallGapBelow ? (
            <span>
              {remainingBelow} hidden {belowAllNoun} below
            </span>
          ) : (
            <span>Expand {CONTEXT_STEP} lines below</span>
          )}
        </div>
      </div>
    );
  };

  const estimatedHeight = isFolded ? 220 : rows.length * ROW_PX + 24;

  return (
    <article
      ref={rootRef}
      data-hunk-id={hunk.id}
      data-active={active ? "true" : "false"}
      data-reviewed={reviewed ? "true" : "false"}
      aria-label={`${file.rel_path} ${title}`}
      aria-current={active ? "true" : undefined}
      onMouseDownCapture={() => {
        if (!active) onActivate(hunk.id);
      }}
      onFocusCapture={() => {
        if (!active) onActivate(hunk.id);
      }}
      style={active ? undefined : { containIntrinsicSize: `auto none auto ${estimatedHeight}px` }}
      className={`scroll-mt-12 bg-white border-l-2 ${
        active
          ? "border-l-sky-500"
          : reviewed
          ? "hunk-deferred border-l-emerald-500"
          : "hunk-deferred border-l-transparent"
      }`}
    >
      {!isFirstInFile && !isFolded && !canExpandUp && (
        <div
          data-testid="hunk-gap-divider"
          title={hunk.header}
          className="h-px bg-slate-200/80"
        />
      )}

      {viewerError && (
        <div role="alert" className="border-b border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-800">
          {viewerError}
        </div>
      )}

      {!mounted ? (
        <div style={{ height: Math.max(40, estimatedHeight - 40) }} aria-hidden="true" />
      ) : (isFolded && fullDiff === null) || fullDiff !== null ? (
        <HunkFoldedBody
          file={file}
          fullDiff={fullDiff}
          fullDiffShown={fullDiffShown}
          fullDiffLoading={fullDiffLoading}
          onLoadFullDiff={() => void handleLoadFullDiff()}
          onCollapseFullDiff={() => setFullDiff(null)}
          onShowMoreDiff={() => setFullDiffShown((n) => n + RAW_DIFF_PAGE * 5)}
        />
      ) : (
        <div
          ref={diffContainerRef}
          onMouseUp={captureSelection}
          onKeyUp={captureSelection}
          className="relative font-mono text-xs leading-5"
        >
          {aboveTop.length > 0 && (
            <div className={viewMode === "split" ? undefined : "overflow-x-auto"}>
              <table className={viewMode === "split" ? "w-full table-fixed border-collapse" : "w-full border-collapse"}>
                <tbody>
                  {aboveTop.map((text, i) =>
                    contextRow(
                      text,
                      minAboveLine + i,
                      minAboveLine + i - (newFirst - oldFirst),
                      highlightedAboveTop?.[i],
                      `at${minAboveLine + i}`,
                      viewMode === "split"
                    )
                  )}
                </tbody>
              </table>
            </div>
          )}
          {canExpandUp && expandButton("up")}
          <div className={viewMode === "unified" || viewMode === "clean" ? "overflow-x-auto" : undefined}>
            {viewMode === "unified" ? (
              <table className="w-full border-collapse">
                <tbody>
                  {above.map((text, i) =>
                    contextRow(
                      text,
                      aboveStart + i,
                      aboveStart + i - (newFirst - oldFirst),
                      highlightedAbove?.[i],
                      `a${aboveStart + i}`
                    )
                  )}
                  {rows.map((row, idx) => {
                    const bg =
                      row.kind === "add"
                        ? "bg-emerald-50/90 hover:bg-emerald-50"
                        : row.kind === "del"
                        ? "bg-rose-50/90 hover:bg-rose-50"
                        : "hover:bg-slate-50";
                    const gutterBg =
                      row.kind === "add"
                        ? "bg-emerald-100/50 text-emerald-700"
                        : row.kind === "del"
                        ? "bg-rose-100/50 text-rose-700"
                        : "text-slate-400";
                    const sign = row.kind === "add" ? "+" : row.kind === "del" ? "−" : "";
                    const markClass =
                      row.kind === "add"
                        ? "rounded-xs bg-emerald-200/80 text-inherit"
                        : "rounded-xs bg-rose-200/80 text-inherit";
                    return (
                      <tr key={idx} data-line={row.newLine ?? row.oldLine ?? undefined} className={bg}>
                        <td className={`w-12 select-none border-r border-slate-200 px-2 text-right ${gutterBg}`}>
                          {row.oldLine ?? ""}
                        </td>
                        <td className={`w-12 select-none border-r border-slate-200 px-2 text-right ${gutterBg}`}>
                          {row.newLine ?? ""}
                        </td>
                        <td
                          className={`w-5 select-none px-1.5 text-center font-semibold ${
                            row.kind === "add"
                              ? "text-emerald-700"
                              : row.kind === "del"
                              ? "text-rose-700"
                              : "text-slate-400"
                          }`}
                        >
                          {sign}
                        </td>
                        <td className="whitespace-pre px-2 text-slate-900">
                          {renderCodeContent(
                            row.text,
                            highlightedRows?.[idx],
                            intralinePairs.get(idx),
                            markClass
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {below.map((text, i) =>
                    contextRow(
                      text,
                      newLast + 1 + i,
                      oldLast + 1 + i,
                      highlightedBelow?.[i],
                      `b${newLast + 1 + i}`
                    )
                  )}
                </tbody>
              </table>
            ) : viewMode === "ribbon" ? (
              <RibbonDiffView
                rows={rows}
                above={above}
                below={below}
                aboveStart={aboveStart}
                newFirst={newFirst}
                oldFirst={oldFirst}
                newLast={newLast}
                oldLast={oldLast}
                highlightedRows={highlightedRows}
                highlightedAbove={highlightedAbove}
                highlightedBelow={highlightedBelow}
                intralinePairs={intralinePairs}
              />
            ) : viewMode === "clean" ? (
              <CleanDiffView
                rows={rows}
                above={above}
                below={below}
                aboveStart={aboveStart}
                newLast={newLast}
                highlighter={highlighter}
                lang={lang}
                shikiLangTick={shikiLangTick}
                highlightedRows={highlightedRows}
                highlightedAbove={highlightedAbove}
                highlightedBelow={highlightedBelow}
                intralinePairs={intralinePairs}
              />
            ) : viewMode === "three_way" ? (
              <ThreeWayDiffView
                file={file}
                hunk={hunk}
                rows={rows}
                highlighter={highlighter}
                lang={lang}
                shikiLangTick={shikiLangTick}
                highlightedRows={highlightedRows}
                intralinePairs={intralinePairs}
                onLoadFileContext={onLoadFileContext}
              />
            ) : (
              <table data-testid="split-diff" className="w-full table-fixed border-collapse">
                <tbody>
                  {above.map((text, i) =>
                    contextRow(
                      text,
                      aboveStart + i,
                      aboveStart + i - (newFirst - oldFirst),
                      highlightedAbove?.[i],
                      `a${aboveStart + i}`
                    )
                  )}
                  {splitPairs.map((pair, idx) => {
                    const leftDel = pair.left?.kind === "del";
                    const rightAdd = pair.right?.kind === "add";
                    const leftBg = leftDel
                      ? "bg-rose-50/90"
                      : pair.left
                      ? ""
                      : "bg-slate-50";
                    const rightBg = rightAdd
                      ? "bg-emerald-50/90"
                      : pair.right
                      ? ""
                      : "bg-slate-50";
                    const leftGutter = leftDel ? "bg-rose-100/50 text-rose-700" : "text-slate-400";
                    const rightGutter = rightAdd ? "bg-emerald-100/50 text-emerald-700" : "text-slate-400";
                    const leftTokens =
                      pair.leftIndex !== null ? highlightedRows?.[pair.leftIndex] : undefined;
                    const rightTokens =
                      pair.rightIndex !== null ? highlightedRows?.[pair.rightIndex] : undefined;
                    const leftSegments =
                      pair.leftIndex !== null ? intralinePairs.get(pair.leftIndex) : undefined;
                    const rightSegments =
                      pair.rightIndex !== null ? intralinePairs.get(pair.rightIndex) : undefined;
                    return (
                      <tr
                        key={idx}
                        data-line={pair.right?.newLine ?? pair.left?.oldLine ?? undefined}
                      >
                        <td className={`w-12 select-none border-r border-slate-200 px-2 text-right align-top ${leftBg} ${leftGutter}`}>
                          {pair.left?.oldLine ?? ""}
                        </td>
                        <td className={`w-5 select-none px-1 text-center align-top font-semibold text-rose-700 ${leftBg}`}>
                          {leftDel ? "−" : ""}
                        </td>
                        <td className={`border-r border-slate-200 px-2 align-top text-slate-900 ${leftBg}`}>
                          <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                            {pair.left
                              ? renderCodeContent(
                                  pair.left.text,
                                  leftTokens,
                                  leftSegments,
                                  "rounded-xs bg-rose-200/80 text-inherit"
                                )
                              : ""}
                          </div>
                        </td>
                        <td className={`w-12 select-none border-r border-slate-200 px-2 text-right align-top ${rightBg} ${rightGutter}`}>
                          {pair.right?.newLine ?? ""}
                        </td>
                        <td className={`w-5 select-none px-1 text-center align-top font-semibold text-emerald-700 ${rightBg}`}>
                          {rightAdd ? "+" : ""}
                        </td>
                        <td className={`px-2 align-top text-slate-900 ${rightBg}`}>
                          <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                            {pair.right
                              ? renderCodeContent(
                                  pair.right.text,
                                  rightTokens,
                                  rightSegments,
                                  "rounded-xs bg-emerald-200/80 text-inherit"
                                )
                              : ""}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {below.map((text, i) =>
                    contextRow(
                      text,
                      newLast + 1 + i,
                      oldLast + 1 + i,
                      highlightedBelow?.[i],
                      `b${newLast + 1 + i}`
                    )
                  )}
                </tbody>
              </table>
            )}
          </div>
          {canExpandDown && expandButton("down")}
          {selection && !file.is_sensitive && (
            <div
              role="toolbar"
              aria-label="Selection actions"
              style={{ position: "absolute", left: selection.x, top: selection.y }}
              className="z-30 flex overflow-hidden rounded-md border border-sky-600 bg-white text-xs shadow-lg"
            >
              <button
                type="button"
                onClick={() => triggerExplain(selection)}
                className="bg-sky-600 px-2.5 py-1 font-semibold text-white hover:bg-sky-700"
              >
                Explain selection
              </button>
              <button
                type="button"
                onClick={() => openComposer({ start: selection.startLine, end: selection.endLine })}
                className="px-2.5 py-1 text-slate-700 hover:bg-slate-100"
              >
                Note
              </button>
            </div>
          )}
        </div>
      )}

      <HunkNotesSection
        hunk={hunk}
        file={file}
        attachedNotes={attachedNotes}
        noteComposerOpen={noteComposerOpen}
        noteRange={noteRange}
        onClearNoteRange={() => setNoteRange(null)}
        onToggleNoteComposer={onToggleNoteComposer}
        onCreateNote={onCreateNote}
        onToggleNoteResolved={onToggleNoteResolved}
        onDeleteNote={onDeleteNote}
        onError={setViewerError}
      />
    </article>
  );
});
