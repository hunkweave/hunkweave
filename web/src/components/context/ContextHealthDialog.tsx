import { useEffect, useState } from "react";
import { Markdown } from "../../lib/markdown";
import type { ContextSyncResponse, RepoContextHealth } from "../../types/api";
import { Dialog } from "../ui/Dialog";
import {
  IconAlertTriangle,
  IconBook,
  IconCheck,
  IconCopy,
  IconRefresh,
  IconSparkles,
  IconX,
} from "../ui/Icons";

export interface ContextHealthDialogProps {
  open: boolean;
  onClose: () => void;
  loadHealth: () => Promise<RepoContextHealth>;
  onSyncContext?: (targetFile: string) => Promise<ContextSyncResponse>;
}

export function ContextHealthDialog({
  open,
  onClose,
  loadHealth,
  onSyncContext,
}: ContextHealthDialogProps) {
  const [data, setData] = useState<RepoContextHealth | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [targetFile, setTargetFile] = useState("AGENTS.md");
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<ContextSyncResponse | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const fetchHealth = () => {
    setLoading(true);
    setError(null);
    loadHealth().then(
      (res) => {
        setData(res);
        const preferred = res.files.find((f) => f.kind === "ai_rules")?.rel_path;
        if (preferred) setTargetFile(preferred);
        setLoading(false);
      },
      (err) => {
        setError(err instanceof Error ? err.message : "Failed to scan repository context");
        setLoading(false);
      }
    );
  };

  useEffect(() => {
    if (open) {
      fetchHealth();
      setSyncResult(null);
      setSyncError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const handleSync = async () => {
    if (!onSyncContext) return;
    setSyncing(true);
    setSyncError(null);
    try {
      const res = await onSyncContext(targetFile);
      setSyncResult(res);
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : "Failed to draft context update");
    } finally {
      setSyncing(false);
    }
  };

  const handleCopy = async () => {
    if (!syncResult) return;
    try {
      await navigator.clipboard?.writeText(syncResult.suggested_markdown);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  const targetOptions = Array.from(
    new Set([
      "AGENTS.md",
      "CLAUDE.md",
      ...(data?.files.map((f) => f.rel_path) ?? []),
    ])
  );

  return (
    <Dialog
      open={open}
      label="Context Health & Sync"
      onClose={onClose}
      className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-card)] shadow-2xl"
    >
      <div className="flex items-center justify-between gap-3 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-5 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <IconBook className="h-4 w-4 shrink-0 text-[var(--hw-accent-text)]" />
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-slate-900">
              Context Health & Organizer{data ? ` · ${data.repo_name}` : ""}
            </h2>
            <p className="text-[11px] text-slate-500">
              Keep AI rules & architecture docs aligned with actual code as your app grows.
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            disabled={loading}
            onClick={fetchHealth}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 text-xs text-slate-700 hover:bg-[var(--hw-subtle)] disabled:opacity-50"
          >
            <IconRefresh className="h-3.5 w-3.5" />
            <span>Rescan</span>
          </button>
          <button
            type="button"
            aria-label="Close context health"
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-600 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
          >
            <IconX className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto bg-[var(--hw-canvas)] p-5">
        {loading && !data && (
          <div className="py-10 text-center text-xs text-slate-500">Scanning context files and module coverage…</div>
        )}
        {error && (
          <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
            {error}
          </div>
        )}

        {data && (
          <>
            <div className="grid grid-cols-3 gap-2.5">
              <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-3">
                <div className="font-mono text-lg font-bold text-emerald-900">{data.fresh_count}</div>
                <div className="text-[11px] font-medium text-emerald-800">Fresh docs</div>
              </div>
              <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3">
                <div className="font-mono text-lg font-bold text-amber-900">{data.stale_count}</div>
                <div className="text-[11px] font-medium text-amber-800">Stale (10+ commits)</div>
              </div>
              <div className="rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-3">
                <div className="font-mono text-lg font-bold text-slate-900">{data.missing_module_count}</div>
                <div className="text-[11px] font-medium text-slate-600">Modules lacking docs</div>
              </div>
            </div>

            <section className="space-y-2 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-3.5">
              <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Discovered Context Files ({data.files.length})
              </h3>
              {data.files.length === 0 ? (
                <p className="text-xs text-slate-500">
                  No `AGENTS.md`, `CLAUDE.md`, `README.md`, or `docs/*.md` files found yet.
                </p>
              ) : (
                <ul className="divide-y divide-[var(--hw-border)]">
                  {data.files.map((file) => (
                    <li key={file.rel_path} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-mono font-medium text-slate-900">
                          {file.rel_path}
                        </span>
                        <span className="rounded bg-[var(--hw-subtle)] px-1.5 py-0.5 text-[10px] font-medium uppercase text-slate-600">
                          {file.kind.replace("_", " ")}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 text-[11px]">
                        <span className="font-mono text-slate-500">
                          {file.commits_since_update === 0
                            ? "up to date"
                            : `${file.commits_since_update} commit${file.commits_since_update === 1 ? "" : "s"} behind`}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                            file.status === "stale"
                              ? "border-amber-200 bg-amber-50 text-amber-800"
                              : "border-emerald-200 bg-emerald-50 text-emerald-800"
                          }`}
                        >
                          {file.status === "stale" ? (
                            <IconAlertTriangle className="h-2.5 w-2.5" />
                          ) : (
                            <IconCheck className="h-2.5 w-2.5" />
                          )}
                          {file.status}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {data.modules.length > 0 && (
              <section className="space-y-2 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-3.5">
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Module Context Coverage
                </h3>
                <div className="flex flex-wrap gap-1.5">
                  {data.modules.map((mod) => (
                    <span
                      key={mod.module}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] ${
                        mod.has_context
                          ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                          : "border-dashed border-[var(--hw-border-strong)] bg-[var(--hw-subtle)] text-slate-600"
                      }`}
                    >
                      {mod.has_context ? (
                        <IconCheck className="h-3 w-3" />
                      ) : (
                        <IconAlertTriangle className="h-3 w-3 text-amber-600" />
                      )}
                      <span>{mod.module}</span>
                      {mod.recent_commits > 0 && (
                        <span className="text-[10px] opacity-75">({mod.recent_commits})</span>
                      )}
                    </span>
                  ))}
                </div>
              </section>
            )}
          </>
        )}

        {onSyncContext && (
          <section className="space-y-3 rounded-lg border border-[var(--hw-border)] border-l-2 border-l-[var(--hw-accent)] bg-[var(--hw-card)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                  <IconSparkles className="h-3.5 w-3.5 text-[var(--hw-accent-text)]" />
                  <span>Sync Context from This Review</span>
                </h3>
                <p className="mt-0.5 text-[11px] text-slate-500">
                  Draft a crisp patch for your AI rules file while this review is fresh.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <select
                  aria-label="Target context file"
                  value={targetFile}
                  onChange={(e) => setTargetFile(e.target.value)}
                  className="rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-2 py-1 font-mono text-[11px] text-slate-800"
                >
                  {targetOptions.map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={syncing}
                  onClick={() => void handleSync()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[var(--hw-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-50"
                >
                  <IconSparkles className="h-3.5 w-3.5" />
                  <span>{syncing ? "Drafting…" : "Draft update"}</span>
                </button>
              </div>
            </div>

            {syncError && (
              <div role="alert" className="rounded border border-rose-200 bg-rose-50 p-2 text-xs text-rose-800">
                {syncError}
              </div>
            )}

            {syncResult && (
              <div className="space-y-2 rounded-md border border-[var(--hw-border)] bg-[var(--hw-canvas)] p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-slate-600">
                    Suggested update for{" "}
                    <code className="rounded bg-[var(--hw-subtle)] px-1 font-mono">{syncResult.target_file}</code>{" "}
                    · {syncResult.used_ai ? "AI drafted" : "Offline summary draft"}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopy()}
                    className="inline-flex items-center gap-1 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-[var(--hw-subtle)]"
                  >
                    {copied ? <IconCheck className="h-3 w-3 text-emerald-600" /> : <IconCopy className="h-3 w-3" />}
                    <span>{copied ? "Copied" : "Copy Markdown"}</span>
                  </button>
                </div>
                <div className="max-h-72 overflow-y-auto text-xs text-slate-800">
                  <Markdown text={syncResult.suggested_markdown} />
                </div>
              </div>
            )}
          </section>
        )}
      </div>
    </Dialog>
  );
}
