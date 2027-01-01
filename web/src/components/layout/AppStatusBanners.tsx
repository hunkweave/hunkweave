import { useEffect, useState } from "react";
import { REVIEW_NOT_OPEN } from "../../lib/api";
import { parseCliAuthError } from "../../lib/authError";
import { copyTextToClipboard } from "../../lib/clipboard";
import type { ReviewPlan } from "../../types/api";
import {
  AnalysisProgressTree,
  ElapsedTimer,
  TokenUsageBadge,
  type AnalysisWorkflowState,
} from "../analysis/AnalysisProgressTree";
import type { SessionDeltaSummary } from "../../lib/versionDiff";
import { Button, HairlineProgress, Spinner } from "../ui";
import { IconCheck, IconChevronDown, IconChevronRight, IconX } from "../ui/Icons";

export interface AppStatusBannersProps {
  closedByServer: boolean;
  onReopen: () => void;
  analysisRunning: boolean;
  progressText: string | null;
  workflow: AnalysisWorkflowState | null;
  workflowExpanded: boolean;
  onToggleWorkflowExpanded: () => void;
  analysisError: string | null;
  onDismissAnalysisError: () => void;
  plan: ReviewPlan | null;
  actionError: string | null;
  onDismissActionError: () => void;
  runDisabled: boolean;
  retryLabel: string;
  runInitialLabel: string;
  onRerun: () => void;
  onOpenSettings?: () => void;
  unresolvedChangedNotesCount: number;
  onOpenNotes: () => void;
  workingTreeChanged?: boolean;
  refreshing?: boolean;
  onRefresh?: () => void;
  unresolvedNotesCount?: number;
  verifyingFixes?: boolean;
  onVerifyFixes?: () => void;
  refreshDelta?: SessionDeltaSummary | null;
  onDismissRefreshDelta?: () => void;
  ideIndexing?: boolean;
  ideName?: "jetbrains" | "vscode" | "none";
}

