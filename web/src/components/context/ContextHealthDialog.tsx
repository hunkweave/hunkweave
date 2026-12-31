import { useEffect, useState } from "react";
import { Markdown } from "../../lib/markdown";
import { copyTextToClipboard } from "../../lib/clipboard";
import type { ContextSyncResponse, DocDriftReport, RepoContextHealth } from "../../types/api";
import { Badge, Button, Dialog, InlineAlert, LoadingState, PanelHeader, Select } from "../ui";
import {
  IconAlertTriangle,
  IconBook,
  IconCheck,
  IconCopy,
  IconRefresh,
  IconX,
} from "../ui/Icons";

export interface ContextHealthDialogProps {
  open: boolean;
  onClose: () => void;
  loadHealth: () => Promise<RepoContextHealth>;
  loadDrift?: () => Promise<DocDriftReport>;
  onSyncContext?: (targetFile: string) => Promise<ContextSyncResponse>;
}

export function ContextHealthDialog({
  open,
  onClose,
  loadHealth,
  loadDrift,
  onSyncContext,
}: ContextHealthDialogProps) {
  const [data, setData] = useState<RepoContextHealth | null>(null);
  const [drift, setDrift] = useState<DocDriftReport | null>(null);
  const [driftLoading, setDriftLoading] = useState(false);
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
    if (loadDrift) {
      setDriftLoading(true);
      loadDrift().then(
        (res) => {
          setDrift(res);
          setDriftLoading(false);
        },
        () => {
          setDriftLoading(false);
        }
      );
    }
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
    const ok = await copyTextToClipboard(syncResult.suggested_markdown);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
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
      <PanelHeader
        icon={<IconBook className="h-4 w-4" />}
        title={`Context Health & Organizer${data ? ` · ${data.repo_name}` : ""}`}
        subtitle="Keep AI rules & architecture docs aligned with actual code as your app grows."
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              loading={loading}
              onClick={fetchHealth}
              leadingIcon={<IconRefresh className="h-3.5 w-3.5" />}
            >
              Rescan
            </Button>
            <Button
              variant="icon"
              size="sm"
              aria-label="Close context health"
              title="Close"
              shortcut="Esc"
              onClick={onClose}
            >
              <IconX className="h-4 w-4" />
            </Button>
          </>
        }
      />

      <div className="flex-1 space-y-4 overflow-y-auto bg-[var(--hw-canvas)] p-5">
        {loading && !data && (
          <LoadingState label="Scanning context files and module coverage…" className="py-10" />
        )}
        {error && <InlineAlert tone="danger">{error}</InlineAlert>}

        {data && (
          <>
            {drift ? (
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <div className="rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-3">
                  <div className="font-mono text-lg font-bold tabular-nums text-[var(--hw-text)]">
                    {drift.index_stats.total_files}
                  </div>
                  <div className="text-[11px] font-medium text-[var(--hw-muted)]">Files indexed (SQLite)</div>
                </div>
                <div className="rounded-lg border border-[var(--hw-success-border)] bg-[var(--hw-success-bg)] p-3">
                  <div className="font-mono text-lg font-bold tabular-nums text-[var(--hw-success-text)]">
                    {drift.verified_refs}
                  </div>
                  <div className="text-[11px] font-medium text-[var(--hw-success-text)]">Verified refs</div>
                </div>
                <div
                  className={`rounded-lg border p-3 ${
                    drift.findings.length > 0
                      ? "border-[var(--hw-warning-border)] bg-[var(--hw-warning-bg)]"
                      : "border-[var(--hw-success-border)] bg-[var(--hw-success-bg)]"
                  }`}
                >
                  <div
                    className={`font-mono text-lg font-bold tabular-nums ${
                      drift.findings.length > 0
                        ? "text-[var(--hw-warning-text)]"
                        : "text-[var(--hw-success-text)]"
                    }`}
                  >
                    {drift.findings.length}
                  </div>
                  <div
                    className={`text-[11px] font-medium ${
                      drift.findings.length > 0
                        ? "text-[var(--hw-warning-text)]"
                        : "text-[var(--hw-success-text)]"
                    }`}
                  >
                    Drifted refs
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--hw-success-border)] bg-[var(--hw-success-bg)] p-3">
                  <div className="font-mono text-lg font-bold tabular-nums text-[var(--hw-success-text)]">
                    {drift.llm_tokens_used} tok
                  </div>
                  <div className="text-[11px] font-medium text-[var(--hw-success-text)]">LLM tokens spent</div>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-3 gap-2.5">
                <div className="rounded-lg border border-[var(--hw-success-border)] bg-[var(--hw-success-bg)] p-3">
                  <div className="font-mono text-lg font-bold tabular-nums text-[var(--hw-success-text)]">{data.fresh_count}</div>
                  <div className="text-[11px] font-medium text-[var(--hw-success-text)]">Fresh docs</div>
                </div>
                <div className="rounded-lg border border-[var(--hw-warning-border)] bg-[var(--hw-warning-bg)] p-3">
                  <div className="font-mono text-lg font-bold tabular-nums text-[var(--hw-warning-text)]">{data.stale_count}</div>
                  <div className="text-[11px] font-medium text-[var(--hw-warning-text)]">Stale (10+ commits)</div>
                </div>
                <div className="rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-3">
                  <div className="font-mono text-lg font-bold tabular-nums text-[var(--hw-text)]">{data.missing_module_count}</div>
                  <div className="text-[11px] font-medium text-[var(--hw-muted)]">Modules lacking docs</div>
                </div>
              </div>
            )}

            {driftLoading && !drift && (
              <LoadingState label="Verifying doc references against SQLite symbol index (0 tokens)…" inline />
            )}

            {drift && (
              <section
                data-testid="doc-drift-section"
                className="space-y-2 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wide text-[var(--hw-muted)]">
                    Deterministic Doc Drift Check
                  </h3>
                  {data.config_file && (
                    <Badge tone="neutral" mono>
                      {data.config_file}
                    </Badge>
                  )}
                </div>
                {drift.findings.length === 0 ? (
                  <div className="rounded-md border border-[var(--hw-success-border)] bg-[var(--hw-success-bg)] px-3 py-2 text-xs text-[var(--hw-success-text)]">
                    All <strong>{drift.verified_refs}</strong> file &amp; symbol references verified across{" "}
                    {drift.checked_docs} doc{drift.checked_docs === 1 ? "" : "s"} —{" "}
                    <strong>0 LLM tokens needed</strong>.
                  </div>
                ) : (
                  <ul className="space-y-1.5">
                    {drift.findings.map((f, idx) => (
                      <li
                        key={`${f.doc_path}:${f.line}:${f.reference}:${idx}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--hw-border)] bg-[var(--hw-subtle)] px-2.5 py-2 text-xs"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono font-semibold text-[var(--hw-text)]">
                              {f.doc_path}:{f.line}
                            </span>
                            <Badge tone={f.kind === "missing_file" ? "danger" : "warning"}>
                              {f.kind === "missing_file" ? "Missing file" : "Missing symbol"}
                            </Badge>
                          </div>
                          <p className="text-[11.5px] text-[var(--hw-text-secondary)]">{f.detail}</p>
                        </div>
                        <Badge tone="neutral" mono>
                          0 tok AST check
                        </Badge>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}

            <section className="space-y-2 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-3.5">
              <h3 className="text-[11px] font-semibold uppercase tracking-wide text-[var(--hw-muted)]">
                Discovered Context Files ({data.files.length})
              </h3>
              {data.files.length === 0 ? (
                <p className="text-xs text-[var(--hw-muted)]">
                  No `AGENTS.md`, `CLAUDE.md`, `README.md`, or `docs/*.md` files found yet.
                </p>
              ) : (
                <ul className="divide-y divide-[var(--hw-border)]">
                  {data.files.map((file) => (
                    <li key={file.rel_path} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-mono font-medium text-[var(--hw-text)]">
                          {file.rel_path}
                        </span>
                        <Badge tone="neutral">{file.kind.replace("_", " ")}</Badge>
                      </div>
                      <div className="flex items-center gap-2 text-[11px]">
                        <span className="font-mono tabular-nums text-[var(--hw-muted)]">
                          {file.commits_since_update === 0
                            ? "up to date"
                            : `${file.commits_since_update} commit${file.commits_since_update === 1 ? "" : "s"} behind`}
                        </span>
                        <Badge tone={file.status === "stale" ? "warning" : "success"}>
                          {file.status === "stale" ? (
                            <IconAlertTriangle className="h-2.5 w-2.5" />
                          ) : (
                            <IconCheck className="h-2.5 w-2.5" />
                          )}
                          <span className="uppercase">{file.status}</span>
                        </Badge>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {data.modules.length > 0 && (
              <section className="space-y-2 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-3.5">
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-[var(--hw-muted)]">
                  Module Context Coverage
                </h3>
                <div className="flex flex-wrap gap-1.5">
                  {data.modules.map((mod) => (
                    <span
                      key={mod.module}
                      className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 font-mono text-[11px] ${
                        mod.has_context
                          ? "border-[var(--hw-success-border)] bg-[var(--hw-success-bg)] text-[var(--hw-success-text)]"
                          : "border-dashed border-[var(--hw-border-strong)] bg-[var(--hw-subtle)] text-[var(--hw-text-secondary)]"
                      }`}
                    >
                      {mod.has_context ? (
                        <IconCheck className="h-3 w-3" />
                      ) : (
                        <IconAlertTriangle className="h-3 w-3 text-[var(--hw-warning-text)]" />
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
          <section className="space-y-3 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="flex items-center gap-1.5 text-xs font-semibold text-[var(--hw-text)]">
                  <IconBook className="h-3.5 w-3.5 text-[var(--hw-accent-text)]" />
                  <span>Sync Context from This Review</span>
                </h3>
                <p className="mt-0.5 text-[11px] text-[var(--hw-muted)]">
                  Draft a crisp patch for your AI rules file while this review is fresh.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Select
                  size="sm"
                  ariaLabel="Target context file"
                  value={targetFile}
                  onChange={setTargetFile}
                  className="font-mono"
                  options={targetOptions.map((opt) => ({ value: opt, label: opt }))}
                />
                <Button
                  variant="primary"
                  size="sm"
                  loading={syncing}
                  onClick={() => void handleSync()}
                  leadingIcon={<IconRefresh className="h-3.5 w-3.5" />}
                >
                  {syncing ? "Drafting…" : "Draft update"}
                </Button>
              </div>
            </div>

            {syncError && <InlineAlert tone="danger">{syncError}</InlineAlert>}

            {syncResult && (
              <div className="space-y-2 rounded-md border border-[var(--hw-border)] bg-[var(--hw-canvas)] p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-[var(--hw-text-secondary)]">
                    Suggested update for{" "}
                    <code className="rounded bg-[var(--hw-subtle)] px-1 font-mono">{syncResult.target_file}</code>{" "}
                    · {syncResult.used_ai ? "AI drafted" : "Offline summary draft"}
                  </span>
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => void handleCopy()}
                    leadingIcon={
                      copied ? (
                        <IconCheck className="h-3 w-3 text-[var(--hw-success-text)]" />
                      ) : (
                        <IconCopy className="h-3 w-3" />
                      )
                    }
                  >
                    {copied ? "Copied" : "Copy Markdown"}
                  </Button>
                </div>
                <div className="max-h-72 overflow-y-auto text-xs text-[var(--hw-text)]">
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
