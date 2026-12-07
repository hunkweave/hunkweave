import { Markdown } from "../../lib/markdown";
import type { AiUsage } from "../../types/api";
import { ElapsedTimer, TokenUsageBadge } from "../analysis/AnalysisProgressTree";

export interface FileSummaryState {
  loading: boolean;
  summary?: string;
  status?: string;
  cached?: boolean;
  usage?: AiUsage | null;
  error?: string;
}

export interface FileSummaryDrawerProps {
  open: boolean;
  repoId: string | null;
  filePath: string | null;
  state: FileSummaryState | null;
  startedAt?: number | null;
  onRegenerate: () => void;
  onClose: () => void;
}

/** Right-side slide-over drawer displaying an on-demand Markdown summary for one changed file. */
export function FileSummaryDrawer({
  open,
  repoId,
  filePath,
  state,
  startedAt = null,
  onRegenerate,
  onClose,
}: FileSummaryDrawerProps) {
  if (!open || !filePath) {
    return null;
  }

  const loading = Boolean(state?.loading);

  return (
    <aside
      data-testid="file-summary-drawer"
      aria-label="File Summary"
      className="fixed inset-y-0 right-0 z-40 flex w-full max-w-xl flex-col border-l border-slate-200 bg-white shadow-2xl"
    >
      <div className="flex items-center justify-between gap-3 border-b border-slate-200 bg-slate-50 px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-900">File Summary</h2>
            {state?.cached && (
              <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800">
                Cached
              </span>
            )}
          </div>
          <p className="mt-0.5 truncate font-mono text-xs text-slate-500">
            {repoId ? `${repoId}:${filePath}` : filePath}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            disabled={loading}
            onClick={onRegenerate}
            className="rounded bg-sky-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
          >
            {loading ? "Summarizing…" : "Regenerate"}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-100"
          >
            Close
          </button>
        </div>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto bg-slate-50/50 p-4">
        {loading && (
          <div
            role="status"
            className="flex items-center justify-between gap-2 rounded-md border border-sky-200 bg-sky-50 p-3 text-xs text-sky-900"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span aria-hidden="true" className="inline-block h-2 w-2 shrink-0 animate-pulse rounded-full bg-sky-600" />
              <span className="truncate">{state?.status ?? "Summarizing file changes…"}</span>
            </div>
            {startedAt !== null && <ElapsedTimer startedAt={startedAt} running={loading} />}
          </div>
        )}

        {!loading && state?.error && (
          <div role="alert" className="rounded-md border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
            {state.error}
          </div>
        )}

        {!state?.error && state?.summary && (
          <section className="space-y-3 rounded-md border border-slate-200 bg-white p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Overview
              </span>
              {loading && (
                <span className="text-[11px] font-medium text-sky-700">Streaming…</span>
              )}
            </div>
            <div className="text-sm text-slate-800">
              <Markdown text={state.summary} />
            </div>
            {!loading && state.usage && (
              <div className="flex justify-end border-t border-slate-100 pt-2">
                <TokenUsageBadge
                  testId="file-summary-token-usage"
                  usage={{
                    inputTokens: state.usage.input_tokens ?? 0,
                    outputTokens: state.usage.output_tokens ?? 0,
                    promptBytes: state.usage.prompt_bytes,
                  }}
                />
              </div>
            )}
          </section>
        )}
      </div>
    </aside>
  );
}
