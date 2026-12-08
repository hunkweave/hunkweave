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
} from "../../types/api";
import type { ExplainSelectionContext } from "../explain/ExplainDrawer";
import { HunkNotesSection } from "./HunkNotesSection";
import { RibbonDiffView, type RibbonHunkMarker } from "./RibbonDiffView";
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
  onExplainSelection: (ctx: ExplainSelectionContext) => void;
  onLoadFileContext: (
    repoId: string,
    path: string,
    startLine: number,
    endLine: number,
    side?: "old" | "base" | "head" | "head_commit"
  ) => Promise<FileContextResponse>;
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
  onExplainSelection,
  onLoadFileContext,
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

  const captureSelection = () => {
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
    const hostRect = container.getBoundingClientRect();
    const hasRect = Boolean(rect && (rect.width > 0 || rect.height > 0));
    const maxX = Math.max(4, (hostRect.width || 300) - 210);
    const relX = hasRect && rect ? rect.right - hostRect.left - 190 : maxX;
    const relTop = hasRect && rect ? rect.top - hostRect.top : 0;
    const relBottom = hasRect && rect ? rect.bottom - hostRect.top : 24;
    const y = hasRect ? (relTop >= 38 ? relTop - 34 : relBottom + 6) : 8;
    setSelection({
      text,
      startLine,
      endLine,
      x: Math.max(4, Math.min(relX, maxX)),
      y: Math.max(4, y),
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
    <div ref={rootRef} className="bg-white">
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
          className="relative font-mono text-xs leading-5"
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
          />

          {selection && !file.is_sensitive && (
            <div
              role="toolbar"
              aria-label="Selection actions"
              style={{ position: "absolute", left: selection.x, top: selection.y }}
              className="z-30 flex overflow-hidden rounded-md border border-sky-600 bg-white text-xs shadow-lg"
            >
              <button
                type="button"
                onClick={() =>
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
                className="bg-sky-600 px-2.5 py-1 font-semibold text-white hover:bg-sky-700"
              >
                Explain selection
              </button>
              <button
                type="button"
                onClick={() => {
                  setNoteRange({ start: selection.startLine, end: selection.endLine });
                  onActivateHunk(selection.hunk.id);
                  onToggleNoteComposer(true);
                }}
                className="px-2.5 py-1 text-slate-700 hover:bg-slate-100"
              >
                Note
              </button>
            </div>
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
            onError={setViewerError}
          />
        );
      })}
    </div>
  );
});
