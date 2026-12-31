import { useEffect, useMemo, useState } from "react";
import type { IndexSyncReport, RepoMap } from "../../types/api";
import { Badge, Button, Dialog, InlineAlert, LoadingState } from "../ui";
import { IconBook, IconFile, IconGitBranch, IconRefresh, IconX } from "../ui/Icons";

export interface CodebaseMapDialogProps {
  open: boolean;
  onClose: () => void;
  loadMap: () => Promise<RepoMap>;
  syncIndex?: () => Promise<IndexSyncReport>;
  title?: string;
}

const HEAT_STYLE: Record<string, { tone: "danger" | "warning" | "neutral"; label: string }> = {
  hot: { tone: "danger", label: "Hot" },
  warm: { tone: "warning", label: "Warm" },
  cool: { tone: "neutral", label: "Cool" },
};

export function CodebaseMapDialog({
  open,
  onClose,
  loadMap,
  syncIndex,
  title = "Living Codebase Map",
}: CodebaseMapDialogProps) {
  const [data, setData] = useState<RepoMap | null>(null);
  const [indexReport, setIndexReport] = useState<IndexSyncReport | null>(null);
  const [indexing, setIndexing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const fetchData = () => {
    setLoading(true);
    setError(null);
    loadMap().then(
      (res) => {
        setData(res);
        setSelectedId((prev) =>
          prev && res.modules.some((m) => m.id === prev) ? prev : res.modules[0]?.id ?? null
        );
        setLoading(false);
      },
      (err) => {
        setError(err instanceof Error ? err.message : "Failed to load codebase map");
        setLoading(false);
      }
    );
  };

  const runIndexSync = () => {
    if (!syncIndex) return;
    setIndexing(true);
    syncIndex().then(
      (rep) => {
        setIndexReport(rep);
        setIndexing(false);
      },
      () => {
        setIndexing(false);
      }
    );
  };

  useEffect(() => {
    if (open) {
      fetchData();
      if (syncIndex) runIndexSync();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const selectedModule = useMemo(
    () => data?.modules.find((m) => m.id === selectedId) ?? null,
    [data, selectedId]
  );

  const outgoing = useMemo(
    () => (data && selectedId ? data.edges.filter((e) => e.from_module === selectedId) : []),
    [data, selectedId]
  );

  const incoming = useMemo(
    () => (data && selectedId ? data.edges.filter((e) => e.to_module === selectedId) : []),
    [data, selectedId]
  );

  return (
    <Dialog
      open={open}
      label={title}
      onClose={onClose}
      className="flex max-h-[85vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-card)] shadow-2xl"
    >
      <div className="flex items-center justify-between gap-3 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-5 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <IconGitBranch className="h-4 w-4 shrink-0 text-[var(--hw-accent-text)]" />
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-slate-900">
              {title}
              {data ? ` · ${data.repo_name}` : ""}
            </h2>
            {data && (
              <p className="text-[11px] text-slate-500">
                {data.total_files} source file{data.total_files === 1 ? "" : "s"}
                {data.truncated ? " (sampled)" : ""} · {data.modules.length} modules ·{" "}
                {data.edges.length} cross-module dependencies
              </p>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {syncIndex && (
            <Button
              variant="secondary"
              size="xs"
              loading={indexing}
              onClick={runIndexSync}
              leadingIcon={<IconRefresh className="h-3.5 w-3.5" />}
            >
              Re-index
            </Button>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={fetchData}
            title="Refresh codebase map"
            className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 text-xs text-slate-700 hover:bg-[var(--hw-subtle)] disabled:opacity-50"
          >
            <IconRefresh className="h-3.5 w-3.5" />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            aria-label="Close codebase map"
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-600 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
          >
            <IconX className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
        <div className="min-h-0 flex-1 overflow-y-auto bg-[var(--hw-canvas)] p-4">
          {loading && !data && (
            <LoadingState label="Scanning modules and imports…" className="py-12" />
          )}
          {error && <InlineAlert tone="danger">{error}</InlineAlert>}
          {data && (
            <div className="space-y-3">
              {indexReport && (
                <div
                  data-testid="index-status-strip"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] px-3 py-2 text-[11px]"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="neutral" mono>
                      SQLite · {indexReport.total_files} files
                    </Badge>
                    <Badge tone="neutral" mono>
                      {indexReport.total_defs} defs · {indexReport.total_refs} refs
                    </Badge>
                    <Badge tone="success" mono>
                      {indexReport.reparsed_files} updated · {indexReport.cached_files} cached ·{" "}
                      {indexReport.elapsed_ms} ms
                    </Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {indexReport.languages.map((lang) => (
                      <Badge key={lang} tone="accent">
                        {lang}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2 text-[10px] text-[var(--hw-muted)]">
                <span className="font-semibold uppercase tracking-wide">Activity heat:</span>
                <Badge tone="danger">Hot (6+ recent touches)</Badge>
                <Badge tone="warning">Warm (2–5)</Badge>
                <Badge tone="neutral">Cool (0–1)</Badge>
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                {data.modules.map((mod) => {
                  const style = HEAT_STYLE[mod.heat] ?? HEAT_STYLE.cool;
                  const active = mod.id === selectedId;
                  const outCount = data.edges.filter((e) => e.from_module === mod.id).length;
                  const inCount = data.edges.filter((e) => e.to_module === mod.id).length;
                  return (
                    <button
                      key={mod.id}
                      type="button"
                      onClick={() => setSelectedId(mod.id)}
                      className={`flex flex-col gap-1.5 rounded-lg border p-3 text-left transition ${
                        active
                          ? "border-[var(--hw-accent)] bg-[var(--hw-card)] ring-1 ring-[var(--hw-accent)]"
                          : "border-[var(--hw-border)] bg-[var(--hw-card)] hover:border-[var(--hw-border-strong)]"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="truncate font-mono text-xs font-semibold text-[var(--hw-text)]">
                          {mod.label}
                        </span>
                        <Badge tone={style.tone} className="uppercase">
                          {style.label}
                        </Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px] text-[var(--hw-muted)]">
                        <span>{mod.file_count} files</span>
                        <span>{mod.recent_commits} churn</span>
                        {(outCount > 0 || inCount > 0) && (
                          <span className="font-mono tabular-nums text-[var(--hw-text-secondary)]">
                            {outCount} out · {inCount} in
                          </span>
                        )}
                      </div>
                      {mod.context_files.length > 0 && (
                        <div className="inline-flex items-center gap-1 text-[10px] font-medium text-[var(--hw-success-text)]">
                          <IconBook className="h-3 w-3" />
                          <span>Has context docs</span>
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {selectedModule && (
          <aside className="w-full shrink-0 overflow-y-auto border-t border-[var(--hw-border)] bg-[var(--hw-card)] p-4 md:w-80 md:border-l md:border-t-0">
            <h3 className="font-mono text-xs font-semibold text-slate-900">{selectedModule.label}</h3>
            <p className="mt-0.5 text-[11px] text-slate-500">
              {selectedModule.file_count} files · {selectedModule.recent_commits} touches in last 50 commits
            </p>

            {selectedModule.context_files.length > 0 && (
              <div className="mt-3">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                  Context files
                </div>
                <ul className="mt-1 space-y-1">
                  {selectedModule.context_files.map((cf) => (
                    <li
                      key={cf}
                      className="flex items-center gap-1.5 rounded border border-emerald-200 bg-emerald-50 px-2 py-1 font-mono text-[10px] text-emerald-800"
                    >
                      <IconBook className="h-3 w-3 shrink-0" />
                      <span className="truncate">{cf}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="mt-3">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Depends on ({outgoing.length})
              </div>
              {outgoing.length === 0 ? (
                <p className="mt-1 text-[11px] text-slate-400">No outgoing imports detected.</p>
              ) : (
                <ul className="mt-1 space-y-1">
                  {outgoing.map((edge) => (
                    <li key={`${edge.from_module}->${edge.to_module}`}>
                      <button
                        type="button"
                        onClick={() => setSelectedId(edge.to_module)}
                        className="flex w-full items-center justify-between rounded border border-[var(--hw-border)] bg-[var(--hw-canvas)] px-2 py-1 text-left font-mono text-[10px] text-[var(--hw-accent-text)] hover:bg-[var(--hw-accent-soft)]"
                      >
                        <span className="truncate">{edge.to_module}</span>
                        <span className="ml-2 shrink-0 text-slate-500">×{edge.weight}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="mt-3">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Used by ({incoming.length})
              </div>
              {incoming.length === 0 ? (
                <p className="mt-1 text-[11px] text-slate-400">No incoming dependents detected.</p>
              ) : (
                <ul className="mt-1 space-y-1">
                  {incoming.map((edge) => (
                    <li key={`${edge.from_module}->${edge.to_module}`}>
                      <button
                        type="button"
                        onClick={() => setSelectedId(edge.from_module)}
                        className="flex w-full items-center justify-between rounded border border-[var(--hw-border)] bg-[var(--hw-canvas)] px-2 py-1 text-left font-mono text-[10px] text-slate-700 hover:bg-[var(--hw-subtle)]"
                      >
                        <span className="truncate">{edge.from_module}</span>
                        <span className="ml-2 shrink-0 text-slate-500">×{edge.weight}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="mt-3">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Sample files
              </div>
              <ul className="mt-1 space-y-1">
                {selectedModule.sample_files.map((f) => (
                  <li key={f} className="flex items-center gap-1.5 font-mono text-[10px] text-slate-600">
                    <IconFile className="h-3 w-3 shrink-0 text-slate-400" />
                    <span className="truncate">{f}</span>
                  </li>
                ))}
              </ul>
            </div>
          </aside>
        )}
      </div>
    </Dialog>
  );
}
