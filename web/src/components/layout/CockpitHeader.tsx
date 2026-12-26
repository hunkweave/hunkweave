import logoUrl from "../../assets/logo.png?inline";
import type { ReviewVersionLink, SessionResponse } from "../../types/api";
import type { DiffViewMode } from "../diff/HunkViewer";
import {
  IconCheck,
  IconColumns,
  IconFilter,
  IconGitBranch,
  IconNotes,
  IconReading,
  IconRefresh,
  IconRibbon,
  IconSidebar,
  IconSliders,
  IconSplit,
  IconThreeWay,
  IconUnified,
  IconX,
} from "../ui/Icons";

export interface CockpitHeaderProps {
  title: string;
  repos: SessionResponse["ledger"]["repos"];
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  hasSystemMap?: boolean;
  systemMapOpen?: boolean;
  onToggleSystemMap?: () => void;
  reviewedHunkCount: number;
  totalHunkCount: number;
  foldedFiles: number;
  progressPct: number;
  allDone: boolean;
  viewMode: DiffViewMode;
  onSelectViewMode: (mode: DiffViewMode) => void;
  diffSurface?: "web" | "native";
  hasActiveFilterOrPreview?: boolean;
  hideReviewed?: boolean;
  onClearHideReviewed?: () => void;
  ignoreWhitespace?: boolean;
  onClearIgnoreWhitespace?: () => void;
  markdownPreview?: boolean;
  onClearMarkdownPreview?: () => void;
  analysisRunning: boolean;
  analysisError: string | null;
  analysisChip: string;
  refreshing: boolean;
  onRefresh: () => void;
  unresolvedCount: number;
  onOpenNotes: () => void;
  fileFilterCountLabel?: string;
  onOpenFileFilters?: () => void;
  aiDockOpen?: boolean;
  onToggleAiDock?: () => void;
  onOpenCodebaseMap?: () => void;
  onOpenContextHealth?: () => void;
  onOpenHelp: () => void;
  onOpenSettings: () => void;
  onOpenCommandPalette?: () => void;
  focusMode?: boolean;
  remainingUnreviewedFiles?: number;
  hasStartedReview?: boolean;
  onStartOrContinueFocus?: () => void;
  onPauseFocus?: () => void;
  onNavigateHome?: () => void;
  verificationParent?: ReviewVersionLink | null;
  verificationVersions?: ReviewVersionLink[];
  onNavigateReview?: (reviewId: string) => void;
  onCompareVersion?: (reviewId: string) => void;
}