/** Status/error banners for live analysis progress, errors, missing plans, changed notes, and file watcher updates. */
export function AppStatusBanners({
  closedByServer,
  onReopen,
  analysisRunning,
  progressText,
  workflow,
  workflowExpanded,
  onToggleWorkflowExpanded,
  analysisError,
  onDismissAnalysisError,
  plan,
  actionError,
  onDismissActionError,
  runDisabled,
  retryLabel,
  runInitialLabel,
  onRerun,
  onOpenSettings,
  unresolvedChangedNotesCount,
  onOpenNotes,
  workingTreeChanged = false,
  refreshing = false,
  onRefresh,
  unresolvedNotesCount = 0,
  verifyingFixes = false,
  onVerifyFixes,
  refreshDelta = null,
  onDismissRefreshDelta,
  ideIndexing = false,
  ideName = "none",
}: AppStatusBannersProps) {
  const [copiedCommand, setCopiedCommand] = useState<string | null>(null);
  const [ideIndexingDismissed, setIdeIndexingDismissed] = useState(false);
  useEffect(() => {
    if (!ideIndexing) setIdeIndexingDismissed(false);
  }, [ideIndexing]);
  const showIdeIndexing = Boolean(ideIndexing && !ideIndexingDismissed);
  const ideLabel = ideName === "jetbrains" ? "IntelliJ" : ideName === "vscode" ? "VS Code" : "IDE";
  const analysisAuthError = parseCliAuthError(analysisError);
  const actionAuthError = parseCliAuthError(actionError);

  const copyCommand = async (cmd: string) => {
    const ok = await copyTextToClipboard(cmd);
    if (!ok) return;
    setCopiedCommand(cmd);
    window.setTimeout(() => {
      setCopiedCommand((prev) => (prev === cmd ? null : prev));
    }, 2000);
  };

  const showBannerStrip =
    closedByServer ||
    showIdeIndexing ||
    workingTreeChanged ||
    Boolean(refreshDelta) ||
    analysisRunning ||
    analysisError ||
    actionError ||
    !plan;

  return (
    <>
      {showBannerStrip && (
        <div className="shrink-0 border-b border-[var(--hw-border)] text-xs">
          {showIdeIndexing && (
            <div
              role="status"
              data-testid="ide-indexing-banner"
              className="relative overflow-hidden border-b border-[var(--hw-border)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
            >
              <HairlineProgress />
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-1.5">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <Spinner size="xs" className="text-[var(--hw-accent-text)]" />
                  <span className="font-medium">{ideLabel} is indexing this project</span>
                  <span className="text-[var(--hw-text-secondary)]">
                    — hover docs, Peek Def, and live diagnostics activate automatically when ready.
                  </span>
                </div>
                <Button
                  variant="icon"
                  size="xs"
                  aria-label="Dismiss IDE indexing status"
                  title="Dismiss"
                  onClick={() => setIdeIndexingDismissed(true)}
                >
                  <IconX className="h-3 w-3" />
                </Button>
              </div>
            </div>
          )}
          {closedByServer && (
            <div role="alert" className="flex items-center gap-3 bg-amber-50 px-4 py-1.5 text-amber-900">
              <span className="min-w-0 flex-1">This review was closed to save memory.</span>
              <button
                type="button"
                onClick={onReopen}
                className="rounded border border-amber-300 bg-white px-2 py-0.5 hover:bg-amber-100"
              >
                Reopen
              </button>
            </div>
          )}
          {workingTreeChanged && onRefresh && (
            <div
              role="status"
              data-testid="working-tree-changed-banner"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hw-warning-border)] bg-[var(--hw-warning-bg)] px-4 py-1.5 text-[var(--hw-warning-text)]"
            >
              <span className="min-w-0 flex-1">
                <strong>Working tree changed on disk</strong>
                {unresolvedNotesCount > 0
                  ? ` — ${unresolvedNotesCount} unresolved note${unresolvedNotesCount === 1 ? "" : "s"}. Create a verification version to keep comparison history, or refresh in place.`
                  : " since this diff was collected."}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                {onVerifyFixes && unresolvedNotesCount > 0 && (
                  <Button
                    variant="primary"
                    size="xs"
                    loading={verifyingFixes}
                    disabled={refreshing}
                    onClick={onVerifyFixes}
                  >
                    {verifyingFixes ? "Creating v2…" : "Verify fixes (New version)"}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="xs"
                  loading={refreshing}
                  disabled={verifyingFixes}
                  onClick={onRefresh}
                >
                  {refreshing ? "Refreshing…" : "Refresh diff"}
                </Button>
              </div>
            </div>
          )}
          {!workingTreeChanged && refreshDelta && (
            <div
              role="status"
              data-testid="refresh-delta-banner"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hw-success-border)] bg-[var(--hw-success-bg)] px-4 py-1.5 text-[var(--hw-success-text)]"
            >
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                <strong>Refreshed diff:</strong>
                {refreshDelta.changedFiles === 0 ? (
                  <span>No code changes detected since previous snapshot.</span>
                ) : (
                  <span className="font-mono tabular-nums">
                    {refreshDelta.changedFiles} file{refreshDelta.changedFiles === 1 ? "" : "s"} ·{" "}
                    {refreshDelta.modifiedHunks} modified, {refreshDelta.addedHunks} added,{" "}
                    {refreshDelta.removedHunks} removed hunk
                    {refreshDelta.modifiedHunks + refreshDelta.addedHunks + refreshDelta.removedHunks === 1
                      ? ""
                      : "s"}
                    {refreshDelta.impactedNotesCount > 0
                      ? ` · ${refreshDelta.impactedNotesCount} note${refreshDelta.impactedNotesCount === 1 ? "" : "s"} impacted`
                      : ""}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {refreshDelta.impactedNotesCount > 0 && (
                  <Button variant="secondary" size="xs" onClick={onOpenNotes}>
                    Review notes
                  </Button>
                )}
                {onDismissRefreshDelta && (
                  <Button
                    variant="icon"
                    size="xs"
                    aria-label="Dismiss refresh summary"
                    title="Dismiss"
                    onClick={onDismissRefreshDelta}
                  >
                    <IconX className="h-3 w-3" />
                  </Button>
                )}
              </div>
            </div>
          )}
          {analysisRunning && (
            <div className="relative overflow-hidden bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]">
              <HairlineProgress />
              <div className="px-4 py-2">
                <div role="status" className="relative flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={onToggleWorkflowExpanded}
                    aria-expanded={workflowExpanded}
                    aria-label={workflowExpanded ? "Collapse workflow steps" : "Expand workflow steps"}
                    title="Show/hide workflow step tree"
                    className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--hw-accent-text)] hover:bg-[var(--hw-accent-soft)]"
                  >
                    {workflowExpanded ? (
                      <IconChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <IconChevronRight className="h-3.5 w-3.5" />
                    )}
                  </button>
                  <Spinner size="xs" className="text-[var(--hw-accent-text)]" />
                  <span className="min-w-0 truncate font-medium">{progressText ?? "Starting story analysis…"}</span>
                  {workflow && <TokenUsageBadge usage={workflow.usage} />}
                  <ElapsedTimer startedAt={workflow?.startedAt ?? null} running={analysisRunning} />
                  <span className="text-[var(--hw-text-secondary)]">— the full diff is ready to read below while chapters are written.</span>
                </div>
                {workflowExpanded && workflow && (
                  <div className="mt-2">
                    <AnalysisProgressTree workflow={workflow} />
                  </div>
                )}
              </div>
            </div>
          )}
          {analysisError && !analysisRunning && (
            <div
              role="alert"
              className={`flex flex-wrap items-center gap-3 px-4 py-1.5 ${
                analysisAuthError
                  ? "bg-amber-50 text-amber-950"
                  : "bg-rose-50 text-rose-900"
              }`}
            >
              <span className="min-w-0 flex-1">
                {analysisAuthError ? analysisError : `Story analysis failed: ${analysisError}`}
                {!plan && !analysisAuthError && " — showing all changes without chapters."}
              </span>
              {analysisAuthError && (
                <button
                  type="button"
                  onClick={() => void copyCommand(analysisAuthError.loginCommand)}
                  className="rounded border border-amber-300 bg-white px-2 py-0.5 font-mono text-amber-900 hover:bg-amber-100"
                >
                  {copiedCommand === analysisAuthError.loginCommand
                    ? (
                      <span className="inline-flex items-center gap-1">
                        <span>Copied</span>
                        <IconCheck className="h-3 w-3" />
                      </span>
                    )
                    : `Copy \`${analysisAuthError.loginCommand}\``}
                </button>
              )}
              {analysisAuthError && onOpenSettings && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="rounded border border-amber-300 bg-white px-2 py-0.5 text-amber-900 hover:bg-amber-100"
                >
                  Switch provider
                </button>
              )}
              <button
                type="button"
                onClick={onRerun}
                disabled={runDisabled}
                className={`rounded border bg-white px-2 py-0.5 disabled:opacity-50 ${
                  analysisAuthError
                    ? "border-amber-300 text-amber-900 hover:bg-amber-100"
                    : "border-rose-300 text-rose-800 hover:bg-rose-100"
                }`}
              >
                {retryLabel}
              </button>
              <button
                type="button"
                onClick={onDismissAnalysisError}
                className={analysisAuthError ? "text-amber-800 hover:underline" : "text-rose-700 hover:underline"}
              >
                Dismiss
              </button>
            </div>
          )}
          {!plan && !analysisRunning && !analysisError && (
            <div role="status" className="flex flex-wrap items-center gap-3 bg-slate-100 px-4 py-1.5 text-slate-700">
              <span className="min-w-0 flex-1">
                No story yet — the diff changed or no analysis has run. Showing all changes.
              </span>
              <button
                type="button"
                onClick={onRerun}
                disabled={runDisabled}
                className="rounded border border-slate-300 bg-white px-2 py-0.5 text-slate-800 hover:bg-slate-50 disabled:opacity-50"
              >
                {runInitialLabel}
              </button>
            </div>
          )}
          {actionError && !(closedByServer && actionError === REVIEW_NOT_OPEN) && (
            <div
              role="alert"
              className={`flex flex-wrap items-center gap-3 px-4 py-1.5 ${
                actionAuthError
                  ? "bg-amber-50 text-amber-950"
                  : "bg-rose-50 text-rose-900"
              }`}
            >
              <span className="min-w-0 flex-1">{actionError}</span>
              {actionAuthError && (
                <button
                  type="button"
                  onClick={() => void copyCommand(actionAuthError.loginCommand)}
                  className="rounded border border-amber-300 bg-white px-2 py-0.5 font-mono text-amber-900 hover:bg-amber-100"
                >
                  {copiedCommand === actionAuthError.loginCommand
                    ? (
                      <span className="inline-flex items-center gap-1">
                        <span>Copied</span>
                        <IconCheck className="h-3 w-3" />
                      </span>
                    )
                    : `Copy \`${actionAuthError.loginCommand}\``}
                </button>
              )}
              <button
                type="button"
                onClick={onDismissActionError}
                className={actionAuthError ? "text-amber-800 hover:underline" : "text-rose-700 hover:underline"}
              >
                Dismiss
              </button>
            </div>
          )}
        </div>
      )}

      {unresolvedChangedNotesCount > 0 && (
        <button
          type="button"
          onClick={onOpenNotes}
          className="border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-left text-xs text-amber-900 hover:bg-amber-100/70"
        >
          <span className="font-semibold">
            {unresolvedChangedNotesCount} note{unresolvedChangedNotesCount === 1 ? "" : "s"} to verify
          </span>{" "}
          — the code they were attached to changed since your last run. Check the fix and resolve them →
        </button>
      )}
    </>
  );
}
