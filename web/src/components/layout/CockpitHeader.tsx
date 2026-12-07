import type { SessionResponse } from "../../types/api";
import type { DiffViewMode } from "../diff/HunkViewer";
import {
  IconCpu,
  IconEye,
  IconEyeOff,
  IconHelp,
  IconNotes,
  IconPlus,
  IconReading,
  IconRefresh,
  IconRibbon,
  IconSidebar,
  IconSliders,
  IconSplit,
  IconThreeWay,
  IconUnified,
} from "../ui/Icons";

export interface CockpitHeaderProps {
  title: string;
  repos: SessionResponse["ledger"]["repos"];
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  reviewedHunkCount: number;
  totalHunkCount: number;
  foldedFiles: number;
  progressPct: number;
  allDone: boolean;
  viewMode: DiffViewMode;
  onSelectViewMode: (mode: DiffViewMode) => void;
  hideReviewed: boolean;
  onToggleHideReviewed: () => void;
  analysisRunning: boolean;
  analysisError: string | null;
  analysisChip: string;
  runtimeModelLabel?: string;
  refreshing: boolean;
  onRefresh: () => void;
  unresolvedCount: number;
  onOpenNotes: () => void;
  onOpenHelp: () => void;
  focusMode?: boolean;
  remainingUnreviewedFiles?: number;
  hasStartedReview?: boolean;
  onStartOrContinueFocus?: () => void;
  onPauseFocus?: () => void;
  onNavigateHome?: () => void;
}