/** Compact single-row navigation bar, coverage progress, diff layout toggles, map toggle, and settings drawer trigger. */
export function CockpitHeader({
  title,
  repos,
  sidebarOpen,
  onToggleSidebar,
  hasSystemMap = false,
  systemMapOpen = false,
  onToggleSystemMap,
  reviewedHunkCount,
  totalHunkCount,
  foldedFiles,
  progressPct,
  allDone,
  viewMode,
  onSelectViewMode,
  diffSurface = "web",
  hasActiveFilterOrPreview = false,
  hideReviewed = false,
  onClearHideReviewed,
  ignoreWhitespace = false,
  onClearIgnoreWhitespace,
  markdownPreview = false,
  onClearMarkdownPreview,
  analysisRunning,
  analysisError,
  analysisChip,
  refreshing,
  onRefresh,
  unresolvedCount,
  onOpenNotes,
  fileFilterCountLabel,
  onOpenFileFilters,
  aiDockOpen = false,
  onToggleAiDock,
  onOpenSettings,
  onOpenCommandPalette,
  focusMode = false,
  remainingUnreviewedFiles = 0,
  hasStartedReview = false,
  onStartOrContinueFocus,
  onPauseFocus,
  onNavigateHome,
  verificationParent,
  verificationVersions = [],
  onNavigateReview,
  onCompareVersion,
}: CockpitHeaderProps) {
  const navigateReview = (reviewId: string) => {
    if (onNavigateReview) onNavigateReview(reviewId);
    else window.location.assign(`/r/${encodeURIComponent(reviewId)}`);
  };
  return (
    <header className="flex flex-nowrap items-center justify-between gap-2 overflow-x-auto border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-2.5 py-1 shadow-2xs">
      <div className="flex min-w-0 items-center gap-1.5">
        <a
          href="/"
          onClick={
            onNavigateHome
              ? (e) => {
                  e.preventDefault();
                  onNavigateHome();
                }
              : undefined
          }
          aria-label="New review"
          title="hunkweave — Start Screen / New review"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-slate-200 bg-slate-50 transition hover:bg-slate-100"
        >
          <img src={logoUrl} alt="hunkweave" className="h-5 w-5 rounded-sm" />
        </a>

        <button
          type="button"
          onClick={onToggleSidebar}
          aria-expanded={sidebarOpen}
          aria-label="Toggle navigation sidebar"
          title={sidebarOpen ? "Hide sidebar (b)" : "Show sidebar (b)"}
          className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border transition ${
            sidebarOpen
              ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
              : "border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 hover:bg-[var(--hw-subtle)]"
          }`}
        >
          <IconSidebar className="h-3.5 w-3.5" />
        </button>

        {hasSystemMap && onToggleSystemMap && (
          <button
            type="button"
            onClick={onToggleSystemMap}
            aria-pressed={systemMapOpen}
            aria-label="Toggle system map"
            title={systemMapOpen ? "Hide system map (m)" : "Show system map (m)"}
            className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border transition ${
              systemMapOpen
                ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
                : "border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 hover:bg-[var(--hw-subtle)]"
            }`}
          >
            <IconGitBranch className="h-3.5 w-3.5" />
          </button>
        )}

        <span className="min-w-0 max-w-[16rem] truncate font-mono text-xs text-slate-600" title={title}>
          {repos.map((r, idx) => (
            <span key={r.repo_id} title={r.root}>
              {idx > 0 && <span className="text-slate-400"> · </span>}
              <span className="font-semibold text-slate-900">{r.repo_id}</span>{" "}
              <span className="text-slate-500">{r.range_label}</span>
            </span>
          ))}
        </span>
        {ignoreWhitespace && onClearIgnoreWhitespace && (
          <button
            type="button"
            onClick={onClearIgnoreWhitespace}
            title="Whitespace changes are ignored — click to show whitespace"
            className="hidden shrink-0 items-center gap-1 rounded-full border border-[var(--hw-accent)]/30 bg-[var(--hw-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--hw-accent-text)] transition hover:opacity-85 lg:inline-flex"
          >
            <span>-w</span>
            <IconX className="h-3 w-3" />
          </button>
        )}
        {hideReviewed && onClearHideReviewed && (
          <button
            type="button"
            onClick={onClearHideReviewed}
            title="Reviewed hunks are hidden — click to show all (h)"
            className="hidden shrink-0 items-center gap-1 rounded-full border border-[var(--hw-accent)]/30 bg-[var(--hw-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--hw-accent-text)] transition hover:opacity-85 lg:inline-flex"
          >
            <span>Unreviewed only</span>
            <IconX className="h-3 w-3" />
          </button>
        )}
        {markdownPreview && onClearMarkdownPreview && (
          <button
            type="button"
            onClick={onClearMarkdownPreview}
            title="Markdown preview default enabled — click to show source diff"
            className="hidden shrink-0 items-center gap-1 rounded-full border border-[var(--hw-accent)]/30 bg-[var(--hw-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--hw-accent-text)] transition hover:opacity-85 xl:inline-flex"
          >
            <span>MD Preview</span>
            <IconX className="h-3 w-3" />
          </button>
        )}
        {verificationParent && (
          <button
            type="button"
            onClick={() => navigateReview(verificationParent.review_id)}
            className="shrink-0 rounded border border-slate-200 px-2 py-1 text-xs text-slate-700 hover:bg-slate-100"
            title={`Open original review: ${verificationParent.title}`}
          >
            View original
          </button>
        )}
        {verificationVersions.map((version, idx) => {
          const suffix = verificationVersions.length > 1 ? ` ${idx + 1}` : "";
          return (
            <span key={version.review_id} className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => navigateReview(version.review_id)}
                className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-700 hover:bg-slate-100"
                title={`Open verification review: ${version.title}`}
              >
                {`View verification${suffix}`}
              </button>
              {onCompareVersion && (
                <button
                  type="button"
                  onClick={() => onCompareVersion(version.review_id)}
                  className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-700 hover:bg-slate-100"
                  title={`Compare with verification review: ${version.title}`}
                >
                  {`Compare${suffix}`}
                </button>
              )}
            </span>
          );
        })}
        {verificationParent && onCompareVersion && (
          <button
            type="button"
            onClick={() => onCompareVersion(verificationParent.review_id)}
            className="shrink-0 rounded border border-slate-200 px-2 py-1 text-xs text-slate-700 hover:bg-slate-100"
            title={`Compare with original review: ${verificationParent.title}`}
          >
            Compare original
          </button>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <div
          className="flex h-7 items-center gap-1.5 rounded border border-slate-200 bg-slate-50 px-2"
          title={`${allDone ? "All reviewed: " : "Reviewed: "}${reviewedHunkCount} of ${totalHunkCount} hunks${
            foldedFiles > 0 ? ` · ${foldedFiles} generated/bulk files folded` : ""
          }`}
        >
          <span
            data-testid="coverage-counter"
            className="font-mono text-[11px] font-semibold text-emerald-700"
          >
            {reviewedHunkCount}/{totalHunkCount}
          </span>
          <div className="h-1.5 w-12 overflow-hidden rounded-full bg-slate-200">
            <div className="h-full bg-emerald-600 transition-all" style={{ width: `${progressPct}%` }} />
          </div>
        </div>

        {(onStartOrContinueFocus || onPauseFocus) && (
          <button
            type="button"
            data-testid="focus-review-toggle"
            aria-label={focusMode ? "Pause focused review" : undefined}
            disabled={!focusMode && remainingUnreviewedFiles === 0}
            onClick={() => (focusMode ? onPauseFocus?.() : onStartOrContinueFocus?.())}
            title={
              focusMode
                ? "Pause focused review and restore full chapter view"
                : remainingUnreviewedFiles === 0
                ? "All files in this review have been reviewed"
                : hasStartedReview
                ? `Continue focused review across ${remainingUnreviewedFiles} remaining unreviewed file(s)`
                : "Start focused file-by-file review"
            }
            className={`h-7 shrink-0 whitespace-nowrap rounded-md border px-2.5 text-xs font-semibold transition ${
              focusMode
                ? "border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100"
                : remainingUnreviewedFiles === 0
                ? "cursor-default border-emerald-200 bg-emerald-50 text-emerald-800"
                : "border-[var(--hw-accent)] bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)] hover:opacity-90"
            }`}
          >
            {focusMode
              ? "Pause Review"
              : remainingUnreviewedFiles === 0
              ? (
                <span className="inline-flex items-center gap-1">
                  <span>Review complete</span>
                  <IconCheck className="h-3.5 w-3.5" />
                </span>
              )
              : hasStartedReview
              ? `Continue Review (${remainingUnreviewedFiles} left)`
              : "Start Review"}
          </button>
        )}

        {diffSurface !== "native" && (
        <div
          className="inline-flex h-7 shrink-0 items-center rounded border border-slate-300 bg-slate-100 p-0.5 text-xs"
          role="group"
          aria-label="Diff layout"
        >
          {(
            [
              { mode: "unified", title: "Unified diff view (1)", Icon: IconUnified },
              { mode: "split", title: "Split side-by-side diff view (2)", Icon: IconSplit },
              { mode: "ribbon", title: "Connected ribbon split with move links (3)", Icon: IconRibbon },
              { mode: "clean", title: "Clean reading view with change gutter (4)", Icon: IconReading },
              { mode: "three_way", title: "3-way diff (Base | Result | HEAD) (5)", Icon: IconThreeWay },
            ] as const
          ).map(({ mode, title: modeTitle, Icon }) => (
            <button
              key={mode}
              type="button"
              aria-pressed={viewMode === mode}
              aria-label={mode === "three_way" ? "3-way diff" : mode}
              title={modeTitle}
              onClick={() => onSelectViewMode(mode)}
              className={`inline-flex h-6 w-6 items-center justify-center rounded transition ${
                viewMode === mode ? "bg-white text-slate-900 shadow-2xs" : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
            </button>
          ))}
        </div>
        )}

        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          aria-label="Refresh"
          title="Re-collect the diff from git. Nothing is sent to an AI provider."
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-50"
        >
          <IconRefresh className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
        </button>

        <button
          type="button"
          onClick={onOpenNotes}
          aria-label={`Notes & Export (${unresolvedCount})`}
          title={`Notes & Export (${unresolvedCount} unresolved)`}
          className={`inline-flex h-7 shrink-0 items-center gap-1 rounded border px-2 text-xs font-medium ${
            unresolvedCount > 0
              ? "border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100"
              : "border-slate-300 bg-white text-slate-800 hover:bg-slate-100"
          }`}
        >
          <IconNotes className="h-3.5 w-3.5" />
          <span className="font-mono text-[11px]">{unresolvedCount}</span>
        </button>

        {onOpenFileFilters && (
          <button
            type="button"
            aria-label="Filter files"
            title="Browse & include/exclude review files"
            onClick={onOpenFileFilters}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 text-[11px] font-medium text-slate-700 hover:bg-[var(--hw-subtle)]"
          >
            <IconFilter className="h-3.5 w-3.5" />
            {fileFilterCountLabel && <span className="font-mono">{fileFilterCountLabel}</span>}
          </button>
        )}

        {onToggleAiDock && (
          <button
            type="button"
            aria-label="Toggle AI dock"
            aria-pressed={aiDockOpen}
            title={aiDockOpen ? "Hide docked AI Dock" : "Open docked AI Dock"}
            onClick={onToggleAiDock}
            className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border transition ${
              aiDockOpen
                ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
                : "border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 hover:bg-[var(--hw-subtle)]"
            }`}
          >
            <IconColumns className="h-3.5 w-3.5" />
          </button>
        )}

        {onOpenCommandPalette && (
          <button
            type="button"
            aria-label="Command palette"
            title="Command palette (Cmd/Ctrl+K)"
            onClick={onOpenCommandPalette}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 font-mono text-[10.5px] font-medium text-slate-600 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
          >
            <span>⌘K</span>
          </button>
        )}

        <button
          type="button"
          aria-label="Settings"
          title={`Settings, Map, Context Health & Shortcuts — ${analysisChip}`}
          onClick={onOpenSettings}
          className={`relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border transition ${
            analysisError
              ? "border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100"
              : hasActiveFilterOrPreview || analysisRunning
              ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
              : "border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 hover:bg-[var(--hw-subtle)]"
          }`}
        >
          <IconSliders className="h-3.5 w-3.5" />
          {(analysisRunning || analysisError || hasActiveFilterOrPreview) && (
            <span
              aria-hidden="true"
              className={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full ${
                analysisError
                  ? "bg-rose-600"
                  : analysisRunning
                  ? "animate-pulse bg-[var(--hw-accent)]"
                  : "bg-[var(--hw-accent)]"
              }`}
            />
          )}
        </button>
      </div>
    </header>
  );
}
