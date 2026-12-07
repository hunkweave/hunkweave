import type { FileEntry } from "../../types/api";
import { foldedSummaryLabel } from "./diffCodeRender";

export const RAW_DIFF_PAGE = 2000;

interface HunkFoldedBodyProps {
  file: FileEntry;
  fullDiff: string[] | null;
  fullDiffShown: number;
  fullDiffLoading: boolean;
  onLoadFullDiff: () => void;
  onCollapseFullDiff: () => void;
  onShowMoreDiff: () => void;
}

export function HunkFoldedBody({
  file,
  fullDiff,
  fullDiffShown,
  fullDiffLoading,
  onLoadFullDiff,
  onCollapseFullDiff,
  onShowMoreDiff,
}: HunkFoldedBodyProps) {
  if (fullDiff !== null) {
    return (
      <div>
        <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-3 py-1 text-xs text-slate-600">
          <span>Full raw diff ({fullDiff.length.toLocaleString()} lines)</span>
          <button type="button" onClick={onCollapseFullDiff} className="text-slate-700 hover:underline">
            Collapse
          </button>
        </div>
        <pre className="max-h-[32rem] overflow-auto bg-white p-3 font-mono text-xs text-slate-800">
          {fullDiff.length === 0
            ? "(empty diff)"
            : fullDiff.slice(0, fullDiffShown).map((line, idx) => (
                <div
                  key={idx}
                  className={
                    line.startsWith("+")
                      ? "bg-emerald-50 text-emerald-950"
                      : line.startsWith("-")
                      ? "bg-rose-50 text-rose-950"
                      : undefined
                  }
                >
                  {line || " "}
                </div>
              ))}
        </pre>
        {fullDiff.length > fullDiffShown && (
          <button
            type="button"
            onClick={onShowMoreDiff}
            className="block w-full border-t border-slate-200 bg-slate-50 px-3 py-1 text-left text-[11px] text-slate-700 hover:bg-slate-100"
          >
            Showing {fullDiffShown.toLocaleString()} of {fullDiff.length.toLocaleString()} lines — show more
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-xs font-semibold text-amber-800">{foldedSummaryLabel(file)}</div>
          <p className="mt-0.5 text-xs text-slate-700">
            {file.bulk_summary?.summary_note ??
              `Folded ${file.added_lines} added / ${file.removed_lines} removed lines.`}
          </p>
        </div>
        {!file.is_binary && (
          <button
            type="button"
            onClick={onLoadFullDiff}
            disabled={fullDiffLoading}
            className="rounded border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50"
          >
            {fullDiffLoading ? "Loading raw diff…" : "Load full raw diff"}
          </button>
        )}
      </div>

      {file.bulk_summary && (
        <div className="mt-2 space-y-2 font-mono text-xs text-slate-700">
          {file.bulk_summary.detected_statements_or_keys.length > 0 && (
            <div>
              <span className="font-sans text-slate-500">Detected: </span>
              {file.bulk_summary.detected_statements_or_keys.slice(0, 12).join(", ")}
            </div>
          )}
          {file.bulk_summary.head_preview.length > 0 && (
            <pre className="overflow-x-auto rounded border border-slate-200 bg-slate-50 p-2 text-[11px] text-slate-800">
              {file.bulk_summary.head_preview.join("\n")}
            </pre>
          )}
          {file.bulk_summary.tail_preview.length > 0 && (
            <>
              {file.bulk_summary.head_preview.length > 0 && (
                <div className="text-center text-[11px] text-slate-400">⋯</div>
              )}
              <pre className="overflow-x-auto rounded border border-slate-200 bg-slate-50 p-2 text-[11px] text-slate-800">
                {file.bulk_summary.tail_preview.join("\n")}
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}