/** Top navigation, coverage progress, diff layout toggles, analysis popover trigger, and actions. */
export function CockpitHeader({
  title,
  repos,
  sidebarOpen,
  onToggleSidebar,
  reviewedHunkCount,
  totalHunkCount,
  foldedFiles,
  progressPct,
  allDone,
  viewMode,
  onSelectViewMode,
  hideReviewed,
  onToggleHideReviewed,
  analysisRunning,
  analysisError,
  analysisChip,
  runtimeModelLabel,
  refreshing,
  onRefresh,
  unresolvedCount,
  onOpenNotes,
  onOpenHelp,
  focusMode = false,
  remainingUnreviewedFiles = 0,
  hasStartedReview = false,
  onStartOrContinueFocus,
  onPauseFocus,
  onNavigateHome,
}: CockpitHeaderProps) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-slate-200 bg-white px-4 py-2 shadow-2xs">
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="rounded bg-sky-600 px-2 py-0.5 font-mono text-xs font-bold text-white">hunkweave</span>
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
          title="New review"
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
        >
          <IconPlus className="h-3.5 w-3.5" />
        </a>
        <button
          type="button"
          onClick={onToggleSidebar}
          aria-expanded={sidebarOpen}
          aria-label="Toggle navigation sidebar"
          title={sidebarOpen ? "Hide sidebar (b)" : "Show sidebar (b)"}
          className={`inline-flex h-7 w-7 items-center justify-center rounded border transition ${
            sidebarOpen
              ? "border-sky-200 bg-sky-50 text-sky-800 hover:bg-sky-100"
              : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
          }`}
        >
          <IconSidebar className="h-3.5 w-3.5" />
        </button>
        <span className="min-w-0 truncate font-mono text-xs text-slate-600" title={title}>
          {repos.map((r, idx) => (
            <span key={r.repo_id} title={r.root}>
              {idx > 0 && <span className="text-slate-400"> · </span>}
              <span className="font-semibold text-slate-900">{r.repo_id}</span>{" "}
              <span className="text-slate-500">{r.range_label}</span>
            </span>
          ))}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div
          className="flex items-center gap-2 rounded border border-slate-200 bg-slate-50 px-2.5 py-1"
          title={`${reviewedHunkCount} of ${totalHunkCount} hunks reviewed${
            foldedFiles > 0 ? ` · ${foldedFiles} generated/bulk files folded` : ""
          }`}
        >
          <span className="text-[11px] text-slate-600">{allDone ? "All reviewed" : "Reviewed"}</span>
          <span data-testid="coverage-counter" className="font-mono text-xs font-semibold text-emerald-700">
            {reviewedHunkCount}/{totalHunkCount}
          </span>
          <div className="h-1.5 w-20 overflow-hidden rounded-full bg-slate-200">
            <div className="h-full bg-emerald-600 transition-all" style={{ width: `${progressPct}%` }} />
          </div>
        </div>

        {(onStartOrContinueFocus || onPauseFocus) && (
          <button
            type="button"
            data-testid="focus-review-toggle"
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
            className={`h-7 rounded border px-2.5 text-xs font-semibold transition ${
              focusMode
                ? "border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100"
                : remainingUnreviewedFiles === 0
                ? "cursor-default border-emerald-200 bg-emerald-50 text-emerald-800"
                : "border-sky-600 bg-sky-600 text-white hover:bg-sky-700"
            }`}
          >
            {focusMode
              ? "Pause Review"
              : remainingUnreviewedFiles === 0
              ? "Review complete ✓"
              : hasStartedReview
              ? `Continue Review (${remainingUnreviewedFiles} left)`
              : "Start Review"}
          </button>
        )}

        <div className="inline-flex rounded border border-slate-300 bg-slate-100 p-0.5 text-xs" role="group" aria-label="Diff layout">
          {(
            [
              { mode: "unified", title: "Unified diff view", Icon: IconUnified },
              { mode: "split", title: "Split side-by-side diff view", Icon: IconSplit },
              { mode: "ribbon", title: "Connected ribbon split with move links", Icon: IconRibbon },
              { mode: "clean", title: "Clean reading view with change gutter", Icon: IconReading },
              { mode: "three_way", title: "3-way diff (Base | Result | HEAD)", Icon: IconThreeWay },
            ] as const
          ).map(({ mode, title: modeTitle, Icon }) => (
            <button
              key={mode}
              type="button"
              aria-pressed={viewMode === mode}
              aria-label={mode}
              title={modeTitle}
              onClick={() => onSelectViewMode(mode)}
              className={`inline-flex h-6 w-7 items-center justify-center rounded transition ${
                viewMode === mode ? "bg-white text-slate-900 shadow-2xs" : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
            </button>
          ))}
        </div>

        <button
          type="button"
          popoverTarget="view-settings-popover"
          aria-label="View settings"
          title="Diff display settings (minimap, style, ribbon context)"
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
        >
          <IconSliders className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          aria-pressed={hideReviewed}
          aria-label={hideReviewed ? "Showing unreviewed only" : "Hide reviewed"}
          onClick={onToggleHideReviewed}
          title={hideReviewed ? "Showing unreviewed only (h to show all)" : "Hide hunks you already reviewed (h)"}
          className={`inline-flex h-7 w-7 items-center justify-center rounded border transition ${
            hideReviewed
              ? "border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
              : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
          }`}
        >
          {hideReviewed ? <IconEyeOff className="h-3.5 w-3.5" /> : <IconEye className="h-3.5 w-3.5" />}
        </button>

        <button
          type="button"
          popoverTarget="analysis-popover"
          title="Analysis strategy, provider and activity log"
          className={`flex h-7 items-center gap-1.5 rounded border px-2.5 text-xs ${
            analysisError
              ? "border-rose-300 bg-rose-50 text-rose-800"
              : "border-slate-300 bg-white text-slate-800 hover:bg-slate-100"
          }`}
        >
          {analysisRunning && (
            <span aria-hidden="true" className="inline-block h-2 w-2 animate-pulse rounded-full bg-sky-600" />
          )}
          {analysisChip}
          <span className="text-slate-400">▾</span>
        </button>

        {runtimeModelLabel && (
          <button
            type="button"
            popoverTarget="runtime-model-popover"
            aria-label="Runtime AI model"
            title="Active AI provider and model for Explain, Ask chat, and File Summary (changes apply immediately without re-analyzing)"
            className="flex h-7 max-w-[11rem] items-center gap-1.5 rounded border border-slate-300 bg-white px-2 text-xs text-slate-800 hover:bg-slate-100"
          >
            <IconCpu className="h-3.5 w-3.5 shrink-0 text-sky-600" />
            <span className="truncate font-mono text-[11px]">{runtimeModelLabel}</span>
            <span className="text-slate-400">▾</span>
          </button>
        )}

        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          aria-label="Refresh"
          title="Re-collect the diff from git. Nothing is sent to an AI provider."
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-50"
        >
          <IconRefresh className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
        </button>

        <button
          type="button"
          onClick={onOpenNotes}
          aria-label={`Notes & Export (${unresolvedCount})`}
          title={`Notes & Export (${unresolvedCount} unresolved)`}
          className={`inline-flex h-7 items-center gap-1 rounded border px-2 text-xs font-medium ${
            unresolvedCount > 0
              ? "border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100"
              : "border-slate-300 bg-white text-slate-800 hover:bg-slate-100"
          }`}
        >
          <IconNotes className="h-3.5 w-3.5" />
          <span className="font-mono text-[11px]">{unresolvedCount}</span>
        </button>

        <button
          type="button"
          aria-label="Keyboard shortcuts"
          title="Keyboard shortcuts (?)"
          onClick={onOpenHelp}
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
        >
          <IconHelp className="h-3.5 w-3.5" />
        </button>
      </div>
    </header>
  );
}
