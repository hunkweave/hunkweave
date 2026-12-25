import { useMemo, useState } from "react";
import type { HighlighterCore } from "shiki/core";
import { buildCleanReadingModel, type DiffLineRow, type WordSegment } from "../../lib/diff";
import {
  computeHiddenLines,
  countFoldedVisibleLines,
  filterVisibleFoldRanges,
} from "../../lib/folding";
import { highlightLinesSync, type HighlightedToken } from "../../lib/shiki";
import { useTheme } from "../../lib/theme";
import type { FoldRange, IdeDefinitionTarget, IdeDiagnostic } from "../../types/ideIntel";
import { IconChevronDown, IconChevronRight } from "../ui/Icons";
import { PeekDefinitionCard } from "./PeekDefinitionCard";
import { renderCodeContent, renderPlainTokens } from "./diffCodeRender";

export interface CleanDiffViewProps {
  rows: DiffLineRow[];
  above: string[];
  below: string[];
  aboveStart: number;
  newLast: number;
  highlighter: HighlighterCore | null;
  lang: string;
  shikiLangTick: number;
  highlightedRows: HighlightedToken[][] | null;
  highlightedAbove: HighlightedToken[][] | null;
  highlightedBelow: HighlightedToken[][] | null;
  intralinePairs: Map<number, WordSegment[]>;
  foldRanges?: FoldRange[];
  collapsedFoldStarts?: Set<number>;
  onToggleFoldStart?: (startLine: number) => void;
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
}

/**
 * Clean final-code reading view: shows only final lines with a left change gutter
 * and clickable inline markers to peek at replaced or removed lines.
 */
