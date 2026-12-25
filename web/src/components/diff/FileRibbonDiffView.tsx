import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { HighlighterCore } from "shiki/core";
import {
  buildContinuousFileRows,
  buildFileMinimapModel,
  computeIntralinePairs,
  detectLanguageFromPath,
  foldUnchangedDiffRows,
  hunkEndLine,
  type MinimapStyle,
  type RibbonFoldRegion,
  type WordSegment,
} from "../../lib/diff";
import {
  ensureShikiLanguage,
  getShikiHighlighter,
  highlightLinesSync,
} from "../../lib/shiki";
import { useTheme } from "../../lib/theme";
import type {
  FileContextResponse,
  FileEntry,
  HunkEntry,
  ReviewNote,
  ReviewNoteDraft,
  SymbolCallSites,
} from "../../types/api";
import type { FoldRange, IdeDefinitionResponse, IdeDefinitionTarget, IdeDiagnostic, IdeHoverResponse, IdeReferencesResponse } from "../../types/ideIntel";
import type { FunctionExplainRequest } from "../../lib/functionExplain";
import type { MicroExplainFn, SymbolReviewContext } from "../../lib/symbolReviewContext";
import { resolveCodeTokenAtPoint } from "../../lib/codeHitTest";
import type { ExplainSelectionContext } from "../explain/ExplainDrawer";
import { IconCrosshair, IconX } from "../ui/Icons";
import { CodeIntelPopover } from "./CodeIntelPopover";
import { HunkNotesSection } from "./HunkNotesSection";
import { PeekDefinitionCard } from "./PeekDefinitionCard";
import { RibbonDiffView, type RibbonHunkMarker } from "./RibbonDiffView";
import { SelectionActionToolbar } from "./SelectionActionToolbar";
import { lineOfNode, useNearViewport } from "./diffCodeRender";

export interface FileRibbonDiffViewProps {
  file: FileEntry;
  hunks: HunkEntry[];
  chapterSummary?: string | null;
  activeHunkId: string | null;
  reviewedHashes: Set<string>;
  ribbonFullFile?: boolean;
  onToggleRibbonFullFile?: () => void;
  minimapEnabled?: boolean;
  minimapStyle?: MinimapStyle;
  notes: ReviewNote[];
  noteComposerOpen: boolean;
  onActivateHunk: (hunkId: string) => void;
  onToggleNoteComposer: (open: boolean) => void;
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
  repoRoot?: string | null;
  diagnostics?: IdeDiagnostic[];
  canIdeNavigate?: boolean;
  onRequestHover?: (repoRoot: string, relPath: string, line: number, col: number) => Promise<IdeHoverResponse | null>;
  onRequestHoverLink?: (repoRoot: string, relPath: string, line: number, col: number, link: string) => Promise<IdeHoverResponse | null>;
  onRequestDefinition?: (repoRoot: string, relPath: string, line: number, col: number) => Promise<IdeDefinitionResponse | null>;
  onRequestReferences?: (repoRoot: string, relPath: string, line: number, col: number) => Promise<IdeReferencesResponse | null>;
  onOpenDefinitionTarget?: (target: IdeDefinitionTarget) => void;
  onOpenIdeLocation?: (repoRoot: string, relPath: string, line: number, col?: number) => void;
  onLookupCallSites?: (repoId: string, filePath: string, symbol: string) => Promise<SymbolCallSites>;
  resolveSymbolContext?: (hover: IdeHoverResponse | null, symbolWord: string) => SymbolReviewContext | null;
  onJumpToReviewHunk?: (hunkId: string) => void;
  onMicroExplain?: MicroExplainFn;
  onExplainFunction?: (req: FunctionExplainRequest) => void;
  foldRanges?: FoldRange[];
  collapsedFoldStarts?: Set<number>;
  onToggleFoldStart?: (startLine: number) => void;
  fillHeight?: boolean;
}

interface LineSelection {
  text: string;
  startLine: number;
  endLine: number;
  x: number;
  y: number;
  hunk: HunkEntry;
}

const MAX_FULL_FILE_LINES = 2000;
const EMPTY_HIGHLIGHTED: never[] = [];

