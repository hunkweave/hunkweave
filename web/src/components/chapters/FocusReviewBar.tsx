import { useState, type ReactNode } from "react";
import { splitPath, type FocusFileItem } from "../../lib/diff";
import type { Chapter, FileEntry } from "../../types/api";
import type { DiffViewMode } from "../diff/HunkViewer";
import { StoryBriefToggleButton } from "./ChapterStoryBrief";
import { isMarkdownPath } from "../diff/MarkdownFilePreview";
import { Badge, Button, InlineAlert, SegmentedControl, Spinner } from "../ui";
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconChevronsLeft,
  IconChevronsRight,
  IconColumns,
  IconComment,
  IconCopy,
  IconCpu,
  IconExternalLink,
  IconFileSummary,
  IconReading,
  IconRibbon,
  IconRotateCcw,
  IconSidebar,
  IconSliders,
  IconSplit,
  IconThreeWay,
  IconTrash,
  IconUnified,
} from "../ui/Icons";

export interface FocusHeaderBarProps {
  chapter: Chapter;
  chapterCount: number;
  current: FocusFileItem | null;
  totalFiles: number;
  currentOverallIndex: number;
  remainingUnreviewedFiles: number;
  sidebarOpen: boolean;
  hasStoryBrief: boolean;
  storyBriefOpen: boolean;
  storyBriefContent: ReactNode;
  activeFile?: FileEntry | null;
  activeFileCopied?: boolean;
  activeFileSummaryLoading?: boolean;
  activeFileHasSummary?: boolean;
  viewMode?: DiffViewMode;
  ribbonFullFile?: boolean;
  showMarkdownPreview?: boolean;
  onToggleMarkdownPreview?: () => void;
  aiDockOpen?: boolean;
  onToggleSidebar: () => void;
  onToggleStoryBrief: () => void;
  onCopyActiveFile?: () => void;
  onSummarizeActiveFile?: () => void;
  onExplainActiveFile?: () => void;
  onAddNoteActiveFile?: () => void;
  onOpenActiveFileInIde?: () => void;
  onSelectViewMode?: (mode: DiffViewMode) => void;
  onToggleRibbonFullFile?: () => void;
  onToggleAiDock?: () => void;
  onPauseFocus?: () => void;
  onOpenSettings?: () => void;
}