export function CleanDiffView({
  rows,
  above,
  below,
  aboveStart,
  newLast,
  highlighter,
  lang,
  shikiLangTick,
  highlightedRows,
  highlightedAbove,
  highlightedBelow,
  intralinePairs,
  foldRanges,
  collapsedFoldStarts,
  onToggleFoldStart,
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
}: CleanDiffViewProps) {
  const { resolved: theme } = useTheme();
  const items = useMemo(() => buildCleanReadingModel(rows), [rows]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  const visibleLines = useMemo(() => {
    const set = new Set<number>();
    above.forEach((_, i) => set.add(aboveStart + i));
    items.forEach((it) => {
      if (it.kind !== "deleted_marker" && it.row.newLine != null) set.add(it.row.newLine);
    });
    below.forEach((_, i) => set.add(newLast + 1 + i));
    return set;
  }, [above, aboveStart, below, items, newLast]);

  const activeFolds = useMemo(
    () => filterVisibleFoldRanges(foldRanges, visibleLines),
    [foldRanges, visibleLines]
  );
  const hiddenLines = useMemo(
    () => computeHiddenLines(foldRanges, collapsedFoldStarts),
    [foldRanges, collapsedFoldStarts]
  );
  const hasFoldGutter = activeFolds.size > 0 && Boolean(onToggleFoldStart);

  const renderFoldControl = (lineNo: number | null) => {
    if (!hasFoldGutter || lineNo == null) return null;
    const range = activeFolds.get(lineNo);
    const isCollapsed = Boolean(collapsedFoldStarts?.has(lineNo));
    return (
      <span className="flex w-5 shrink-0 select-none items-center justify-center">
        {range && (
          <button
            type="button"
            aria-label={isCollapsed ? `Expand block at line ${lineNo}` : `Fold block at line ${lineNo}`}
            aria-expanded={!isCollapsed}
            title={range.label ? `${isCollapsed ? "Expand" : "Fold"} ${range.label}` : isCollapsed ? "Expand block" : "Fold block"}
            onClick={() => onToggleFoldStart?.(lineNo)}
            className="inline-flex h-4 w-4 items-center justify-center rounded text-slate-400 hover:bg-slate-200/80 hover:text-slate-800"
          >
            {isCollapsed ? (
              <IconChevronRight className="h-3 w-3" />
            ) : (
              <IconChevronDown className="h-3 w-3" />
            )}
          </button>
        )}
      </span>
    );
  };

  const renderFoldPill = (lineNo: number | null) => {
    if (!hasFoldGutter || lineNo == null || !collapsedFoldStarts?.has(lineNo)) return null;
    const range = activeFolds.get(lineNo);
    if (!range) return null;
    const hiddenCount = countFoldedVisibleLines(range, visibleLines);
    return (
      <button
        type="button"
        onClick={() => onToggleFoldStart?.(lineNo)}
        className="ml-16 my-0.5 inline-flex items-center gap-1 rounded-full border border-[var(--hw-border-strong)] bg-[var(--hw-subtle)] px-2 py-0.5 font-sans text-[10px] font-medium text-slate-600 hover:border-[var(--hw-accent)] hover:text-[var(--hw-accent-text)]"
      >
        <IconChevronRight className="h-2.5 w-2.5" />
        <span>
          {hiddenCount} line{hiddenCount === 1 ? "" : "s"} folded — click to expand
        </span>
      </button>
    );
  };

  const toggle = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const renderOldDrawer = (oldLines: DiffLineRow[]) => {
    const highlighted = highlightLinesSync(
      highlighter,
      oldLines.map((l) => l.text),
      lang,
      theme
    );
    return (
      <div className="border-y border-rose-200/80 bg-rose-50/70">
        {oldLines.map((oldLine, idx) => (
          <div key={idx} className="flex min-h-[20px] text-rose-950">
            <span className="w-12 shrink-0 select-none border-r border-rose-200/80 px-2 text-right text-rose-400">
              {oldLine.oldLine ?? ""}
            </span>
            <span className="w-1.5 shrink-0 bg-rose-400/70" />
            <span className="w-5 shrink-0 select-none px-1 text-center font-semibold text-rose-600">
              −
            </span>
            <div className="min-w-0 flex-1 whitespace-pre-wrap px-2 [overflow-wrap:anywhere]">
              {renderPlainTokens(oldLine.text, highlighted?.[idx])}
            </div>
          </div>
        ))}
      </div>
    );
  };

  return (
    <div data-testid="clean-diff" data-shiki-tick={shikiLangTick} className="overflow-x-auto bg-white">
      {above.map((text, i) => {
        const lineNo = aboveStart + i;
        if (hiddenLines.has(lineNo)) return null;
        return (
          <div key={`ca-${lineNo}`}>
            <div data-line={lineNo} className="flex min-h-[20px] bg-slate-50/40 text-slate-600">
              {renderFoldControl(lineNo)}
              <span className="w-12 shrink-0 select-none border-r border-slate-200 px-2 text-right text-slate-400">
                {lineNo}
              </span>
              <span className="w-1 shrink-0" />
              <div
                onMouseMove={onLineHover ? (e) => onLineHover(e, lineNo, text) : undefined}
                onMouseLeave={onLineHoverLeave}
                onClick={onLineTokenClick ? (e) => onLineTokenClick(e, lineNo, text) : undefined}
                className={`min-w-0 flex-1 whitespace-pre px-3 text-slate-700 ${modifierHeld && canIdeNavigate ? "cursor-pointer" : ""}`}
              >
                {renderCodeContent(text, highlightedAbove?.[i], undefined, undefined, diagnosticsByLine?.get(lineNo))}
              </div>
            </div>
            {renderFoldPill(lineNo)}
            {peekState && peekState.line === lineNo && (
              <div className="px-3 py-1" data-testid="peek-definition-row">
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
          </div>
        );
      })}

      {items.map((item) => {
        if (item.kind === "deleted_marker") {
          const isOpen = expanded.has(item.id);
          const count = item.deletedLines.length;
          return (
            <div key={item.id} className="border-y border-slate-100 bg-slate-50/60">
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => toggle(item.id)}
                className="flex w-full items-center gap-2 px-3 py-0.5 text-left font-sans text-[11px] font-medium text-rose-700 hover:bg-rose-50/60"
              >
                <span className="font-mono text-[10px]">{isOpen ? "▾" : "▸"}</span>
                <span>
                  {count} removed {count === 1 ? "line" : "lines"}
                </span>
              </button>
              {isOpen && renderOldDrawer(item.deletedLines)}
            </div>
          );
        }

        const lineNo = item.row.newLine ?? null;
        if (lineNo != null && hiddenLines.has(lineNo)) return null;
        const key = `line-${item.rowIndex}`;
        const hasOld = Boolean(item.replacedOldLines && item.replacedOldLines.length > 0);
        const isOpen = hasOld && expanded.has(key);
        const gutterBar =
          item.changeKind === "added"
            ? "bg-emerald-500"
            : item.changeKind === "modified"
            ? "bg-amber-400"
            : "bg-transparent";
        const rowBg =
          item.changeKind === "added"
            ? "bg-emerald-50/35 hover:bg-emerald-50/70"
            : item.changeKind === "modified"
            ? "bg-amber-50/35 hover:bg-amber-50/70"
            : "hover:bg-slate-50";

        return (
          <div key={key}>
            {hasOld && isOpen && item.replacedOldLines && renderOldDrawer(item.replacedOldLines)}
            <div data-line={lineNo ?? undefined} className={`flex min-h-[20px] items-start ${rowBg}`}>
              {renderFoldControl(lineNo)}
              <span className="w-12 shrink-0 select-none border-r border-slate-200 px-2 text-right text-slate-400">
                {lineNo ?? ""}
              </span>
              <span className={`w-1 shrink-0 self-stretch ${gutterBar}`} />
              <div
                onMouseMove={
                  onLineHover && lineNo != null ? (e) => onLineHover(e, lineNo, item.row.text) : undefined
                }
                onMouseLeave={onLineHoverLeave}
                onClick={
                  onLineTokenClick && lineNo != null ? (e) => onLineTokenClick(e, lineNo, item.row.text) : undefined
                }
                className={`min-w-0 flex-1 whitespace-pre px-3 text-slate-900 ${
                  modifierHeld && canIdeNavigate && lineNo != null ? "cursor-pointer" : ""
                }`}
              >
                {renderCodeContent(
                  item.row.text,
                  highlightedRows?.[item.rowIndex],
                  intralinePairs.get(item.rowIndex),
                  "rounded-xs bg-amber-200/70 text-inherit",
                  lineNo != null ? diagnosticsByLine?.get(lineNo) : undefined
                )}
              </div>
              {hasOld && item.replacedOldLines && (
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => toggle(key)}
                  title="Show replaced previous lines"
                  className="mr-2 shrink-0 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.2 font-sans text-[10px] font-medium text-amber-800 hover:bg-amber-100"
                >
                  {isOpen ? "Hide old" : `${item.replacedOldLines.length} old`}
                </button>
              )}
            </div>
            {renderFoldPill(lineNo)}
            {peekState && lineNo != null && peekState.line === lineNo && (
              <div className="px-3 py-1" data-testid="peek-definition-row">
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
          </div>
        );
      })}

      {below.map((text, i) => {
        const lineNo = newLast + 1 + i;
        if (hiddenLines.has(lineNo)) return null;
        return (
          <div key={`cb-${lineNo}`}>
            <div data-line={lineNo} className="flex min-h-[20px] bg-slate-50/40 text-slate-600">
              {renderFoldControl(lineNo)}
              <span className="w-12 shrink-0 select-none border-r border-slate-200 px-2 text-right text-slate-400">
                {lineNo}
              </span>
              <span className="w-1 shrink-0" />
              <div
                onMouseMove={onLineHover ? (e) => onLineHover(e, lineNo, text) : undefined}
                onMouseLeave={onLineHoverLeave}
                onClick={onLineTokenClick ? (e) => onLineTokenClick(e, lineNo, text) : undefined}
                className={`min-w-0 flex-1 whitespace-pre px-3 text-slate-700 ${modifierHeld && canIdeNavigate ? "cursor-pointer" : ""}`}
              >
                {renderCodeContent(text, highlightedBelow?.[i], undefined, undefined, diagnosticsByLine?.get(lineNo))}
              </div>
            </div>
            {renderFoldPill(lineNo)}
            {peekState && peekState.line === lineNo && (
              <div className="px-3 py-1" data-testid="peek-definition-row">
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
          </div>
        );
      })}
    </div>
  );
}