export const FileRibbonDiffView = memo(function FileRibbonDiffView({
  file,
  hunks,
  chapterSummary,
  activeHunkId,
  reviewedHashes,
  ribbonFullFile = false,
  onToggleRibbonFullFile,
  minimapEnabled = false,
  minimapStyle = "ruler",
  notes,
  noteComposerOpen,
  onActivateHunk,
  onToggleNoteComposer,
  onCreateNote,
  onToggleNoteResolved,
  onDeleteNote,
  onCopyNotePrompt,
  onExplainSelection,
  onExplainSelectionSlides,
  onLoadFileContext,
  repoRoot = null,
  diagnostics,
  canIdeNavigate = false,
  onRequestHover,
  onRequestHoverLink,
  onRequestDefinition,
  onRequestReferences,
  onOpenDefinitionTarget,
  onOpenIdeLocation,
  onLookupCallSites,
  resolveSymbolContext,
  onJumpToReviewHunk,
  onMicroExplain,
  onExplainFunction,
  foldRanges,
  collapsedFoldStarts,
  onToggleFoldStart,
  fillHeight = false,
}: FileRibbonDiffViewProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const diffContainerRef = useRef<HTMLDivElement | null>(null);
  const hasActive = hunks.some((h) => h.id === activeHunkId);
  const mounted = useNearViewport(rootRef, hasActive);

  const [highlighter, setHighlighter] = useState<HighlighterCore | null>(null);
  const [shikiLangTick, setShikiLangTick] = useState(0);
  const [oldLines, setOldLines] = useState<string[] | null>(null);
  const [newLines, setNewLines] = useState<string[] | null>(null);
  const [selection, setSelection] = useState<LineSelection | null>(null);
  const [noteRange, setNoteRange] = useState<{ start: number; end: number } | null>(null);
  const [viewerError, setViewerError] = useState<string | null>(null);
  const [expandedFoldIds, setExpandedFoldIds] = useState<Set<string>>(() => new Set());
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
  const [blastOpen, setBlastOpen] = useState(false);
  const [blastLoading, setBlastLoading] = useState(false);
  const [blastSymbolLabel, setBlastSymbolLabel] = useState<string | null>(null);
  const [blastIdeRefs, setBlastIdeRefs] = useState<IdeReferencesResponse | null>(null);
  const [blastServerData, setBlastServerData] = useState<SymbolCallSites | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverSeqRef = useRef(0);
  const popoverHoveredRef = useRef(false);
  const intelPinnedRef = useRef(false);
  intelPinnedRef.current = Boolean(intelPopover?.pinned);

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

  const scheduleHoverQuery = (e: React.MouseEvent<HTMLElement>, lineNo: number | null, lineText: string) => {
    if (!lineNo || file.is_sensitive || intelPinnedRef.current) return;
    const hasDiags = Boolean(diagnosticsByLine.get(lineNo)?.length);
    if (!onRequestHover && !hasDiags) return;
    const el = e.currentTarget;
    const clientX = e.clientX;
    const clientY = e.clientY;
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      const hit = resolveCodeTokenAtPoint(el, clientX, clientY, lineText);
      if (!hit || intelPinnedRef.current) return;
      const seq = ++hoverSeqRef.current;
      if (hasDiags) {
        setIntelPopover({ x: clientX, y: clientY, line: lineNo, column: hit.column, word: hit.word, loading: Boolean(repoRoot && onRequestHover), hover: null });
      }
      if (repoRoot && onRequestHover) {
        onRequestHover(repoRoot, file.rel_path, lineNo, hit.column).then(
          (res) => {
            if (seq !== hoverSeqRef.current || intelPinnedRef.current) return;
            const hasContent = Boolean(res && (res.signature || res.docsHtml || res.docsMarkdown || res.indexing || (res.externalUrls?.length ?? 0) > 0));
            if (hasDiags) {
              setIntelPopover((prev) => (prev && prev.line === lineNo && prev.word === hit.word ? { ...prev, loading: false, hover: res } : prev));
            } else if (hasContent) {
              setIntelPopover({ x: clientX, y: clientY, line: lineNo, column: hit.column, word: hit.word, loading: false, hover: res });
            }
          },
          () => {
            if (seq !== hoverSeqRef.current) return;
            if (hasDiags) setIntelPopover((prev) => (prev ? { ...prev, loading: false } : prev));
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
      if (!popoverHoveredRef.current && !intelPinnedRef.current) setIntelPopover(null);
    }, 220);
  };

  const openPeekAt = (line: number, column: number, word: string) => {
    if (!repoRoot || !onRequestDefinition) return;
    setIntelPopover(null);
    setPeekState({ line, word, loading: true, targets: [] });
    onRequestDefinition(repoRoot, file.rel_path, line, column).then(
      (res) => setPeekState({ line, word, loading: false, indexing: res?.indexing, targets: res?.targets ?? [] }),
      () => setPeekState({ line, word, loading: false, targets: [] })
    );
  };

  const handleTokenClick = (e: React.MouseEvent<HTMLElement>, lineNo: number | null, lineText: string) => {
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
        if (first && onOpenDefinitionTarget) onOpenDefinitionTarget(first);
        else if (onOpenIdeLocation) onOpenIdeLocation(repoRoot, file.rel_path, lineNo, hit.column);
      });
    }
  };

  const triggerBlast = (line: number, column: number, word: string) => {
    setIntelPopover(null);
    setBlastSymbolLabel(word);
    setBlastOpen(true);
    setBlastLoading(true);
    setBlastIdeRefs(null);
    setBlastServerData(null);
    if (repoRoot && onRequestReferences) {
      onRequestReferences(repoRoot, file.rel_path, line, column).then(
        (res) => {
          if (res && !res.indexing && res.references.length > 0) {
            setBlastIdeRefs(res);
            setBlastLoading(false);
          } else if (onLookupCallSites) {
            onLookupCallSites(file.repo_id, file.rel_path, word).then(
              (srv) => {
                setBlastServerData(srv);
                setBlastLoading(false);
              },
              () => setBlastLoading(false)
            );
          } else {
            setBlastIdeRefs(res);
            setBlastLoading(false);
          }
        },
        () => setBlastLoading(false)
      );
    } else if (onLookupCallSites) {
      onLookupCallSites(file.repo_id, file.rel_path, word).then(
        (srv) => {
          setBlastServerData(srv);
          setBlastLoading(false);
        },
        () => setBlastLoading(false)
      );
    } else {
      setBlastLoading(false);
    }
  };

  useEffect(() => {
    setExpandedFoldIds(new Set());
  }, [file.repo_id, file.rel_path, ribbonFullFile]);

  const { resolved: theme } = useTheme();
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
    if (!mounted) return;
    let alive = true;
    setOldLines(null);
    setNewLines(null);
    const requestedEnd = Math.min(
      MAX_FULL_FILE_LINES,
      Math.max(file.head_line_count ?? MAX_FULL_FILE_LINES, 1)
    );

    if (file.status !== "added" && file.status !== "untracked") {
      onLoadFileContext(file.repo_id, file.rel_path, 1, requestedEnd, "old")
        .then((resp) => {
          if (alive && resp.lines.length > 0) setOldLines(resp.lines);
        })
        .catch(() => {
          if (alive) setOldLines(null);
        });
    } else {
      setOldLines(null);
    }

    if (file.status !== "deleted") {
      onLoadFileContext(file.repo_id, file.rel_path, 1, requestedEnd, "head")
        .then((resp) => {
          if (alive && resp.lines.length > 0) setNewLines(resp.lines);
        })
        .catch(() => {
          if (alive) setNewLines(null);
        });
    } else {
      setNewLines(null);
    }

    return () => {
      alive = false;
    };
  }, [mounted, file.repo_id, file.rel_path, file.status, file.head_line_count, onLoadFileContext]);

  useEffect(() => {
    if (!selection) return;
    const clear = () => {
      if (!window.getSelection()?.toString().trim()) setSelection(null);
    };
    document.addEventListener("selectionchange", clear);
    return () => document.removeEventListener("selectionchange", clear);
  }, [selection]);

  const continuousRows = useMemo(
    () => (mounted ? buildContinuousFileRows(hunks, oldLines, newLines) : []),
    [mounted, hunks, oldLines, newLines]
  );

  const { visibleRows: rows, foldsBeforeRow } = useMemo(() => {
    if (!mounted) {
      return { visibleRows: [], foldsBeforeRow: new Map<number, RibbonFoldRegion>() };
    }
    if (ribbonFullFile) {
      return { visibleRows: continuousRows, foldsBeforeRow: new Map<number, RibbonFoldRegion>() };
    }
    return foldUnchangedDiffRows(continuousRows, expandedFoldIds);
  }, [mounted, ribbonFullFile, continuousRows, expandedFoldIds]);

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mounted, highlighter, shikiLangTick, rows, lang, theme]
  );

  const { rowToHunkId, hunkMarkersByRow } = useMemo(() => {
    const ownerMap = new Map<number, string>();
    const markerMap = new Map<number, RibbonHunkMarker>();
    const chosenRowByHunk = new Map<string, number>();

    const matchesHunk = (rowIdx: number, hunk: HunkEntry) => {
      const row = rows[rowIdx];
      const oldEnd = Math.max(hunk.old_start, hunk.old_start + Math.max(1, hunk.old_count) - 1);
      const newEnd = hunkEndLine(hunk);
      if (row.kind === "del" && row.oldLine !== null) {
        return row.oldLine >= hunk.old_start && row.oldLine <= oldEnd;
      }
      if (row.kind === "add" && row.newLine !== null) {
        return row.newLine >= hunk.new_start && row.newLine <= newEnd;
      }
      if (row.newLine !== null) {
        return row.newLine >= hunk.new_start && row.newLine <= newEnd;
      }
      return false;
    };

    for (let rowIdx = 0; rowIdx < rows.length; rowIdx += 1) {
      for (const hunk of hunks) {
        if (!matchesHunk(rowIdx, hunk)) continue;
        ownerMap.set(rowIdx, hunk.id);
        const existing = chosenRowByHunk.get(hunk.id);
        // Prefer the first right-side (`add`) row when present so scrollIntoView targets the primary pane.
        if (existing === undefined) {
          chosenRowByHunk.set(hunk.id, rowIdx);
        } else if (rows[existing].kind === "del" && rows[rowIdx].kind === "add") {
          chosenRowByHunk.set(hunk.id, rowIdx);
        }
        break;
      }
    }

    for (const hunk of hunks) {
      const targetRow = chosenRowByHunk.get(hunk.id);
      if (targetRow === undefined) continue;
      markerMap.set(targetRow, {
        hunkId: hunk.id,
        active: hunk.id === activeHunkId,
        reviewed: reviewedHashes.has(hunk.content_hash),
      });
    }

    return { rowToHunkId: ownerMap, hunkMarkersByRow: markerMap };
  }, [rows, hunks, activeHunkId, reviewedHashes]);

  const hunkForLine = (line: number): HunkEntry => {
    return (
      hunks.find((h) => line >= h.new_start && line <= hunkEndLine(h)) ??
      hunks.find((h) => h.id === activeHunkId) ??
      hunks[0]
    );
  };

  const captureSelection = (e?: React.MouseEvent | React.KeyboardEvent) => {
    if (file.is_sensitive || hunks.length === 0) {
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
    const a = lineOfNode(range.startContainer) ?? hunks[0].new_start;
    const b = lineOfNode(range.endContainer) ?? hunkEndLine(hunks[0]);
    const startLine = Math.min(a, b);
    const endLine = Math.max(a, b);
    const rect =
      typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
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
      startLine,
      endLine,
      x: Math.max(12, Math.min(rawX, Math.max(12, vw - 260))),
      y: Math.max(52, Math.min(rawY, Math.max(52, vh - 52))),
      hunk: hunkForLine(startLine),
    });
  };

  const minimapModel = useMemo(
    () =>
      minimapEnabled
        ? buildFileMinimapModel(hunks, newLines?.length ?? file.head_line_count)
        : undefined,
    [minimapEnabled, hunks, newLines?.length, file.head_line_count]
  );

  return (
    <div ref={rootRef} className={fillHeight ? "flex min-h-0 flex-1 flex-col bg-white" : "bg-white"}>
      {viewerError && (
        <div role="alert" className="border-b border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-800">
          {viewerError}
        </div>
      )}

      {!mounted ? (
        <div style={{ height: Math.max(120, hunks.length * 80) }} aria-hidden="true" />
      ) : (
        <div
          ref={diffContainerRef}
          onMouseUp={captureSelection}
          onKeyUp={captureSelection}
          className={
            fillHeight
              ? "relative flex min-h-0 flex-1 flex-col font-mono text-xs leading-5"
              : "relative font-mono text-xs leading-5"
          }
        >
          <RibbonDiffView
            rows={rows}
            above={EMPTY_HIGHLIGHTED}
            below={EMPTY_HIGHLIGHTED}
            aboveStart={1}
            newFirst={1}
            oldFirst={1}
            newLast={newLines?.length ?? 0}
            oldLast={oldLines?.length ?? 0}
            highlightedRows={highlightedRows}
            highlightedAbove={null}
            highlightedBelow={null}
            intralinePairs={intralinePairs}
            rowToHunkId={rowToHunkId}
            hunkMarkersByRow={hunkMarkersByRow}
            onActivateHunk={onActivateHunk}
            foldsBeforeRow={foldsBeforeRow}
            onExpandFold={(foldId) =>
              setExpandedFoldIds((prev) => {
                const next = new Set(prev);
                next.add(foldId);
                return next;
              })
            }
            ribbonFullFile={ribbonFullFile}
            onToggleRibbonFullFile={onToggleRibbonFullFile}
            minimapEnabled={minimapEnabled}
            minimapStyle={minimapStyle}
            minimapModel={minimapModel}
            diagnosticsByLine={diagnosticsByLine}
            modifierHeld={modifierHeld}
            canIdeNavigate={canIdeNavigate}
            onLineHover={scheduleHoverQuery}
            onLineHoverLeave={cancelHoverSchedule}
            onLineTokenClick={handleTokenClick}
            foldRanges={foldRanges}
            collapsedFoldStarts={collapsedFoldStarts}
            onToggleFoldStart={onToggleFoldStart}
            onExplainFunction={
              onExplainFunction
                ? (startLine, endLine, label) => {
                    const snippet = rows
                      .filter((r) => r.newLine != null && r.newLine >= startLine && r.newLine <= endLine)
                      .map((r) => r.text)
                      .join("\n");
                    const symMatch = /\b(?:fn|function|def|fun|func)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(label);
                    const owner = hunks.find((h) => h.new_start <= startLine && hunkEndLine(h) >= startLine) ?? hunks[0];
                    onExplainFunction({
                      repoId: file.repo_id,
                      filePath: file.rel_path,
                      symbolName: symMatch?.[1] ?? label.slice(0, 48),
                      startLine,
                      endLine: Math.max(startLine, endLine),
                      code: snippet || owner?.lines.join("\n") || label,
                      contentHash: owner?.content_hash ?? null,
                      chapterSummary: chapterSummary ?? null,
                    });
                  }
                : undefined
            }
            fillHeight={fillHeight}
          />

          {peekState && (
            <div className="border-t border-[var(--hw-border)] bg-[var(--hw-canvas)] px-3 py-1" data-testid="peek-definition-row">
              <PeekDefinitionCard
                symbolWord={peekState.word}
                loading={peekState.loading}
                indexing={peekState.indexing}
                targets={peekState.targets}
                onOpenTarget={(t) => onOpenDefinitionTarget?.(t)}
                onExplainFunction={
                  onExplainFunction
                    ? (target, symbolWord) => {
                        if (!target.previewLines?.length) return;
                        const start = target.previewStartLine ?? target.line;
                        const owner = hunks.find((h) => h.new_start <= peekState.line && hunkEndLine(h) >= peekState.line) ?? hunks[0];
                        onExplainFunction({
                          repoId: file.repo_id,
                          filePath: target.repoRelPath || file.rel_path,
                          symbolName: symbolWord,
                          startLine: start,
                          endLine: start + target.previewLines.length - 1,
                          code: target.previewLines.join("\n"),
                          contentHash: owner?.content_hash ?? null,
                          chapterSummary: chapterSummary ?? null,
                        });
                      }
                    : undefined
                }
                onClose={() => setPeekState(null)}
              />
            </div>
          )}

          {blastOpen && (
            <div
              role="region"
              data-testid="blast-radius-panel"
              aria-label="Blast radius call sites"
              className="border-t border-[var(--hw-border-strong)] bg-[var(--hw-card)]"
            >
              <div className="flex items-center justify-between border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-3 py-1.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <IconCrosshair className="h-3.5 w-3.5 shrink-0 text-[var(--hw-accent-text)]" />
                  <span className="truncate font-mono text-[11px] font-semibold text-slate-900">
                    {blastIdeRefs?.symbol || blastServerData?.symbol || blastSymbolLabel || "Usages"}
                  </span>
                  {blastIdeRefs && (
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
              <div className="max-h-56 space-y-1.5 overflow-y-auto p-2.5 text-[11px]">
                {blastLoading && <p className="text-slate-500">Scanning repository references…</p>}
                {!blastLoading && blastIdeRefs && (
                  blastIdeRefs.references.length === 0 ? (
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
                            <code className="mt-0.5 block truncate font-mono text-[10px] text-slate-600">{ref.snippet}</code>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )
                )}
                {!blastLoading && !blastIdeRefs && blastServerData && (
                  <ul className="space-y-1">
                    {blastServerData.callers.map((c, idx) => (
                      <li key={`${c.rel_path}:${c.line}:${idx}`} className="rounded border border-[var(--hw-border)] bg-[var(--hw-canvas)] p-1.5">
                        <div className="truncate font-mono text-[10px] font-medium text-slate-800">{c.rel_path}:{c.line}</div>
                        <code className="mt-0.5 block truncate font-mono text-[10px] text-slate-600">{c.snippet}</code>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}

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
                  ? (opts) => {
                      const targetLine = intelPopover.line;
                      const owner = hunks.find((h) => h.new_start <= targetLine && hunkEndLine(h) >= targetLine) ?? hunks[0];
                      return onMicroExplain(
                        {
                          repoId: file.repo_id,
                          filePath: file.rel_path,
                          contentHash: owner?.content_hash ?? null,
                          startLine: targetLine,
                          endLine: targetLine,
                          selectedText: owner ? owner.lines.join("\n") : intelPopover.word,
                          chapterSummary: chapterSummary ?? null,
                          symbolName: intelPopover.word,
                        },
                        opts
                      );
                    }
                  : undefined
              }
              onNavigateDocLink={
                repoRoot && onRequestHoverLink
                  ? (link) => onRequestHoverLink(repoRoot, file.rel_path, intelPopover.line, intelPopover.column, link)
                  : undefined
              }
              onOpenSource={(target) => {
                setIntelPopover(null);
                if (target && onOpenDefinitionTarget) onOpenDefinitionTarget(target);
                else if (repoRoot && onOpenIdeLocation) {
                  onOpenIdeLocation(repoRoot, file.rel_path, intelPopover.line, intelPopover.column);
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
              onFindUsages={() => triggerBlast(intelPopover.line, intelPopover.column, intelPopover.word)}
              onExplain={() => {
                const targetLine = intelPopover.line;
                const targetWord = intelPopover.word;
                const owner = hunks.find((h) => h.new_start <= targetLine && hunkEndLine(h) >= targetLine) ?? hunks[0];
                setIntelPopover(null);
                if (owner) {
                  onExplainSelection({
                    repoId: file.repo_id,
                    filePath: file.rel_path,
                    contentHash: owner.content_hash,
                    startLine: targetLine,
                    endLine: targetLine,
                    selectedText: owner.lines.join("\n"),
                    chapterSummary: chapterSummary ?? null,
                    symbolName: targetWord,
                  });
                }
              }}
              onExplainFunction={
                onExplainFunction
                  ? () => {
                      const targetLine = intelPopover.line;
                      const targetWord = intelPopover.word;
                      const owner = hunks.find((h) => h.new_start <= targetLine && hunkEndLine(h) >= targetLine) ?? hunks[0];
                      setIntelPopover(null);
                      if (repoRoot && onRequestDefinition) {
                        onRequestDefinition(repoRoot, file.rel_path, targetLine, intelPopover.column).then((res) => {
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
                              contentHash: owner?.content_hash ?? null,
                              chapterSummary: chapterSummary ?? null,
                            });
                          } else if (owner) {
                            onExplainFunction({
                              repoId: file.repo_id,
                              filePath: file.rel_path,
                              symbolName: targetWord,
                              startLine: owner.new_start,
                              endLine: hunkEndLine(owner),
                              code: owner.lines.join("\n"),
                              contentHash: owner.content_hash,
                              chapterSummary: chapterSummary ?? null,
                            });
                          }
                        });
                      } else if (owner) {
                        onExplainFunction({
                          repoId: file.repo_id,
                          filePath: file.rel_path,
                          symbolName: targetWord,
                          startLine: owner.new_start,
                          endLine: hunkEndLine(owner),
                          code: owner.lines.join("\n"),
                          contentHash: owner.content_hash,
                          chapterSummary: chapterSummary ?? null,
                        });
                      }
                    }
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
              onAddDiagnosticNote={(diag) => {
                const owner =
                  hunks.find((h) => h.new_start <= diag.line && hunkEndLine(h) >= diag.line) ??
                  hunks[0];
                setIntelPopover(null);
                if (!owner) return;
                void onCreateNote({
                  hunk_id: owner.id,
                  content_hash: owner.content_hash,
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

          {selection && !file.is_sensitive && (
            <SelectionActionToolbar
              x={selection.x}
              y={selection.y}
              onExplain={() =>
                onExplainSelection({
                  repoId: file.repo_id,
                  filePath: file.rel_path,
                  contentHash: selection.hunk.content_hash,
                  startLine: selection.startLine,
                  endLine: selection.endLine,
                  selectedText: selection.text,
                  chapterSummary: chapterSummary ?? null,
                  symbolName: selection.hunk.context_hint ?? null,
                })
              }
              onExplainSlides={
                onExplainSelectionSlides
                  ? () => {
                      const sel = selection;
                      setSelection(null);
                      onExplainSelectionSlides({
                        repoId: file.repo_id,
                        filePath: file.rel_path,
                        contentHash: sel.hunk.content_hash,
                        startLine: sel.startLine,
                        endLine: sel.endLine,
                        selectedText: sel.text,
                        chapterSummary: chapterSummary ?? null,
                        symbolName: sel.hunk.context_hint ?? null,
                      });
                    }
                  : undefined
              }
              onNote={() => {
                setNoteRange({ start: selection.startLine, end: selection.endLine });
                onActivateHunk(selection.hunk.id);
                onToggleNoteComposer(true);
              }}
              onCopy={() => {
                void navigator.clipboard?.writeText(selection.text).catch(() => undefined);
                setSelection(null);
              }}
            />
          )}
        </div>
      )}

      {hunks.map((hunk) => {
        const hashMatched = notes.filter((n) => n.content_hash === hunk.content_hash);
        const attachedNotes =
          hashMatched.length > 0
            ? hashMatched
            : notes.filter((n) => !n.content_hash && n.hunk_id === hunk.id);
        const isComposer = noteComposerOpen && hunk.id === activeHunkId;
        return (
          <HunkNotesSection
            key={hunk.id}
            hunk={hunk}
            file={file}
            attachedNotes={attachedNotes}
            noteComposerOpen={isComposer}
            noteRange={isComposer ? noteRange : null}
            onClearNoteRange={() => setNoteRange(null)}
            onToggleNoteComposer={onToggleNoteComposer}
            onCreateNote={onCreateNote}
            onToggleNoteResolved={onToggleNoteResolved}
            onDeleteNote={onDeleteNote}
            onCopyNotePrompt={onCopyNotePrompt}
            onError={setViewerError}
          />
        );
      })}
    </div>
  );
});
