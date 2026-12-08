import { useState } from "react";
import { hunkRefLabel, type FocusFileItem } from "../../lib/diff";
import { renderInline } from "../../lib/markdown";
import type { Chapter, FileEntry, HunkEntry, SpecTraceItem } from "../../types/api";
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconSidebar,
  IconSkipBack,
  IconSkipForward,
} from "../ui/Icons";

export interface FocusHeaderBarProps {
  chapter: Chapter;
  chapterCount: number;
  current: FocusFileItem | null;
  totalFiles: number;
  currentOverallIndex: number;
  remainingUnreviewedFiles: number;
  sidebarOpen: boolean;
  specItems: SpecTraceItem[];
  hunksById: Map<string, { hunk: HunkEntry; file: FileEntry }>;
  onToggleSidebar: () => void;
  onSelectHunk: (hunkId: string, scroll?: boolean) => void;
}

/** Slim top bar shown during Focused Review Mode with file-tree toggle and collapsible chapter info. */
export function FocusHeaderBar({
  chapter,
  chapterCount,
  current,
  totalFiles,
  currentOverallIndex,
  remainingUnreviewedFiles,
  sidebarOpen,
  specItems,
  hunksById,
  onToggleSidebar,
  onSelectHunk,
}: FocusHeaderBarProps) {
  const [infoOpen, setInfoOpen] = useState(false);
  const hasContextInfo =
    Boolean(chapter.summary) || specItems.length > 0 || chapter.key_decisions.length > 0;

  return (
    <div
      data-testid="focus-header-bar"
      className="shrink-0 border-b border-slate-200 bg-white px-4 py-1.5 text-xs shadow-2xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onToggleSidebar}
            aria-pressed={sidebarOpen}
            aria-label="Toggle file tree"
            title="Show or hide the chapter & file tree to jump directly to any file"
            className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] font-medium transition ${
              sidebarOpen
                ? "border-sky-300 bg-sky-50 text-sky-800 hover:bg-sky-100"
                : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
            }`}
          >
            <IconSidebar className="h-3.5 w-3.5" />
            <span>Files tree</span>
          </button>

          <span className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px] text-slate-600">
            Ch {chapter.order}/{chapterCount}
          </span>
          <span className="min-w-0 truncate font-semibold text-slate-900" title={chapter.title}>
            {chapter.title}
          </span>

          {hasContextInfo && (
            <button
              type="button"
              aria-expanded={infoOpen}
              onClick={() => setInfoOpen((v) => !v)}
              className="rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-600 hover:bg-slate-100"
            >
              {infoOpen ? "Hide chapter info ▴" : "Chapter info ▾"}
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {current && (
            <span className="font-mono text-[11px] text-slate-600">
              File {current.indexInChapter + 1}/{current.chapterFileCount} in chapter ·{" "}
              <span className="text-slate-500">
                {currentOverallIndex + 1}/{totalFiles} overall
              </span>{" "}
              ·{" "}
              <span className="font-semibold text-sky-700">
                {remainingUnreviewedFiles} unreviewed left
              </span>
            </span>
          )}
        </div>
      </div>

      {infoOpen && hasContextInfo && (
        <div className="mt-2 space-y-2 border-t border-slate-100 pt-2">
          {chapter.summary && (
            <p className="text-xs leading-relaxed text-slate-700">{renderInline(chapter.summary)}</p>
          )}
          {specItems.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Spec
              </span>
              {specItems.map((spec) => (
                <span
                  key={spec.requirement}
                  className="rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[11px] text-indigo-800"
                >
                  {spec.requirement} ({spec.status})
                </span>
              ))}
            </div>
          )}
          {chapter.key_decisions.length > 0 && (
            <div className="grid gap-2 md:grid-cols-2">
              {chapter.key_decisions.map((card, idx) => (
                <div key={`${card.title}-${idx}`} className="rounded border border-slate-200 bg-slate-50 p-2">
                  <div className="text-[11px] font-semibold text-slate-900">
                    {renderInline(card.title)}
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-600">{renderInline(card.rationale)}</p>
                  {card.hunk_ids.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {card.hunk_ids.map((hunkId) => {
                        const match = hunksById.get(hunkId);
                        if (!match) return null;
                        return (
                          <button
                            key={hunkId}
                            type="button"
                            onClick={() => onSelectHunk(hunkId, true)}
                            className="rounded border border-slate-300 bg-white px-1.5 py-0.5 font-mono text-[10px] text-sky-700 hover:border-sky-400"
                          >
                            {hunkRefLabel(match.file, match.hunk)}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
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
  onNavigate: (item: FocusFileItem) => void;
  onApproveCurrent: () => void;
}

/**
 * Bottom navigation bar for Focused Review Mode with separate controls for:
 * 1) All files (regardless of review status), and
 * 2) Unreviewed files only — both adapting label at chapter boundaries.
 */
export function FocusNavFooter({
  current,
  isCurrentReviewed,
  prevAny,
  nextAny,
  prevUnreviewed,
  nextUnreviewed,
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
      className="flex shrink-0 items-center justify-between gap-2 border-t border-slate-200 bg-white px-3 py-1.5 text-xs shadow-xs"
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
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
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
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <IconChevronRight className="h-4 w-4" />
        </button>
      </div>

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
        className={`inline-flex h-7 items-center gap-1.5 rounded border px-3 text-xs font-semibold transition ${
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
        <span className="mr-0.5 hidden text-[10px] font-semibold uppercase tracking-wide text-sky-600 sm:inline">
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
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-sky-200 bg-sky-50/70 text-sky-800 hover:bg-sky-100 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <IconSkipBack className="h-3.5 w-3.5" />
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
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-sky-200 bg-sky-50/70 text-sky-800 hover:bg-sky-100 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <IconSkipForward className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}

export function FocusCompleteCard({
  totalFiles,
  onOpenNotes,
  onExit,
}: {
  totalFiles: number;
  onOpenNotes?: () => void;
  onExit: () => void;
}) {
  return (
    <div
      data-testid="focus-complete-card"
      className="mx-auto my-12 max-w-md rounded-xl border border-emerald-200 bg-white p-6 text-center shadow-sm"
    >
      <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-emerald-100 text-emerald-700">
        <IconCheck className="h-5 w-5" />
      </div>
      <h2 className="mt-3 text-base font-semibold text-slate-900">All files reviewed</h2>
      <p className="mt-1 text-xs text-slate-600">
        Every hunk across {totalFiles} file{totalFiles === 1 ? "" : "s"} is marked reviewed.
      </p>
      <div className="mt-4 flex flex-wrap justify-center gap-2 text-xs">
        {onOpenNotes && (
          <button
            type="button"
            onClick={onOpenNotes}
            className="rounded border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-800 hover:bg-slate-100"
          >
            Notes & Export
          </button>
        )}
        <button
          type="button"
          onClick={onExit}
          className="rounded bg-slate-900 px-3 py-1.5 font-semibold text-white hover:bg-slate-800"
        >
          Exit focus mode
        </button>
      </div>
    </div>
  );
}
