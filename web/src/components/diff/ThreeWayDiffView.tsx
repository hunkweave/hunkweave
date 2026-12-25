import { Fragment, useEffect, useMemo, useState } from "react";
import type { HighlighterCore } from "shiki/core";
import {
  buildRibbonDiffModel,
  computeChangedLineIndices,
  type DiffLineRow,
  type WordSegment,
} from "../../lib/diff";
import { highlightLinesSync, type HighlightedToken } from "../../lib/shiki";
import { useTheme } from "../../lib/theme";
import type { FileContextResponse, FileEntry, HunkEntry } from "../../types/api";
import type { FoldRange, IdeDefinitionTarget, IdeDiagnostic } from "../../types/ideIntel";
import {
  computeBlockFoldRanges,
  computeHiddenLines,
  countFoldedVisibleLines,
  filterVisibleFoldRanges,
  mergeFoldRanges,
} from "../../lib/folding";
import { IconChevronDown, IconChevronRight } from "../ui/Icons";
import { PeekDefinitionCard } from "./PeekDefinitionCard";
import { renderCodeContent, renderPlainTokens } from "./diffCodeRender";

export interface ThreeWayDiffViewProps {
  file: FileEntry;
  hunk: HunkEntry;
  rows: DiffLineRow[];
  highlighter: HighlighterCore | null;
  lang: string;
  shikiLangTick: number;
  highlightedRows: HighlightedToken[][] | null;
  intralinePairs: Map<number, WordSegment[]>;
  onLoadFileContext: (
    repoId: string,
    path: string,
    startLine: number,
    endLine: number,
    side?: "old" | "base" | "head" | "head_commit"
  ) => Promise<FileContextResponse>;
  diagnosticsByLine?: Map<number, IdeDiagnostic[]>;
  modifierHeld?: boolean;
  canIdeNavigate?: boolean;
  onLineHover?: (e: React.MouseEvent<HTMLElement>, lineNo: number | null, lineText: string) => void;
  onLineHoverLeave?: () => void;
  onLineTokenClick?: (e: React.MouseEvent<HTMLElement>, lineNo: number | null, lineText: string) => void;
  peekState?: { line: number; word: string; loading: boolean; indexing?: boolean; targets: IdeDefinitionTarget[] } | null;
  onOpenDefinitionTarget?: (target: IdeDefinitionTarget) => void;
  onExplainPeekFunction?: (target: IdeDefinitionTarget, symbolWord: string) => void;
  onClosePeek?: () => void;
  foldRanges?: FoldRange[];
  collapsedFoldStarts?: Set<number>;
  onToggleFoldStart?: (startLine: number) => void;
}

/**
 * JetBrains-style 3-way diff comparison: Base (Before) | Result (Final) | HEAD (Committed).
 */
