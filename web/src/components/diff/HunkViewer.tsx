import { Fragment, memo, useEffect, useMemo, useRef, useState } from "react";
import type { HighlighterCore } from "shiki/core";
import type {
  FileContextResponse,
  FileEntry,
  HunkEntry,
  ReviewNote,
  ReviewNoteDraft,
  SymbolCallSites,
  WalkthroughStep,
} from "../../types/api";
import type {
  FoldRange,
  IdeDefinitionResponse,
  IdeDefinitionTarget,
  IdeDiagnostic,
  IdeHoverResponse,
  IdeReferencesResponse,
} from "../../types/ideIntel";
import type { MicroExplainFn, SymbolReviewContext } from "../../lib/symbolReviewContext";
import { resolveCodeTokenAtPoint } from "../../lib/codeHitTest";
import {
  computeBlockFoldRanges,
  computeHiddenLines,
  computeHiddenRowIndices,
  countFoldedVisibleLines,
  filterVisibleFoldRanges,
  mergeFoldRanges,
} from "../../lib/folding";
import type { FunctionExplainRequest } from "../../lib/functionExplain";
import { CodeIntelPopover } from "./CodeIntelPopover";
import { PeekDefinitionCard } from "./PeekDefinitionCard";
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
import { IconChevronDown, IconChevronRight, IconChevronUp, IconComment, IconCopy, IconCrosshair, IconExpandAll, IconListOrdered, IconSparkles, IconX } from "../ui/Icons";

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
  onCopyNotePrompt?: (noteId: string) => Promise<void>;
  onExplainSelection: (ctx: ExplainSelectionContext) => void;
  onExplainSelectionSlides?: (ctx: ExplainSelectionContext) => void;
  onLoadFileContext: (
    repoId: string,
    path: string,
    startLine: number,
    endLine: number,
    side?: "old" | "base" | "head" | "head_commit"
  ) => Promise<FileContextResponse>;
  onLoadFullDiff: (repoId: string, path: string) => Promise<FileContextResponse>;
  onLookupCallSites?: (
    repoId: string,
    filePath: string,
    symbol: string
  ) => Promise<SymbolCallSites>;
  walkthroughSteps?: WalkthroughStep[];
  activeWalkthroughStepId?: string | null;
  onSelectWalkthroughStep?: (stepId: string) => void;
  repoRoot?: string | null;
  foldRanges?: FoldRange[];
  collapsedFoldStarts?: Set<number>;
  onToggleFoldStart?: (startLine: number) => void;
  diagnostics?: IdeDiagnostic[];
  canIdeNavigate?: boolean;
  onRequestHover?: (repoRoot: string, relPath: string, line: number, col: number) => Promise<IdeHoverResponse | null>;
  onRequestHoverLink?: (repoRoot: string, relPath: string, line: number, col: number, link: string) => Promise<IdeHoverResponse | null>;
  onRequestDefinition?: (repoRoot: string, relPath: string, line: number, col: number) => Promise<IdeDefinitionResponse | null>;
  onRequestReferences?: (repoRoot: string, relPath: string, line: number, col: number) => Promise<IdeReferencesResponse | null>;
  onOpenDefinitionTarget?: (target: IdeDefinitionTarget) => void;
  onOpenIdeLocation?: (repoRoot: string, relPath: string, line: number, col?: number) => void;
  resolveSymbolContext?: (hover: IdeHoverResponse | null, symbolWord: string) => SymbolReviewContext | null;
  onJumpToReviewHunk?: (hunkId: string) => void;
  onMicroExplain?: MicroExplainFn;
  onExplainFunction?: (req: FunctionExplainRequest) => void;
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
  onCopyNotePrompt,
  onExplainSelection,
  onExplainSelectionSlides,
  onLoadFileContext,
  onLoadFullDiff,
  onLookupCallSites,
  walkthroughSteps,
  activeWalkthroughStepId = null,
  onSelectWalkthroughStep,
  repoRoot = null,
  foldRanges,
  collapsedFoldStarts,
  onToggleFoldStart,
  diagnostics,
  canIdeNavigate = false,
  onRequestHover,
  onRequestHoverLink,
  onRequestDefinition,
  onRequestReferences,
  onOpenDefinitionTarget,
  onOpenIdeLocation,
  resolveSymbolContext,
  onJumpToReviewHunk,
  onMicroExplain,
  onExplainFunction,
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
  const [blastOpen, setBlastOpen] = useState(false);
  const [blastLoading, setBlastLoading] = useState(false);
  const [blastError, setBlastError] = useState<string | null>(null);
  const [blastData, setBlastData] = useState<SymbolCallSites | null>(null);
  const [blastSource, setBlastSource] = useState<"ide" | "server" | null>(null);
  const [blastIdeRefs, setBlastIdeRefs] = useState<IdeReferencesResponse | null>(null);
  const [blastSymbolLabel, setBlastSymbolLabel] = useState<string | null>(null);
  const [fullDiffLoading, setFullDiffLoading] = useState(false);
  const [viewerError, setViewerError] = useState<string | null>(null);
  const [modifierHeld, setModifierHeld] = useState(false);
  const [intelPopover, setIntelPopover] = useState<{
    x: number;
    y: number;
    line: number;
    column: number;
    word: string;
    loading: boolean;
    hover: IdeHoverResponse | null;
    pinned?: boolean;
  } | null>(null);
  const [peekState, setPeekState] = useState<{
    line: number;
    word: string;
    loading: boolean;
    indexing?: boolean;
    targets: IdeDefinitionTarget[];
  } | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverSeqRef = useRef(0);
  const popoverHoveredRef = useRef(false);
  const intelPinnedRef = useRef(false);
  intelPinnedRef.current = Boolean(intelPopover?.pinned);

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

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Control" || e.key === "Meta") setModifierHeld(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Control" || e.key === "Meta") setModifierHeld(false);
    };
    const onBlur = () => setModifierHeld(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    };
  }, []);

  const diagnosticsByLine = useMemo(() => {
    const map = new Map<number, IdeDiagnostic[]>();
    if (!diagnostics) return map;
    for (const d of diagnostics) {
      const list = map.get(d.line);
      if (list) list.push(d);
      else map.set(d.line, [d]);
    }
    return map;
  }, [diagnostics]);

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

  const captureSelection = (e?: React.MouseEvent | React.KeyboardEvent) => {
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
    const hasRect = Boolean(rect && (rect.width > 0 || rect.height > 0));
    const vw = typeof window !== "undefined" ? window.innerWidth || 1200 : 1200;
    const vh = typeof window !== "undefined" ? window.innerHeight || 800 : 800;
    let rawX: number;
    let rawY: number;
    if (
      e &&
      "clientX" in e &&
      Number.isFinite(e.clientX) &&
      Number.isFinite(e.clientY) &&
      (e.clientX !== 0 || e.clientY !== 0)
    ) {
      rawX = e.clientX - 110;
      rawY = e.clientY + 54 > vh ? e.clientY - 42 : e.clientY + 12;
    } else if (hasRect && rect) {
      rawX = rect.right - 220;
      rawY =
        rect.bottom <= vh - 52 && rect.bottom >= 52
          ? rect.bottom + 8
          : rect.top >= 52 && rect.top <= vh - 52
          ? rect.top - 40
          : Math.min(vh - 56, Math.max(56, rect.bottom));
    } else {
      rawX = Math.max(12, vw - 260);
      rawY = 56;
    }
    setSelection({
      text,
      startLine: Math.min(a, b),
      endLine: Math.max(a, b),
      x: Math.max(12, Math.min(rawX, Math.max(12, vw - 260))),
      y: Math.max(52, Math.min(rawY, Math.max(52, vh - 52))),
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

  const hasWalkthrough = Boolean(walkthroughSteps && walkthroughSteps.length > 0);
  const visibleNewLines = useMemo(() => {
    const set = new Set<number>();
    above.forEach((_, i) => set.add(aboveStart + i));
    rows.forEach((r) => {
      if (r.newLine != null) set.add(r.newLine);
    });
    below.forEach((_, i) => set.add(newLast + 1 + i));
    return set;
  }, [above, aboveStart, below, newLast, rows]);
  const visibleLineEntries = useMemo(() => {
    const entries: Array<{ lineNo: number; text: string }> = [];
    above.forEach((text, i) => entries.push({ lineNo: aboveStart + i, text }));
    rows.forEach((r) => {
      if (r.newLine != null) entries.push({ lineNo: r.newLine, text: r.text });
    });
    below.forEach((text, i) => entries.push({ lineNo: newLast + 1 + i, text }));
    return entries;
  }, [above, aboveStart, below, newLast, rows]);
  const effectiveFoldRanges = useMemo(
    () => mergeFoldRanges(foldRanges, computeBlockFoldRanges(visibleLineEntries)),
    [foldRanges, visibleLineEntries]
  );
  const activeFolds = useMemo(
    () => filterVisibleFoldRanges(effectiveFoldRanges, visibleNewLines),
    [effectiveFoldRanges, visibleNewLines]
  );
  const hiddenFoldLines = useMemo(
    () => computeHiddenLines(effectiveFoldRanges, collapsedFoldStarts),
    [effectiveFoldRanges, collapsedFoldStarts]
  );
  const hiddenRowIndices = useMemo(
    () => computeHiddenRowIndices(rows, effectiveFoldRanges, collapsedFoldStarts),
    [rows, effectiveFoldRanges, collapsedFoldStarts]
  );
  const hasFoldGutter =
    (viewMode === "unified" || viewMode === "split") &&
    activeFolds.size > 0 &&
    Boolean(onToggleFoldStart);
  const unifiedColSpan = 4 + (hasWalkthrough ? 1 : 0) + (hasFoldGutter ? 1 : 0);

  const handleExplainPeekTarget = onExplainFunction
    ? (target: IdeDefinitionTarget, symbolWord: string) => {
        if (!target.previewLines?.length) return;
        const start = target.previewStartLine ?? target.line;
        onExplainFunction({
          repoId: file.repo_id,
          filePath: target.repoRelPath || file.rel_path,
          symbolName: symbolWord,
          startLine: start,
          endLine: start + target.previewLines.length - 1,
          code: target.previewLines.join("\n"),
          contentHash: hunk.content_hash,
          chapterSummary: chapterSummary ?? null,
        });
      }
    : undefined;

  const handleExplainBlockAt = (startLine: number, endLine: number, label: string) => {
    if (!onExplainFunction) return;
    const blockLines = visibleLineEntries
      .filter((e) => e.lineNo >= startLine && e.lineNo <= endLine)
      .map((e) => e.text);
    const code = blockLines.length > 0 ? blockLines.join("\n") : hunk.lines.join("\n");
    const symMatch = /\b(?:fn|function|def|fun|func)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(label);
    onExplainFunction({
      repoId: file.repo_id,
      filePath: file.rel_path,
      symbolName: symMatch?.[1] ?? label.slice(0, 48),
      startLine,
      endLine: Math.max(startLine, endLine),
      code,
      contentHash: hunk.content_hash,
      chapterSummary: chapterSummary ?? null,
    });
  };

  const openPeekAt = (line: number, column: number, word: string) => {
    if (!repoRoot || !onRequestDefinition) return;
    setIntelPopover(null);
    setPeekState({ line, word, loading: true, targets: [] });
    onRequestDefinition(repoRoot, file.rel_path, line, column).then(
      (res) => {
        setPeekState({
          line,
          word,
          loading: false,
          indexing: res?.indexing,
          targets: res?.targets ?? [],
        });
      },
      () => {
        setPeekState({ line, word, loading: false, targets: [] });
      }
    );
  };

  const triggerBlastFromSymbol = (line: number, column: number, symbolWord: string) => {
    setIntelPopover(null);
    setBlastSymbolLabel(symbolWord);
    setBlastOpen(true);
    setBlastLoading(true);
    setBlastError(null);
    setBlastSource(null);
    setBlastData(null);
    setBlastIdeRefs(null);
    if (repoRoot && onRequestReferences) {
      onRequestReferences(repoRoot, file.rel_path, line, column).then(
        (ideRes) => {
          if (ideRes && !ideRes.indexing && ideRes.references.length > 0) {
            setBlastSource("ide");
            setBlastIdeRefs(ideRes);
            setBlastLoading(false);
            return;
          }
          if (onLookupCallSites) {
            onLookupCallSites(file.repo_id, file.rel_path, symbolWord).then(
              (srv) => {
                setBlastSource("server");
                setBlastData(srv);
                setBlastLoading(false);
              },
              (err) => {
                setBlastError(err instanceof Error ? err.message : "Failed to load references");
                setBlastLoading(false);
              }
            );
          } else {
            setBlastSource("ide");
            setBlastIdeRefs(ideRes);
            setBlastLoading(false);
          }
        },
        () => {
          setBlastLoading(false);
        }
      );
    } else if (onLookupCallSites) {
      onLookupCallSites(file.repo_id, file.rel_path, symbolWord).then(
        (srv) => {
          setBlastSource("server");
          setBlastData(srv);
          setBlastLoading(false);
        },
        (err) => {
          setBlastError(err instanceof Error ? err.message : "Failed to load call sites");
          setBlastLoading(false);
        }
      );
    } else {
      setBlastLoading(false);
    }
  };

  const scheduleHoverQuery = (
    e: React.MouseEvent<HTMLElement>,
    lineNo: number | null,
    lineText: string
  ) => {
    if (!lineNo || file.is_sensitive || intelPinnedRef.current) return;
    const hasDiags = Boolean(diagnosticsByLine.get(lineNo)?.length);
    if (!onRequestHover && !hasDiags) return;
    const td = e.currentTarget;
    const clientX = e.clientX;
    const clientY = e.clientY;
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      const hit = resolveCodeTokenAtPoint(td, clientX, clientY, lineText);
      if (!hit || intelPinnedRef.current) return;
      const seq = ++hoverSeqRef.current;
      // If diagnostics exist on this line, show immediately; otherwise query silently first
      // so fast mouse sweeps never flash empty popovers.
      if (hasDiags) {
        setIntelPopover({
          x: clientX,
          y: clientY,
          line: lineNo,
          column: hit.column,
          word: hit.word,
          loading: Boolean(repoRoot && onRequestHover),
          hover: null,
        });
      }
      if (repoRoot && onRequestHover) {
        onRequestHover(repoRoot, file.rel_path, lineNo, hit.column).then(
          (res) => {
            if (seq !== hoverSeqRef.current || intelPinnedRef.current) return;
            const hasContent = Boolean(
              res &&
                (res.signature ||
                  res.docsHtml ||
                  res.docsMarkdown ||
                  res.indexing ||
                  (res.externalUrls && res.externalUrls.length > 0))
            );
            if (hasDiags) {
              setIntelPopover((prev) =>
                prev && prev.line === lineNo && prev.word === hit.word
                  ? { ...prev, loading: false, hover: res }
                  : prev
              );
            } else if (hasContent) {
              setIntelPopover({
                x: clientX,
                y: clientY,
                line: lineNo,
                column: hit.column,
                word: hit.word,
                loading: false,
                hover: res,
              });
            }
          },
          () => {
            if (seq !== hoverSeqRef.current) return;
            if (hasDiags) {
              setIntelPopover((prev) => (prev ? { ...prev, loading: false } : prev));
            }
          }
        );
      }
    }, 550);
  };

  const cancelHoverSchedule = () => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = setTimeout(() => {
      if (!popoverHoveredRef.current && !intelPinnedRef.current) {
        setIntelPopover(null);
      }
    }, 220);
  };

  const handleTokenClick = (
    e: React.MouseEvent<HTMLElement>,
    lineNo: number | null,
    lineText: string
  ) => {
    if (!lineNo || file.is_sensitive || !repoRoot) return;
    if (!(e.ctrlKey || e.metaKey || e.altKey)) return;
    const hit = resolveCodeTokenAtPoint(e.currentTarget, e.clientX, e.clientY, lineText);
    if (!hit) return;
    e.stopPropagation();
    if (e.altKey) {
      openPeekAt(lineNo, hit.column, hit.word);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && onRequestDefinition) {
      onRequestDefinition(repoRoot, file.rel_path, lineNo, hit.column).then((res) => {
        const first = res?.targets[0];
        if (first && onOpenDefinitionTarget) {
          onOpenDefinitionTarget(first);
        } else if (onOpenIdeLocation) {
          onOpenIdeLocation(repoRoot, file.rel_path, lineNo, hit.column);
        }
      });
    }
  };

  const renderFoldCell = (lineNo: number | null) => {
    if (!hasFoldGutter) return null;
    const range = lineNo != null ? activeFolds.get(lineNo) : undefined;
    const isCollapsed = lineNo != null && Boolean(collapsedFoldStarts?.has(lineNo));
    return (
      <td className="w-5 select-none px-0.5 text-center align-middle">
        {range && lineNo != null && (
          <button
            type="button"
            aria-label={isCollapsed ? `Expand block at line ${lineNo}` : `Fold block at line ${lineNo}`}
            aria-expanded={!isCollapsed}
            title={
              range.label
                ? `${isCollapsed ? "Expand" : "Fold"} ${range.label}`
                : isCollapsed
                ? "Expand block"
                : "Fold block"
            }
            onClick={(e) => {
              e.stopPropagation();
              onToggleFoldStart?.(lineNo);
            }}
            className="inline-flex h-4 w-4 items-center justify-center rounded text-slate-400 hover:bg-slate-200/80 hover:text-slate-800"
          >
            {isCollapsed ? (
              <IconChevronRight className="h-3 w-3" />
            ) : (
              <IconChevronDown className="h-3 w-3" />
            )}
          </button>
        )}
      </td>
    );
  };

  const renderFoldPillRow = (lineNo: number | null, keyPrefix: string) => {
    if (!hasFoldGutter || lineNo == null || !collapsedFoldStarts?.has(lineNo)) return null;
    const range = activeFolds.get(lineNo);
    if (!range) return null;
    const hiddenCount = countFoldedVisibleLines(range, visibleNewLines);
    return (
      <tr key={`${keyPrefix}-fold-${lineNo}`} className="bg-[var(--hw-subtle)]/60">
        <td colSpan={unifiedColSpan} className="px-3 py-0.5">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleFoldStart?.(lineNo);
            }}
            className="ml-12 inline-flex items-center gap-1 rounded-full border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-2 py-0.5 font-sans text-[10px] font-medium text-slate-600 hover:border-[var(--hw-accent)] hover:text-[var(--hw-accent-text)]"
          >
            <IconChevronRight className="h-2.5 w-2.5" />
            <span>
              {hiddenCount} line{hiddenCount === 1 ? "" : "s"} folded — click to expand
            </span>
          </button>
        </td>
      </tr>
    );
  };

  const renderPeekRow = (lineNo: number | null, keyPrefix: string, colSpan = unifiedColSpan) => {
    if (!peekState || lineNo == null || peekState.line !== lineNo) return null;
    return (
      <tr key={`${keyPrefix}-peek-${lineNo}`} data-testid="peek-definition-row">
        <td colSpan={colSpan} className="bg-[var(--hw-canvas)] px-3 py-1">
          <PeekDefinitionCard
            symbolWord={peekState.word}
            loading={peekState.loading}
            indexing={peekState.indexing}
            targets={peekState.targets}
            onOpenTarget={(t) => onOpenDefinitionTarget?.(t)}
            onExplainFunction={handleExplainPeekTarget}
            onClose={() => setPeekState(null)}
          />
        </td>
      </tr>
    );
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
        {hasWalkthrough && (
          <td className="w-7 select-none border-r border-slate-200 px-0.5 text-center align-middle" />
        )}
        {renderFoldCell(newLine)}
        <td className="w-12 select-none border-r border-slate-200 px-2 text-right text-slate-400">{oldLine}</td>
        <td className="w-12 select-none border-r border-slate-200 px-2 text-right text-slate-400">{newLine}</td>
        <td className="w-5 select-none px-1.5" />
        <td
          onMouseMove={(e) => scheduleHoverQuery(e, newLine, text)}
          onMouseLeave={cancelHoverSchedule}
          onClick={(e) => handleTokenClick(e, newLine, text)}
          className={`whitespace-pre px-2 text-slate-700 ${modifierHeld && canIdeNavigate ? "cursor-pointer" : ""}`}
        >
          {renderCodeContent(text, tokens, undefined, undefined, diagnosticsByLine.get(newLine))}
        </td>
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
        <td
          onMouseMove={(e) => scheduleHoverQuery(e, newLine, text)}
          onMouseLeave={cancelHoverSchedule}
          onClick={(e) => handleTokenClick(e, newLine, text)}
          className={`px-2 align-top text-slate-700 ${modifierHeld && canIdeNavigate ? "cursor-pointer" : ""}`}
        >
          <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">
            {renderCodeContent(text, tokens, undefined, undefined, diagnosticsByLine.get(newLine))}
          </div>
        </td>
      </tr>
    );

  const gutterIconBtnCls =
    "inline-flex flex-1 items-center justify-center text-[var(--hw-accent-text)] transition hover:bg-[var(--hw-accent-soft)] disabled:cursor-not-allowed disabled:opacity-45";

  const expandButton = (direction: "up" | "down") => {
    const isBetweenGap = direction === "up" && prevHunkEnd !== null;
    const betweenAllNoun = remainingAbove === 1 ? "line" : "lines";
    const belowAllNoun = remainingBelow === 1 ? "line" : "lines";
    const isSmallGapAbove = remainingAbove <= SMALL_GAP_MAX;
    const isSmallGapBelow = remainingBelow !== null && remainingBelow <= SMALL_GAP_MAX;

    return (
      <div
        className={`flex h-7 items-stretch bg-[var(--hw-accent-soft)]/50 font-sans text-[11px] ${
          direction === "up" ? "border-b border-[var(--hw-border)]" : "border-t border-[var(--hw-border)]"
        }`}
      >
        <div className="flex w-24 shrink-0 items-stretch border-r border-[var(--hw-border)] bg-[var(--hw-accent-soft)]/70">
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

      {onLookupCallSites && hunk.context_hint && !file.is_sensitive && !isFolded && (
        <div className="relative flex items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)]/60 px-3 py-1 text-[11px]">
          <span className="truncate font-mono text-[10px] text-slate-500" title={hunk.context_hint}>
            {hunk.context_hint}
          </span>
          <button
            type="button"
            aria-expanded={blastOpen}
            onClick={() => {
              const next = !blastOpen;
              setBlastOpen(next);
              if (next && !blastData && !blastIdeRefs && !blastLoading && hunk.context_hint) {
                triggerBlastFromSymbol(hunk.new_start, 1, hunk.context_hint);
              }
            }}
            className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition ${
              blastOpen || (blastData && blastData.outside_diff_count > 0)
                ? "border-amber-300 bg-amber-50 text-amber-900"
                : "border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-600 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
            }`}
          >
            <IconCrosshair className="h-3 w-3" />
            <span>
              {blastSource === "ide" && blastIdeRefs
                ? `${blastIdeRefs.references.length} ref${blastIdeRefs.references.length === 1 ? "" : "s"} · IDE`
                : blastData
                ? `${blastData.total_callers} caller${blastData.total_callers === 1 ? "" : "s"}${
                    blastData.outside_diff_count > 0
                      ? ` · ${blastData.outside_diff_count} outside diff`
                      : ""
                  }`
                : "Blast radius"}
            </span>
          </button>
        </div>
      )}

      {blastOpen && (
        <div
          role="region"
          data-testid="blast-radius-panel"
          aria-label="Blast radius call sites"
          className="border-b border-[var(--hw-border-strong)] bg-[var(--hw-card)]"
        >
          <div className="flex items-center justify-between border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-3 py-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <IconCrosshair className="h-3.5 w-3.5 shrink-0 text-[var(--hw-accent-text)]" />
              <span className="truncate font-mono text-[11px] font-semibold text-slate-900">
                {blastSource === "ide"
                  ? blastIdeRefs?.symbol || blastSymbolLabel || hunk.context_hint || "Usages"
                  : blastData?.symbol || blastSymbolLabel || hunk.context_hint || "Usages"}
              </span>
              {blastSource === "ide" && (
                <span className="shrink-0 rounded-full bg-[var(--hw-accent-soft)] px-1.5 py-0 text-[9px] font-semibold uppercase text-[var(--hw-accent-text)]">
                  IDE semantic
                </span>
              )}
            </div>
            <button
              type="button"
              aria-label="Close blast radius"
              onClick={() => setBlastOpen(false)}
              className="inline-flex h-5 w-5 items-center justify-center rounded text-slate-500 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
            >
              <IconX className="h-3 w-3" />
            </button>
          </div>
          <div className="max-h-60 space-y-1.5 overflow-y-auto p-2.5 text-[11px]">
            {blastLoading && <p className="text-slate-500">Scanning repository references…</p>}
            {blastError && <p className="text-rose-700">{blastError}</p>}
            {!blastLoading && !blastError && blastSource === "ide" && blastIdeRefs && (
              <>
                <div className="flex flex-wrap items-center gap-1.5 pb-1 text-[10px] text-slate-600">
                  <span className="font-mono font-semibold">{blastIdeRefs.references.length} semantic ref{blastIdeRefs.references.length === 1 ? "" : "s"}</span>
                  {blastIdeRefs.truncated && <span className="text-slate-400">(capped at 60)</span>}
                </div>
                {blastIdeRefs.references.length === 0 ? (
                  <p className="text-slate-500">No references found in project scope.</p>
                ) : (
                  <ul className="space-y-1">
                    {blastIdeRefs.references.map((ref, idx) => (
                      <li key={`${ref.absPath}:${ref.line}:${idx}`}>
                        <button
                          type="button"
                          onClick={() =>
                            onOpenDefinitionTarget?.({
                              repoRelPath: ref.repoRelPath,
                              absPath: ref.absPath,
                              line: ref.line,
                              column: ref.column,
                            })
                          }
                          className="w-full rounded border border-[var(--hw-border)] bg-[var(--hw-canvas)] p-1.5 text-left transition hover:border-[var(--hw-accent)]"
                        >
                          <div className="truncate font-mono text-[10px] font-medium text-slate-800">
                            {ref.repoRelPath || ref.absPath}:{ref.line}
                          </div>
                          <code className="mt-0.5 block truncate font-mono text-[10px] text-slate-600">
                            {ref.snippet}
                          </code>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
            {!blastLoading && !blastError && blastSource !== "ide" && blastData && (
              <>
                <div className="flex flex-wrap items-center gap-1.5 pb-1 text-[10px] text-slate-600">
                  <span className="font-mono font-semibold">{blastData.total_callers} total</span>
                  {blastData.outside_diff_count > 0 && (
                    <span className="rounded-full border border-amber-200 bg-amber-50 px-1.5 py-0.5 font-medium text-amber-800">
                      {blastData.outside_diff_count} outside diff
                    </span>
                  )}
                  {blastData.truncated && <span className="text-slate-400">(showing first {blastData.callers.length})</span>}
                </div>
                {blastData.callers.length === 0 ? (
                  <p className="text-slate-500">No external callers detected.</p>
                ) : (
                  <ul className="space-y-1">
                    {blastData.callers.map((caller, idx) => (
                      <li
                        key={`${caller.rel_path}:${caller.line}:${idx}`}
                        className="rounded border border-[var(--hw-border)] bg-[var(--hw-canvas)] p-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-mono text-[10px] font-medium text-slate-800">
                            {caller.rel_path}:{caller.line}
                          </span>
                          <span
                            className={`shrink-0 rounded px-1 py-0 text-[9px] font-semibold uppercase ${
                              caller.in_diff
                                ? "bg-emerald-50 text-emerald-700"
                                : "bg-amber-50 text-amber-800"
                            }`}
                          >
                            {caller.in_diff ? "In diff" : "Outside diff"}
                          </span>
                        </div>
                        <code className="mt-0.5 block truncate font-mono text-[10px] text-slate-600">
                          {caller.snippet}
                        </code>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        </div>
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
                  {above.map((text, i) => {
                    const lineNo = aboveStart + i;
                    if (hiddenFoldLines.has(lineNo)) return null;
                    return [
                      contextRow(
                        text,
                        lineNo,
                        lineNo - (newFirst - oldFirst),
                        highlightedAbove?.[i],
                        `a${lineNo}`
                      ),
                      renderFoldPillRow(lineNo, "a"),
                      renderPeekRow(lineNo, "a"),
                    ];
                  })}
                  {rows.map((row, idx) => {
                    if (hiddenRowIndices.has(idx)) return null;
                    if (row.newLine != null && hiddenFoldLines.has(row.newLine)) return null;
                    const lineDiags = row.newLine != null ? diagnosticsByLine.get(row.newLine) : undefined;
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
                    const hasWalk = Boolean(walkthroughSteps && walkthroughSteps.length > 0);
                    const walkIdx =
                      hasWalk && row.newLine != null
                        ? walkthroughSteps!.findIndex(
                            (s) => row.newLine! >= s.start_line && row.newLine! <= s.end_line
                          )
                        : -1;
                    const walkStep = walkIdx >= 0 ? walkthroughSteps![walkIdx] : null;
                    const isWalkStart = Boolean(
                      walkStep && row.newLine === walkStep.start_line
                    );
                    const isWalkActive = Boolean(
                      walkStep &&
                        (activeWalkthroughStepId
                          ? walkStep.id === activeWalkthroughStepId
                          : walkIdx === 0)
                    );
                    const rowBg = isWalkActive
                      ? "bg-[var(--hw-accent-soft)]/70"
                      : bg;
                    const worstDiag = lineDiags?.some((d) => d.severity === "error")
                      ? "error"
                      : lineDiags?.some((d) => d.severity === "warning")
                      ? "warning"
                      : null;
                    return [
                      <tr
                        key={idx}
                        data-line={row.newLine ?? row.oldLine ?? undefined}
                        onClick={
                          walkStep && onSelectWalkthroughStep
                            ? () => onSelectWalkthroughStep(walkStep.id)
                            : undefined
                        }
                        className={`group ${rowBg} ${
                          hasWalk
                            ? isWalkActive
                              ? "border-l-[3px] border-l-[var(--hw-accent)] cursor-pointer"
                              : "border-l-[3px] border-l-transparent cursor-pointer"
                            : ""
                        }`}
                      >
                        {hasWalk && (
                          <td className="w-7 select-none border-r border-slate-200 px-0.5 text-center align-middle">
                            {isWalkStart && (
                              <span
                                title={walkStep!.title}
                                className={`inline-flex h-4 w-4 items-center justify-center rounded-full font-sans text-[9px] font-bold ${
                                  isWalkActive
                                    ? "bg-[var(--hw-accent)] text-white"
                                    : "border border-[var(--hw-border-strong)] bg-[var(--hw-subtle)] text-slate-600"
                                }`}
                              >
                                {walkIdx + 1}
                              </span>
                            )}
                          </td>
                        )}
                        {renderFoldCell(row.newLine ?? null)}
                        <td className={`w-12 select-none border-r border-slate-200 px-2 text-right ${gutterBg}`}>
                          {row.oldLine ?? ""}
                        </td>
                        <td className={`relative w-12 select-none border-r border-slate-200 px-2 text-right ${gutterBg}`}>
                          {worstDiag && (
                            <span
                              title={lineDiags!.map((d) => d.message).join("\n")}
                              className={`absolute left-1 top-1/2 h-1.5 w-1.5 -translate-y-1/2 rounded-full ${
                                worstDiag === "error" ? "bg-rose-500" : "bg-amber-500"
                              }`}
                            />
                          )}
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
                        <td
                          onMouseMove={
                            row.kind !== "del"
                              ? (e) => scheduleHoverQuery(e, row.newLine ?? null, row.text)
                              : undefined
                          }
                          onMouseLeave={row.kind !== "del" ? cancelHoverSchedule : undefined}
                          onClick={
                            row.kind !== "del"
                              ? (e) => handleTokenClick(e, row.newLine ?? null, row.text)
                              : undefined
                          }
                          className={`whitespace-pre px-2 text-slate-900 ${
                            row.kind !== "del" && modifierHeld && canIdeNavigate
                              ? "cursor-pointer"
                              : ""
                          }`}
                        >
                          {renderCodeContent(
                            row.text,
                            highlightedRows?.[idx],
                            intralinePairs.get(idx),
                            markClass,
                            row.kind !== "del" ? lineDiags : undefined
                          )}
                          {row.newLine != null &&
                            onExplainFunction &&
                            activeFolds.get(row.newLine)?.kind === "function" && (
                              <button
                                type="button"
                                data-testid="line-explain-fn-btn"
                                aria-label="Explain function"
                                title="Explain this function (Black Box + Slides)"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  const f = activeFolds.get(row.newLine!)!;
                                  handleExplainBlockAt(row.newLine!, f.end_line, f.label ?? row.text.trim());
                                }}
                                className="ml-2 hidden h-4 w-4 items-center justify-center rounded align-middle text-[var(--hw-accent-text)] hover:bg-[var(--hw-accent-soft)] group-hover:inline-flex"
                              >
                                <IconSparkles className="h-3 w-3" />
                              </button>
                            )}
                        </td>
                      </tr>,
                      renderFoldPillRow(row.newLine ?? null, `r${idx}`),
                      row.kind !== "del" ? renderPeekRow(row.newLine ?? null, `r${idx}`) : null,
                    ];
                  })}
                  {below.map((text, i) => {
                    const lineNo = newLast + 1 + i;
                    if (hiddenFoldLines.has(lineNo)) return null;
                    return [
                      contextRow(
                        text,
                        lineNo,
                        oldLast + 1 + i,
                        highlightedBelow?.[i],
                        `b${lineNo}`
                      ),
                      renderFoldPillRow(lineNo, "b"),
                      renderPeekRow(lineNo, "b"),
                    ];
                  })}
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
                diagnosticsByLine={diagnosticsByLine}
                modifierHeld={modifierHeld}
                canIdeNavigate={canIdeNavigate}
                onLineHover={scheduleHoverQuery}
                onLineHoverLeave={cancelHoverSchedule}
                onLineTokenClick={handleTokenClick}
                foldRanges={effectiveFoldRanges}
                collapsedFoldStarts={collapsedFoldStarts}
                onToggleFoldStart={onToggleFoldStart}
                onExplainFunction={onExplainFunction ? handleExplainBlockAt : undefined}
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
                foldRanges={effectiveFoldRanges}
                collapsedFoldStarts={collapsedFoldStarts}
                onToggleFoldStart={onToggleFoldStart}
                diagnosticsByLine={diagnosticsByLine}
                modifierHeld={modifierHeld}
                canIdeNavigate={canIdeNavigate}
                onLineHover={scheduleHoverQuery}
                onLineHoverLeave={cancelHoverSchedule}
                onLineTokenClick={handleTokenClick}
                peekState={peekState}
                onOpenDefinitionTarget={onOpenDefinitionTarget}
                onExplainPeekFunction={handleExplainPeekTarget}
                onClosePeek={() => setPeekState(null)}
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
                diagnosticsByLine={diagnosticsByLine}
                modifierHeld={modifierHeld}
                canIdeNavigate={canIdeNavigate}
                onLineHover={scheduleHoverQuery}
                onLineHoverLeave={cancelHoverSchedule}
                onLineTokenClick={handleTokenClick}
                peekState={peekState}
                onOpenDefinitionTarget={onOpenDefinitionTarget}
                onExplainPeekFunction={handleExplainPeekTarget}
                onClosePeek={() => setPeekState(null)}
                foldRanges={effectiveFoldRanges}
                collapsedFoldStarts={collapsedFoldStarts}
                onToggleFoldStart={onToggleFoldStart}
              />
            ) : (
              <table data-testid="split-diff" className="w-full table-fixed border-collapse">
                <tbody>
                  {above.map((text, i) => {
                    const lineNo = aboveStart + i;
                    return [
                      contextRow(
                        text,
                        lineNo,
                        lineNo - (newFirst - oldFirst),
                        highlightedAbove?.[i],
                        `a${lineNo}`
                      ),
                      renderPeekRow(lineNo, "sa", 6),
                    ];
                  })}
                  {splitPairs.map((pair, idx) => {
                    const leftDel = pair.left?.kind === "del";
                    const rightAdd = pair.right?.kind === "add";
                    const rightLine = pair.right?.newLine ?? null;
                    if (rightLine != null && hiddenFoldLines.has(rightLine)) return null;
                    const splitFold = rightLine != null ? activeFolds.get(rightLine) : undefined;
                    const splitFoldCollapsed = rightLine != null && Boolean(collapsedFoldStarts?.has(rightLine));
                    const rightDiags = rightLine != null ? diagnosticsByLine.get(rightLine) : undefined;
                    const worstRightDiag = rightDiags?.some((d) => d.severity === "error")
                      ? "error"
                      : rightDiags?.some((d) => d.severity === "warning")
                      ? "warning"
                      : null;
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
                      <Fragment key={idx}>
                        <tr data-line={rightLine ?? pair.left?.oldLine ?? undefined}>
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
                          <td className={`relative w-12 select-none border-r border-slate-200 px-2 text-right align-top ${rightBg} ${rightGutter}`}>
                            {splitFold && rightLine != null && onToggleFoldStart && (
                              <button
                                type="button"
                                aria-label={splitFoldCollapsed ? `Expand block at line ${rightLine}` : `Fold block at line ${rightLine}`}
                                aria-expanded={!splitFoldCollapsed}
                                onClick={() => onToggleFoldStart(rightLine)}
                                className="absolute left-0.5 top-0.5 inline-flex h-4 w-4 items-center justify-center rounded text-slate-400 hover:bg-slate-200/80 hover:text-slate-800"
                              >
                                {splitFoldCollapsed ? (
                                  <IconChevronRight className="h-3 w-3" />
                                ) : (
                                  <IconChevronDown className="h-3 w-3" />
                                )}
                              </button>
                            )}
                            {worstRightDiag && (
                              <span
                                title={rightDiags!.map((d) => d.message).join("\n")}
                                className={`absolute left-1 top-2 h-1.5 w-1.5 rounded-full ${
                                  worstRightDiag === "error" ? "bg-rose-500" : "bg-amber-500"
                                }`}
                              />
                            )}
                            {rightLine ?? ""}
                          </td>
                          <td className={`w-5 select-none px-1 text-center align-top font-semibold text-emerald-700 ${rightBg}`}>
                            {rightAdd ? "+" : ""}
                          </td>
                          <td
                            onMouseMove={
                              pair.right
                                ? (e) => scheduleHoverQuery(e, rightLine, pair.right!.text)
                                : undefined
                            }
                            onMouseLeave={pair.right ? cancelHoverSchedule : undefined}
                            onClick={
                              pair.right
                                ? (e) => handleTokenClick(e, rightLine, pair.right!.text)
                                : undefined
                            }
                            className={`px-2 align-top text-slate-900 ${rightBg} ${
                              pair.right && modifierHeld && canIdeNavigate ? "cursor-pointer" : ""
                            }`}
                          >
                            <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                              {pair.right
                                ? renderCodeContent(
                                    pair.right.text,
                                    rightTokens,
                                    rightSegments,
                                    "rounded-xs bg-emerald-200/80 text-inherit",
                                    rightDiags
                                  )
                                : ""}
                            </div>
                          </td>
                        </tr>
                        {splitFold && splitFoldCollapsed && rightLine != null && renderFoldPillRow(rightLine, `sf${idx}`)}
                        {renderPeekRow(rightLine, `sr${idx}`, 6)}
                      </Fragment>
                    );
                  })}
                  {below.map((text, i) => {
                    const lineNo = newLast + 1 + i;
                    return [
                      contextRow(
                        text,
                        lineNo,
                        oldLast + 1 + i,
                        highlightedBelow?.[i],
                        `b${lineNo}`
                      ),
                      renderPeekRow(lineNo, "sb", 6),
                    ];
                  })}
                </tbody>
              </table>
            )}
          </div>
          {canExpandDown && expandButton("down")}
          {selection && !file.is_sensitive && (
            <div
              role="toolbar"
              aria-label="Selection actions"
              style={{ position: "fixed", left: selection.x, top: selection.y }}
              className="z-50 flex items-center gap-0.5 rounded-full border border-[var(--hw-border-strong)] bg-slate-900 px-1 py-1 text-xs text-white shadow-lg"
            >
              <button
                type="button"
                title="Explain selection"
                onClick={() => triggerExplain(selection)}
                className="inline-flex items-center gap-1 rounded-full bg-[var(--hw-accent)] px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-[var(--hw-accent-hover)]"
              >
                <IconSparkles className="h-3.5 w-3.5" />
                <span>Explain selection</span>
              </button>
              {onExplainSelectionSlides && (
                <button
                  type="button"
                  data-testid="selection-slides-btn"
                  title="Explain selection as Black Box & Step-by-Step Slides"
                  onClick={() => {
                    const sel = selection;
                    setSelection(null);
                    onExplainSelectionSlides({
                      repoId: file.repo_id,
                      filePath: file.rel_path,
                      contentHash: hunk.content_hash,
                      startLine: sel.startLine,
                      endLine: sel.endLine,
                      selectedText: sel.text,
                      chapterSummary: chapterSummary ?? null,
                      symbolName: hunk.context_hint ?? null,
                    });
                  }}
                  className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium text-slate-100 transition hover:bg-white/15"
                >
                  <IconListOrdered className="h-3.5 w-3.5" />
                  <span>Slides</span>
                </button>
              )}
              <button
                type="button"
                title="Add note on selection"
                onClick={() => openComposer({ start: selection.startLine, end: selection.endLine })}
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium text-slate-100 transition hover:bg-white/15"
              >
                <IconComment className="h-3.5 w-3.5" />
                <span>Note</span>
              </button>
              <button
                type="button"
                aria-label="Copy selection"
                title="Copy selected code"
                onClick={() => {
                  void navigator.clipboard?.writeText(selection.text).catch(() => undefined);
                  setSelection(null);
                }}
                className="inline-flex h-6 w-6 items-center justify-center rounded-full text-slate-200 transition hover:bg-white/15 hover:text-white"
              >
                <IconCopy className="h-3.5 w-3.5" />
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
        onCopyNotePrompt={onCopyNotePrompt}
        onError={setViewerError}
      />

      {intelPopover && (
        <CodeIntelPopover
          x={intelPopover.x}
          y={intelPopover.y}
          symbolWord={intelPopover.word}
          loading={intelPopover.loading}
          hover={intelPopover.hover}
          diagnostics={diagnosticsByLine.get(intelPopover.line) ?? []}
          canIdeNavigate={canIdeNavigate}
          reviewContext={resolveSymbolContext?.(intelPopover.hover, intelPopover.word) ?? null}
          onJumpToReviewHunk={onJumpToReviewHunk}
          pinned={Boolean(intelPopover.pinned)}
          onTogglePin={() =>
            setIntelPopover((prev) => (prev ? { ...prev, pinned: !prev.pinned } : prev))
          }
          onMicroExplain={
            onMicroExplain
              ? (opts) =>
                  onMicroExplain(
                    {
                      repoId: file.repo_id,
                      filePath: file.rel_path,
                      contentHash: hunk.content_hash,
                      startLine: intelPopover.line,
                      endLine: intelPopover.line,
                      selectedText: hunk.lines.join("\n"),
                      chapterSummary: chapterSummary ?? null,
                      symbolName: intelPopover.word,
                    },
                    opts
                  )
              : undefined
          }
          onNavigateDocLink={
            repoRoot && onRequestHoverLink
              ? (link) => onRequestHoverLink(repoRoot, file.rel_path, intelPopover.line, intelPopover.column, link)
              : undefined
          }
          onMouseEnter={() => {
            popoverHoveredRef.current = true;
            if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
          }}
          onMouseLeave={() => {
            popoverHoveredRef.current = false;
            cancelHoverSchedule();
          }}
          onOpenSource={(target) => {
            const { line, column } = intelPopover;
            setIntelPopover(null);
            if (target && onOpenDefinitionTarget) {
              onOpenDefinitionTarget(target);
            } else if (repoRoot && onOpenIdeLocation) {
              onOpenIdeLocation(repoRoot, file.rel_path, line, column);
            }
          }}
          onPeekDef={() => openPeekAt(intelPopover.line, intelPopover.column, intelPopover.word)}
          onGoToDef={() => {
            const { line, column } = intelPopover;
            setIntelPopover(null);
            if (repoRoot && onRequestDefinition) {
              onRequestDefinition(repoRoot, file.rel_path, line, column).then((res) => {
                const first = res?.targets[0];
                if (first && onOpenDefinitionTarget) onOpenDefinitionTarget(first);
                else if (onOpenIdeLocation) onOpenIdeLocation(repoRoot, file.rel_path, line, column);
              });
            }
          }}
          onFindUsages={() =>
            triggerBlastFromSymbol(intelPopover.line, intelPopover.column, intelPopover.word)
          }
          onExplain={() => {
            const targetLine = intelPopover.line;
            const targetWord = intelPopover.word;
            setIntelPopover(null);
            onExplainSelection({
              repoId: file.repo_id,
              filePath: file.rel_path,
              contentHash: hunk.content_hash,
              startLine: targetLine,
              endLine: targetLine,
              selectedText: hunk.lines.join("\n"),
              chapterSummary: chapterSummary ?? null,
              symbolName: targetWord,
            });
          }}
          onExplainFunction={
            onExplainFunction
              ? () => {
                  const targetLine = intelPopover.line;
                  const targetWord = intelPopover.word;
                  const hoverSrc = intelPopover.hover?.sourceTarget;
                  setIntelPopover(null);
                  const matchingFold = effectiveFoldRanges.find(
                    (f) => f.kind === "function" && f.start_line <= targetLine && f.end_line >= targetLine
                  );
                  if (repoRoot && onRequestDefinition) {
                    onRequestDefinition(repoRoot, file.rel_path, targetLine, intelPopover.column).then(
                      (res) => {
                        const first = res?.targets[0];
                        if (first?.previewLines?.length) {
                          const start = first.previewStartLine ?? first.line;
                          onExplainFunction({
                            repoId: file.repo_id,
                            filePath: first.repoRelPath || file.rel_path,
                            symbolName: targetWord,
                            startLine: start,
                            endLine: start + first.previewLines.length - 1,
                            code: first.previewLines.join("\n"),
                            contentHash: hunk.content_hash,
                            chapterSummary: chapterSummary ?? null,
                          });
                        } else if (matchingFold) {
                          handleExplainBlockAt(matchingFold.start_line, matchingFold.end_line, targetWord);
                        } else {
                          onExplainFunction({
                            repoId: file.repo_id,
                            filePath: hoverSrc?.repoRelPath || file.rel_path,
                            symbolName: targetWord,
                            startLine: hunk.new_start,
                            endLine: hunkEndLine(hunk),
                            code: hunk.lines.join("\n"),
                            contentHash: hunk.content_hash,
                            chapterSummary: chapterSummary ?? null,
                          });
                        }
                      }
                    );
                  } else if (matchingFold) {
                    handleExplainBlockAt(matchingFold.start_line, matchingFold.end_line, targetWord);
                  } else {
                    onExplainFunction({
                      repoId: file.repo_id,
                      filePath: file.rel_path,
                      symbolName: targetWord,
                      startLine: hunk.new_start,
                      endLine: hunkEndLine(hunk),
                      code: hunk.lines.join("\n"),
                      contentHash: hunk.content_hash,
                      chapterSummary: chapterSummary ?? null,
                    });
                  }
                }
              : undefined
          }
          onAddDiagnosticNote={(diag) => {
            setIntelPopover(null);
            void onCreateNote({
              hunk_id: hunk.id,
              content_hash: hunk.content_hash,
              repo_id: file.repo_id,
              file_path: file.rel_path,
              line_start: diag.line,
              line_end: diag.line,
              body: `[${diag.severity.toUpperCase()}${diag.source ? `: ${diag.source}` : ""}] ${diag.message}`,
              severity: diag.severity === "error" ? "blocker" : "warning",
            });
          }}
          onClose={() => setIntelPopover(null)}
        />
      )}
    </article>
  );
});
