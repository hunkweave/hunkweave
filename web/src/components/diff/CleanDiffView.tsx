import { useMemo, useState } from "react";
import type { HighlighterCore } from "shiki/core";
import { buildCleanReadingModel, type DiffLineRow, type WordSegment } from "../../lib/diff";
import { highlightLinesSync, type HighlightedToken } from "../../lib/shiki";
import { useTheme } from "../../lib/theme";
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
}: CleanDiffViewProps) {
  const { resolved: theme } = useTheme();
  const items = useMemo(() => buildCleanReadingModel(rows), [rows]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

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
        return (
          <div key={`ca-${lineNo}`} data-line={lineNo} className="flex min-h-[20px] bg-slate-50/40 text-slate-600">
            <span className="w-12 shrink-0 select-none border-r border-slate-200 px-2 text-right text-slate-400">
              {lineNo}
            </span>
            <span className="w-1 shrink-0" />
            <div className="min-w-0 flex-1 whitespace-pre px-3 text-slate-700">
              {renderPlainTokens(text, highlightedAbove?.[i])}
            </div>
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
            <div data-line={item.row.newLine ?? undefined} className={`flex min-h-[20px] items-start ${rowBg}`}>
              <span className="w-12 shrink-0 select-none border-r border-slate-200 px-2 text-right text-slate-400">
                {item.row.newLine ?? ""}
              </span>
              <span className={`w-1 shrink-0 self-stretch ${gutterBar}`} />
              <div className="min-w-0 flex-1 whitespace-pre px-3 text-slate-900">
                {renderCodeContent(
                  item.row.text,
                  highlightedRows?.[item.rowIndex],
                  intralinePairs.get(item.rowIndex),
                  "rounded-xs bg-amber-200/70 text-inherit"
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
          </div>
        );
      })}

      {below.map((text, i) => {
        const lineNo = newLast + 1 + i;
        return (
          <div key={`cb-${lineNo}`} data-line={lineNo} className="flex min-h-[20px] bg-slate-50/40 text-slate-600">
            <span className="w-12 shrink-0 select-none border-r border-slate-200 px-2 text-right text-slate-400">
              {lineNo}
            </span>
            <span className="w-1 shrink-0" />
            <div className="min-w-0 flex-1 whitespace-pre px-3 text-slate-700">
              {renderPlainTokens(text, highlightedBelow?.[i])}
            </div>
          </div>
        );
      })}
    </div>
  );
}