export function ThreeWayDiffView({
  file,
  hunk,
  rows,
  highlighter,
  lang,
  shikiLangTick,
  highlightedRows,
  intralinePairs,
  onLoadFileContext,
  diagnosticsByLine,
  modifierHeld = false,
  canIdeNavigate = false,
  onLineHover,
  onLineHoverLeave,
  onLineTokenClick,
  peekState,
  onOpenDefinitionTarget,
  onExplainPeekFunction,
  onClosePeek,
  foldRanges,
  collapsedFoldStarts,
  onToggleFoldStart,
}: ThreeWayDiffViewProps) {
  const { resolved: theme } = useTheme();
  const model = useMemo(() => buildRibbonDiffModel(rows), [rows]);
  const [headCommitLines, setHeadCommitLines] = useState<string[] | null>(null);
  const [headStatus, setHeadStatus] = useState<"loading" | "loaded" | "error">("loading");

  const startLine = Math.max(1, hunk.new_start);
  const endLine = Math.max(startLine, startLine + Math.max(1, hunk.new_count) - 1);

  useEffect(() => {
    let alive = true;
    setHeadStatus("loading");
    onLoadFileContext(file.repo_id, file.rel_path, startLine, endLine, "head_commit")
      .then((resp) => {
        if (!alive) return;
        setHeadCommitLines(resp.lines);
        setHeadStatus("loaded");
      })
      .catch(() => {
        if (!alive) return;
        setHeadCommitLines(null);
        setHeadStatus("error");
      });
    return () => {
      alive = false;
    };
  }, [file.repo_id, file.rel_path, startLine, endLine, onLoadFileContext]);

  const finalRightTexts = useMemo(
    () => model.rightLines.map((entry) => entry.row.text),
    [model.rightLines]
  );

  const headDisplayLines = useMemo(() => {
    if (headCommitLines && headCommitLines.length > 0) {
      return headCommitLines;
    }
    return finalRightTexts;
  }, [headCommitLines, finalRightTexts]);

  const headDiffersFromFinal = useMemo(() => {
    if (!headCommitLines || headCommitLines.length === 0) return false;
    if (headCommitLines.length !== finalRightTexts.length) return true;
    return headCommitLines.some((line, idx) => line !== finalRightTexts[idx]);
  }, [headCommitLines, finalRightTexts]);

  const headChangedIndices = useMemo(
    () =>
      headDiffersFromFinal
        ? computeChangedLineIndices(headDisplayLines, finalRightTexts)
        : new Set<number>(),
    [headDiffersFromFinal, headDisplayLines, finalRightTexts]
  );

  const highlightedHead = useMemo(
    () => highlightLinesSync(highlighter, headDisplayLines, lang, theme),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [highlighter, headDisplayLines, lang, shikiLangTick, theme]
  );

  const visibleRightLines = useMemo(() => {
    const set = new Set<number>();
    model.rightLines.forEach(({ row }) => {
      if (row.newLine != null) set.add(row.newLine);
    });
    return set;
  }, [model.rightLines]);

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
  const hiddenLines = useMemo(
    () => computeHiddenLines(effectiveFoldRanges, collapsedFoldStarts),
    [effectiveFoldRanges, collapsedFoldStarts]
  );
  const hasFoldGutter = activeFolds.size > 0 && Boolean(onToggleFoldStart);

  return (
    <div data-testid="three-way-diff" className="grid grid-cols-3 divide-x divide-slate-200 bg-white">
      {/* Column 1: Base (Before) */}
      <div className="min-w-0">
        <div className="border-b border-slate-200 bg-rose-50/70 px-2 py-1 font-sans text-[11px] font-semibold text-rose-900">
          Base (Before)
        </div>
        {model.leftLines.map(({ row, rowIndex }, idx) => {
          const isDel = row.kind === "del";
          return (
            <div
              key={`3w-l-${idx}`}
              className={`flex min-h-[20px] ${isDel ? "bg-rose-50/90" : ""}`}
            >
              <span
                className={`w-10 shrink-0 select-none border-r border-slate-200 px-1.5 text-right ${
                  isDel ? "bg-rose-100/60 text-rose-700" : "text-slate-400"
                }`}
              >
                {row.oldLine ?? ""}
              </span>
              <div className="min-w-0 flex-1 whitespace-pre-wrap px-2 text-slate-900 [overflow-wrap:anywhere]">
                {renderCodeContent(
                  row.text,
                  highlightedRows?.[rowIndex],
                  intralinePairs.get(rowIndex),
                  "rounded-xs bg-rose-200/80 text-inherit"
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Column 2: Result (Final) */}
      <div className="min-w-0">
        <div className="border-b border-slate-200 bg-emerald-50/70 px-2 py-1 font-sans text-[11px] font-semibold text-emerald-900">
          Result (Final)
        </div>
        {model.rightLines.map(({ row, rowIndex }, idx) => {
          if (row.newLine != null && hiddenLines.has(row.newLine)) return null;
          const isAdd = row.kind === "add";
          const foldRange = row.newLine != null ? activeFolds.get(row.newLine) : undefined;
          const isFoldCollapsed = row.newLine != null && Boolean(collapsedFoldStarts?.has(row.newLine));
          return (
            <Fragment key={`3w-m-${idx}`}>
            <div
              data-line={row.newLine ?? undefined}
              className={`flex min-h-[20px] ${isAdd ? "bg-emerald-50/90" : ""}`}
            >
              {hasFoldGutter && (
                <span className="flex w-5 shrink-0 select-none items-center justify-center">
                  {foldRange && row.newLine != null && (
                    <button
                      type="button"
                      aria-label={isFoldCollapsed ? `Expand block at line ${row.newLine}` : `Fold block at line ${row.newLine}`}
                      aria-expanded={!isFoldCollapsed}
                      onClick={() => onToggleFoldStart?.(row.newLine!)}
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
                className={`w-10 shrink-0 select-none border-r border-slate-200 px-1.5 text-right ${
                  isAdd ? "bg-emerald-100/60 text-emerald-700" : "text-slate-400"
                }`}
              >
                {row.newLine ?? ""}
              </span>
              <div
                onMouseMove={
                  onLineHover && row.newLine != null ? (e) => onLineHover(e, row.newLine, row.text) : undefined
                }
                onMouseLeave={onLineHoverLeave}
                onClick={
                  onLineTokenClick && row.newLine != null ? (e) => onLineTokenClick(e, row.newLine, row.text) : undefined
                }
                className={`min-w-0 flex-1 whitespace-pre-wrap px-2 text-slate-900 [overflow-wrap:anywhere] ${
                  modifierHeld && canIdeNavigate && row.newLine != null ? "cursor-pointer" : ""
                }`}
              >
                {renderCodeContent(
                  row.text,
                  highlightedRows?.[rowIndex],
                  intralinePairs.get(rowIndex),
                  "rounded-xs bg-emerald-200/80 text-inherit",
                  row.newLine != null ? diagnosticsByLine?.get(row.newLine) : undefined
                )}
              </div>
            </div>
            {hasFoldGutter && foldRange && isFoldCollapsed && row.newLine != null && (
              <div className="bg-[var(--hw-subtle)]/60 px-3 py-0.5">
                <button
                  type="button"
                  onClick={() => onToggleFoldStart?.(row.newLine!)}
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-2 py-0.5 font-sans text-[10px] font-medium text-slate-600 hover:border-[var(--hw-accent)] hover:text-[var(--hw-accent-text)]"
                >
                  <IconChevronRight className="h-2.5 w-2.5" />
                  <span>{countFoldedVisibleLines(foldRange, visibleRightLines)} lines folded — click to expand</span>
                </button>
              </div>
            )}
            {peekState && row.newLine != null && peekState.line === row.newLine && (
              <div className="px-2 py-1" data-testid="peek-definition-row">
                <PeekDefinitionCard
                  symbolWord={peekState.word}
                  loading={peekState.loading}
                  indexing={peekState.indexing}
                  targets={peekState.targets}
                  onOpenTarget={(t) => onOpenDefinitionTarget?.(t)}
                  onExplainFunction={onExplainPeekFunction}
                  onClose={() => onClosePeek?.()}
                />
              </div>
            )}
            </Fragment>
          );
        })}
      </div>

      {/* Column 3: HEAD (Committed) */}
      <div className="min-w-0">
        <div className="flex items-center justify-between gap-1 border-b border-slate-200 bg-amber-50/70 px-2 py-1 font-sans text-[11px] font-semibold text-amber-900">
          <span>HEAD (Committed)</span>
          <span className="text-[10px] font-normal text-amber-700">
            {headStatus === "loading"
              ? "Loading…"
              : headStatus === "error"
              ? "HEAD unavailable"
              : headDiffersFromFinal
              ? "Working edits on top"
              : "Matches Result"}
          </span>
        </div>
        {headDisplayLines.map((text, idx) => {
          const isChanged = headChangedIndices.has(idx);
          return (
            <div
              key={`3w-r-${idx}`}
              className={`flex min-h-[20px] ${
                isChanged ? "bg-amber-50/90" : ""
              }`}
            >
              <span
                className={`w-10 shrink-0 select-none border-r border-slate-200 px-1.5 text-right ${
                  isChanged
                    ? "bg-amber-100/70 text-amber-800"
                    : "text-slate-400"
                }`}
              >
                {startLine + idx}
              </span>
              <div className="min-w-0 flex-1 whitespace-pre-wrap px-2 text-slate-900 [overflow-wrap:anywhere]">
                {renderPlainTokens(text, highlightedHead?.[idx])}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
