import { useEffect, useMemo, useState } from "react";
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
          const isAdd = row.kind === "add";
          return (
            <div
              key={`3w-m-${idx}`}
              data-line={row.newLine ?? undefined}
              className={`flex min-h-[20px] ${isAdd ? "bg-emerald-50/90" : ""}`}
            >
              <span
                className={`w-10 shrink-0 select-none border-r border-slate-200 px-1.5 text-right ${
                  isAdd ? "bg-emerald-100/60 text-emerald-700" : "text-slate-400"
                }`}
              >
                {row.newLine ?? ""}
              </span>
              <div className="min-w-0 flex-1 whitespace-pre-wrap px-2 text-slate-900 [overflow-wrap:anywhere]">
                {renderCodeContent(
                  row.text,
                  highlightedRows?.[rowIndex],
                  intralinePairs.get(rowIndex),
                  "rounded-xs bg-emerald-200/80 text-inherit"
                )}
              </div>
            </div>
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