/** Single-deck Zen top bar for Focused Review Mode (Concept B) merging chapter, file, diff modes, and quick actions. */
export function FocusHeaderBar({
  chapter,
  chapterCount,
  current,
  totalFiles,
  currentOverallIndex,
  remainingUnreviewedFiles,
  sidebarOpen,
  hasStoryBrief,
  storyBriefOpen,
  storyBriefContent,
  activeFile,
  activeFileCopied = false,
  activeFileSummaryLoading = false,
  activeFileHasSummary = false,
  viewMode = "ribbon",
  ribbonFullFile = false,
  showMarkdownPreview = false,
  onToggleMarkdownPreview,
  aiDockOpen = false,
  onToggleSidebar,
  onToggleStoryBrief,
  onCopyActiveFile,
  onSummarizeActiveFile,
  onExplainActiveFile,
  onAddNoteActiveFile,
  onOpenActiveFileInIde,
  onSelectViewMode,
  onToggleRibbonFullFile,
  onToggleAiDock,
  onPauseFocus,
  onOpenSettings,
}: FocusHeaderBarProps) {
  const fileParts = activeFile ? splitPath(activeFile.rel_path) : null;
  const showRibbonToggle = Boolean(
    viewMode === "ribbon" &&
      activeFile &&
      !activeFile.is_binary &&
      activeFile.noise !== "bulk_data" &&
      activeFile.bulk_summary === null &&
      onToggleRibbonFullFile
  );

  return (
    <div
      data-testid="focus-header-bar"
      className="shrink-0 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-2.5 py-1 text-xs shadow-2xs"
    >
      <div className="flex h-[34px] flex-nowrap items-center justify-between gap-2 overflow-x-auto">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleSidebar}
            aria-pressed={sidebarOpen}
            aria-label="Toggle file tree"
            title="Show or hide the chapter & file tree to jump directly to any file"
            className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border transition ${
              sidebarOpen
                ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
                : "border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 hover:bg-[var(--hw-subtle)]"
            }`}
          >
            <IconSidebar className="h-3.5 w-3.5" />
          </button>

          <span
            title={chapter.title}
            className="shrink-0 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-1.5 py-0.5 font-mono text-[11px] text-slate-600"
          >
            Ch {chapter.order}/{chapterCount}
          </span>

          {hasStoryBrief && (
            <StoryBriefToggleButton open={storyBriefOpen} onToggle={onToggleStoryBrief} />
          )}

          {activeFile && fileParts && (
            <>
              <span className="mx-0.5 h-4 w-px shrink-0 bg-[var(--hw-border)]" aria-hidden="true" />
              <span
                className="min-w-0 truncate font-mono text-xs font-semibold text-slate-900"
                title={activeFile.rel_path}
              >
                {fileParts.name}
              </span>
              {onCopyActiveFile && (
                <button
                  type="button"
                  onClick={onCopyActiveFile}
                  aria-label={`Copy path ${fileParts.name}`}
                  title={activeFileCopied ? "Copied relative path" : `Copy ${activeFile.rel_path}`}
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-slate-500 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
                >
                  {activeFileCopied ? (
                    <IconCheck className="h-3 w-3 text-emerald-600" />
                  ) : (
                    <IconCopy className="h-3 w-3" />
                  )}
                </button>
              )}
              <span className="shrink-0 font-mono text-[11px]">
                <span className="text-emerald-700">+{activeFile.added_lines}</span>{" "}
                <span className="text-rose-700">−{activeFile.removed_lines}</span>
              </span>
              {showRibbonToggle && (
                <button
                  type="button"
                  onClick={onToggleRibbonFullFile}
                  aria-pressed={ribbonFullFile}
                  aria-label="Toggle full file in Ribbon"
                  className={`hidden shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium transition md:inline-flex ${
                    ribbonFullFile
                      ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
                      : "border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-600 hover:bg-[var(--hw-subtle)]"
                  }`}
                >
                  {ribbonFullFile ? "Full file" : "Changes only"}
                </button>
              )}
            </>
          )}

          {current && (
            <span className="hidden shrink-0 font-mono text-[10.5px] text-slate-500 xl:inline">
              · {currentOverallIndex + 1}/{totalFiles} · {remainingUnreviewedFiles} unreviewed left
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {onSelectViewMode && (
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
                    viewMode === mode
                      ? "bg-white text-slate-900 shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                </button>
              ))}
            </div>
          )}

          {activeFile && isMarkdownPath(activeFile.rel_path) && !activeFile.is_binary && onToggleMarkdownPreview && (
            <SegmentedControl<"diff" | "preview">
              size="xs"
              ariaLabel="Markdown view mode"
              value={showMarkdownPreview ? "preview" : "diff"}
              onChange={(next) => {
                if ((next === "preview") !== showMarkdownPreview) {
                  onToggleMarkdownPreview();
                }
              }}
              options={[
                { value: "diff", label: "Diff", title: "Show Markdown source diff" },
                { value: "preview", label: "Preview", title: "Preview rendered Markdown" },
              ]}
            />
          )}

          {onSummarizeActiveFile && activeFile && !activeFile.is_sensitive && !activeFile.is_binary && (
            <button
              type="button"
              onClick={onSummarizeActiveFile}
              aria-label={`Summarize ${fileParts?.name ?? "file"}`}
              title="Quick AI summary of this file"
              className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border transition ${
                activeFileHasSummary
                  ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
                  : "border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 hover:bg-[var(--hw-subtle)]"
              }`}
            >
              {activeFileSummaryLoading ? (
                <Spinner size="xs" className="text-[var(--hw-accent-text)]" />
              ) : (
                <IconFileSummary className="h-3.5 w-3.5" />
              )}
            </button>
          )}

          {onExplainActiveFile && activeFile && !activeFile.is_sensitive && !activeFile.is_binary && (
            <button
              type="button"
              onClick={onExplainActiveFile}
              aria-label="Explain"
              title="Explain changes in this file (e)"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-[var(--hw-border)] bg-[var(--hw-card)] text-[var(--hw-accent-text)] hover:bg-[var(--hw-accent-soft)]"
            >
              <IconCpu className="h-3.5 w-3.5" />
            </button>
          )}

          {onAddNoteActiveFile && activeFile && (
            <button
              type="button"
              onClick={onAddNoteActiveFile}
              aria-label="Add note"
              title="Add a review note (n)"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 hover:bg-[var(--hw-subtle)]"
            >
              <IconComment className="h-3.5 w-3.5" />
            </button>
          )}

          {onOpenActiveFileInIde && activeFile && (
            <button
              type="button"
              onClick={onOpenActiveFileInIde}
              aria-label="Open in Editor"
              title={`Open ${activeFile.rel_path} in your editor`}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 hover:bg-[var(--hw-subtle)]"
            >
              <IconExternalLink className="h-3.5 w-3.5" />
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

          {onPauseFocus && (
            <button
              type="button"
              data-testid="focus-review-toggle"
              aria-label="Pause focused review"
              onClick={onPauseFocus}
              title="Exit focused review and restore full chapter view"
              className="h-7 shrink-0 whitespace-nowrap rounded-md border border-amber-300 bg-amber-50 px-2 text-xs font-semibold text-amber-900 transition hover:bg-amber-100"
            >
              Exit
            </button>
          )}

          {onOpenSettings && (
            <button
              type="button"
              aria-label="Settings"
              title="Settings, Map, Context Health & Shortcuts"
              onClick={onOpenSettings}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 hover:bg-[var(--hw-subtle)]"
            >
              <IconSliders className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {storyBriefOpen && hasStoryBrief && (
        <div
          data-testid="focus-story-brief-panel"
          className="-mx-2.5 mt-1 max-h-[55vh] overflow-y-auto border-t border-[var(--hw-border)] bg-[var(--hw-card)] px-5 pb-3.5 pt-1"
        >
          {storyBriefContent}
        </div>
      )}
    </div>
  );
}

export interface FocusNavFooterProps {
  current: FocusFileItem;
  isCurrentReviewed: boolean;
  prevAny: FocusFileItem | null;
  nextAny: FocusFileItem | null;
  prevUnreviewed: FocusFileItem | null;
  nextUnreviewed: FocusFileItem | null;
  inlineChangeNav?: ReactNode;
  onNavigate: (item: FocusFileItem) => void;
  onApproveCurrent: () => void;
}

/**
 * Bottom navigation bar for Focused Review Mode combining file stepping, Approve & Next,
 * and optional inline hunk change navigation into a single streamlined bar.
 */
export function FocusNavFooter({
  current,
  isCurrentReviewed,
  prevAny,
  nextAny,
  prevUnreviewed,
  nextUnreviewed,
  inlineChangeNav,
  onNavigate,
  onApproveCurrent,
}: FocusNavFooterProps) {
  const prevAnyCrossChapter = Boolean(prevAny && prevAny.chapterId !== current.chapterId);
  const nextAnyCrossChapter = Boolean(nextAny && nextAny.chapterId !== current.chapterId);
  const prevUnrevCrossChapter = Boolean(
    prevUnreviewed && prevUnreviewed.chapterId !== current.chapterId
  );
  const nextUnrevCrossChapter = Boolean(
    nextUnreviewed && nextUnreviewed.chapterId !== current.chapterId
  );

  return (
    <div
      data-testid="focus-nav-bar"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--hw-border)] bg-[var(--hw-chrome)] px-3 py-1.5 text-xs"
    >
      {/* All files navigation */}
      <div className="flex items-center gap-1" role="group" aria-label="All files navigation">
        <span className="mr-0.5 hidden text-[10px] font-semibold uppercase tracking-wide text-slate-400 sm:inline">
          All
        </span>
        <button
          type="button"
          data-testid="focus-prev-any"
          disabled={!prevAny}
          onClick={() => prevAny && onNavigate(prevAny)}
          aria-label={prevAnyCrossChapter ? "Previous chapter" : "Previous file"}
          title={
            prevAny
              ? `${prevAnyCrossChapter ? "Previous chapter" : "Previous file"}: ${prevAny.file.rel_path} (${prevAny.chapterTitle})`
              : "First file"
          }
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 hover:bg-[var(--hw-subtle)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <IconChevronLeft className="h-4 w-4" />
        </button>
        <button
          type="button"
          data-testid="focus-next-any"
          disabled={!nextAny}
          onClick={() => nextAny && onNavigate(nextAny)}
          aria-label={nextAnyCrossChapter ? "Next chapter" : "Next file"}
          title={
            nextAny
              ? `${nextAnyCrossChapter ? "Next chapter" : "Next file"}: ${nextAny.file.rel_path} (${nextAny.chapterTitle})`
              : "Last file"
          }
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 hover:bg-[var(--hw-subtle)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <IconChevronRight className="h-4 w-4" />
        </button>
      </div>

      {/* Inline hunk change navigator (keeps Focus Mode to 2 bars total) */}
      {inlineChangeNav && <div className="min-w-0 flex-1 overflow-x-auto">{inlineChangeNav}</div>}

      {/* Primary Approve action */}
      <button
        type="button"
        data-testid="focus-approve-file"
        aria-pressed={isCurrentReviewed}
        onClick={onApproveCurrent}
        title={
          isCurrentReviewed
            ? "File approved — click to unmark"
            : "Mark file reviewed and advance to next unreviewed file"
        }
        className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded border px-3 text-xs font-semibold transition ${
          isCurrentReviewed
            ? "border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
            : "border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-700"
        }`}
      >
        <IconCheck className="h-3.5 w-3.5" />
        <span>{isCurrentReviewed ? "Approved" : "Approve & Next"}</span>
      </button>

      {/* Unreviewed-only navigation */}
      <div className="flex items-center gap-1" role="group" aria-label="Unreviewed files navigation">
        <span className="mr-0.5 hidden text-[10px] font-semibold uppercase tracking-wide text-[var(--hw-accent-text)] sm:inline">
          Unreviewed
        </span>
        <button
          type="button"
          data-testid="focus-prev-unreviewed"
          disabled={!prevUnreviewed}
          onClick={() => prevUnreviewed && onNavigate(prevUnreviewed)}
          aria-label={
            prevUnrevCrossChapter ? "Previous unreviewed chapter" : "Previous unreviewed file"
          }
          title={
            prevUnreviewed
              ? `${prevUnrevCrossChapter ? "Previous unreviewed chapter" : "Previous unreviewed file"}: ${prevUnreviewed.file.rel_path} (${prevUnreviewed.chapterTitle})`
              : "No earlier unreviewed files"
          }
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-[var(--hw-border)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <IconChevronsLeft className="h-4 w-4" />
        </button>
        <button
          type="button"
          data-testid="focus-next-unreviewed"
          disabled={!nextUnreviewed}
          onClick={() => nextUnreviewed && onNavigate(nextUnreviewed)}
          aria-label={nextUnrevCrossChapter ? "Next unreviewed chapter" : "Next unreviewed file"}
          title={
            nextUnreviewed
              ? `${nextUnrevCrossChapter ? "Next unreviewed chapter" : "Next unreviewed file"}: ${nextUnreviewed.file.rel_path} (${nextUnreviewed.chapterTitle})`
              : "No further unreviewed files"
          }
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-[var(--hw-border)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)] hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <IconChevronsRight className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

export function FocusCompleteCard({
  totalFiles,
  unresolvedNotesCount = 0,
  onOpenNotes,
  onExit,
  onResetProgress,
  onCloseAndDelete,
}: {
  totalFiles: number;
  unresolvedNotesCount?: number;
  onOpenNotes?: () => void;
  onExit: () => void;
  onResetProgress?: () => Promise<void> | void;
  onCloseAndDelete?: () => Promise<void> | void;
}) {
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleConfirmDelete = async () => {
    if (!onCloseAndDelete) return;
    setDeleting(true);
    setError(null);
    try {
      await onCloseAndDelete();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete review");
      setDeleting(false);
    }
  };

  const handleReset = async () => {
    if (!onResetProgress) return;
    setResetting(true);
    setError(null);
    try {
      await onResetProgress();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reset progress");
    } finally {
      setResetting(false);
    }
  };

  return (
    <div
      data-testid="focus-complete-card"
      className="mx-auto my-12 max-w-md rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-6 text-center"
    >
      <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full border border-[var(--hw-success-border)] bg-[var(--hw-success-bg)] text-[var(--hw-success-text)]">
        <IconCheck className="h-5 w-5" />
      </div>
      <h2 className="mt-3 text-base font-semibold text-[var(--hw-text)]">All files reviewed</h2>
      <p className="mt-1 text-xs text-[var(--hw-text-secondary)]">
        Every hunk across {totalFiles} file{totalFiles === 1 ? "" : "s"} is marked reviewed.
      </p>

      {unresolvedNotesCount > 0 && (
        <div className="mt-3 flex justify-center">
          <Badge tone="warning">
            {unresolvedNotesCount} open note{unresolvedNotesCount === 1 ? "" : "s"} — export before deleting
          </Badge>
        </div>
      )}

      {error && (
        <div className="mt-3 text-left">
          <InlineAlert tone="danger">{error}</InlineAlert>
        </div>
      )}

      <div className="mt-5 flex flex-wrap justify-center gap-2">
        {onOpenNotes && (
          <Button variant="secondary" size="sm" onClick={onOpenNotes}>
            Notes & Export
          </Button>
        )}
        <Button variant="secondary" size="sm" onClick={onExit}>
          Exit focus mode
        </Button>
        {onResetProgress && (
          <Button
            variant="ghost"
            size="sm"
            loading={resetting}
            leadingIcon={<IconRotateCcw className="h-3.5 w-3.5" />}
            onClick={() => void handleReset()}
          >
            Reset progress
          </Button>
        )}
        {onCloseAndDelete && !confirmingDelete && (
          <Button
            variant="danger"
            size="sm"
            leadingIcon={<IconTrash className="h-3.5 w-3.5" />}
            onClick={() => {
              setError(null);
              setConfirmingDelete(true);
            }}
          >
            Close & delete
          </Button>
        )}
      </div>

      {onCloseAndDelete && confirmingDelete && (
        <div
          data-testid="focus-complete-delete-confirm"
          className="mt-4 rounded-md border border-[var(--hw-danger-border)] bg-[var(--hw-danger-bg)] p-3 text-left"
        >
          <p className="text-xs font-medium text-[var(--hw-danger-text)]">
            Remove this review from Recent reviews and close it?
          </p>
          <div className="mt-2.5 flex items-center justify-end gap-2">
            <Button
              variant="ghost"
              size="xs"
              disabled={deleting}
              onClick={() => setConfirmingDelete(false)}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              size="xs"
              loading={deleting}
              onClick={() => void handleConfirmDelete()}
            >
              Confirm delete
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
