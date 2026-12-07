import { parseHunkLines } from "../../lib/diff";
import type { FileEntry } from "../../types/api";
import type { PreviewFileItem } from "../../types/start";
import { Dialog } from "../ui/Dialog";

interface FileDiffModalProps {
  open: boolean;
  previewFile: PreviewFileItem | null;
  fileEntry: FileEntry | null;
  loading: boolean;
  error: string | null;
  multiRepo: boolean;
  onToggleExcluded: (file: PreviewFileItem) => void;
  onClose: () => void;
}

export function FileDiffModal({
  open,
  previewFile,
  fileEntry,
  loading,
  error,
  multiRepo,
  onToggleExcluded,
  onClose,
}: FileDiffModalProps) {
  const title = previewFile
    ? multiRepo
      ? `${previewFile.repo_id}: ${previewFile.rel_path}`
      : previewFile.rel_path
    : "File diff";

  return (
    <Dialog open={open} onClose={onClose} label={title}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <h2 id="ds-file-diff-title" className="truncate font-mono text-xs font-semibold text-slate-900" title={title}>
            {title}
          </h2>
          {previewFile && (
            <span className="shrink-0 font-mono text-[11px] tabular-nums">
              <span className="text-emerald-700">+{previewFile.added}</span>{" "}
              <span className="text-rose-700">−{previewFile.removed}</span>
            </span>
          )}
          {fileEntry && fileEntry.status !== "modified" && (
            <span className="shrink-0 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] uppercase text-slate-600">
              {fileEntry.status}
            </span>
          )}
          {previewFile?.noise !== "hand_written" && previewFile?.noise && (
            <span className="shrink-0 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] uppercase text-slate-600">
              {previewFile.noise.replace(/_/g, " ")}
            </span>
          )}
          {previewFile?.is_sensitive && (
            <span className="shrink-0 rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[10px] text-rose-700">
              sensitive
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {previewFile && (
            <button
              type="button"
              onClick={() => onToggleExcluded(previewFile)}
              className={`rounded border px-2.5 py-1 text-xs font-medium ${
                previewFile.excluded
                  ? "border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100"
                  : "border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
              }`}
            >
              {previewFile.excluded ? "Excluded (click to include)" : "Included (click to exclude)"}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close diff preview"
            className="rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700 hover:bg-slate-100"
          >
            Close
          </button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto bg-white p-4">
        {loading ? (
          <div className="text-xs text-slate-500">Loading file diff…</div>
        ) : error ? (
          <div role="alert" className="rounded border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
            {error}
          </div>
        ) : !fileEntry ? (
          <div className="text-xs text-slate-500">No diff content available.</div>
        ) : fileEntry.is_binary ? (
          <div className="rounded border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
            Binary file modified (+{fileEntry.added_lines} / −{fileEntry.removed_lines}).
          </div>
        ) : fileEntry.bulk_summary && fileEntry.hunks.every((h) => h.is_bulk_placeholder) ? (
          <div className="space-y-2 text-xs">
            <div className="rounded border border-slate-200 bg-slate-50 p-2.5 text-slate-700">
              {fileEntry.bulk_summary.summary_note}
            </div>
            {fileEntry.bulk_summary.head_preview.length > 0 && (
              <pre className="overflow-x-auto rounded border border-slate-200 bg-slate-50 p-2.5 font-mono text-[11px] leading-relaxed text-slate-800">
                {fileEntry.bulk_summary.head_preview.join("\n")}
              </pre>
            )}
          </div>
        ) : fileEntry.hunks.length === 0 ? (
          <div className="text-xs text-slate-500">No textual hunks changed (empty file, mode, or rename).</div>
        ) : (
          <div className="space-y-3">
            {fileEntry.hunks.map((hunk) => {
              const rows = parseHunkLines(hunk);
              return (
                <section key={hunk.id} className="overflow-hidden rounded border border-slate-200">
                  <header className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-3 py-1 font-mono text-[11px] text-slate-600">
                    <span className="truncate">{hunk.header}</span>
                    <span className="shrink-0 tabular-nums">
                      <span className="text-emerald-700">+{hunk.added_lines}</span>{" "}
                      <span className="text-rose-700">−{hunk.removed_lines}</span>
                    </span>
                  </header>
                  <div className="overflow-x-auto font-mono text-[11px] leading-5">
                    {rows.map((row, i) => {
                      const cls =
                        row.kind === "add"
                          ? "bg-emerald-50 text-emerald-950"
                          : row.kind === "del"
                          ? "bg-rose-50 text-rose-950"
                          : "bg-white text-slate-800";
                      const sign = row.kind === "add" ? "+" : row.kind === "del" ? "-" : " ";
                      return (
                        <div key={i} className={`flex ${cls}`}>
                          <span className="w-10 shrink-0 select-none border-r border-slate-200/70 px-1.5 text-right tabular-nums text-slate-400">
                            {row.oldLine ?? ""}
                          </span>
                          <span className="w-10 shrink-0 select-none border-r border-slate-200/70 px-1.5 text-right tabular-nums text-slate-400">
                            {row.newLine ?? ""}
                          </span>
                          <span className="w-4 shrink-0 select-none text-center text-slate-400">{sign}</span>
                          <span className="whitespace-pre pr-3">{row.text}</span>
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        )}
      </div>
    </Dialog>
  );
}
