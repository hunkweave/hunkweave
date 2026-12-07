import { hunkRefLabel, hunkTitle } from "../../lib/diff";
import type { FileEntry, HunkEntry } from "../../types/api";
import { IconCheck, IconComment, IconSparkles } from "../ui/Icons";

export interface ChangeNavigatorBarProps {
  hunks: Array<{ hunk: HunkEntry; file: FileEntry }>;
  activeHunkId: string | null;
  reviewedHashes: Set<string>;
  hidden?: boolean;
  bottomOffsetClass?: string;
  onSelectHunk: (hunkId: string, scroll?: boolean) => void;
  onToggleHunkReviewed: (contentHash: string, nextReviewed: boolean) => void;
  onOpenNote: (hunkId: string) => void;
  onExplainHunk: (hunk: HunkEntry, file: FileEntry) => void;
}

/** VS Code-style floating bottom-right navigator for stepping through and approving changes. */
export function ChangeNavigatorBar({
  hunks,
  activeHunkId,
  reviewedHashes,
  hidden = false,
  bottomOffsetClass = "bottom-4",
  onSelectHunk,
  onToggleHunkReviewed,
  onOpenNote,
  onExplainHunk,
}: ChangeNavigatorBarProps) {
  if (hidden || hunks.length === 0) return null;

  const foundIdx = activeHunkId ? hunks.findIndex((item) => item.hunk.id === activeHunkId) : -1;
  const activeIndex = foundIdx >= 0 ? foundIdx : 0;
  const current = hunks[activeIndex];
  const isReviewed = reviewedHashes.has(current.hunk.content_hash);
  const canStep = hunks.length > 1;
  const locationRef = hunkRefLabel(current.file, current.hunk);
  const fullLocationTitle = `${current.file.rel_path} — ${hunkTitle(current.hunk)}`;

  const stepPrev = () => {
    if (!canStep) return;
    const prev = hunks[(activeIndex - 1 + hunks.length) % hunks.length];
    onSelectHunk(prev.hunk.id, true);
  };

  const stepNext = () => {
    if (!canStep) return;
    const next = hunks[(activeIndex + 1) % hunks.length];
    onSelectHunk(next.hunk.id, true);
  };

  const handleToggleApprove = () => {
    const nextReviewed = !isReviewed;
    onToggleHunkReviewed(current.hunk.content_hash, nextReviewed);
    if (nextReviewed && canStep) {
      for (let offset = 1; offset < hunks.length; offset += 1) {
        const candidate = hunks[(activeIndex + offset) % hunks.length];
        if (
          candidate.hunk.id !== current.hunk.id &&
          !reviewedHashes.has(candidate.hunk.content_hash)
        ) {
          onSelectHunk(candidate.hunk.id, true);
          break;
        }
      }
    }
  };

  return (
    <div
      data-testid="change-navigator"
      role="region"
      aria-label="Change navigator"
      className={`fixed ${bottomOffsetClass} right-5 z-30 flex items-center gap-1 rounded-full border border-slate-300/90 bg-white/95 px-2.5 py-1.5 text-xs shadow-lg backdrop-blur-xs`}
    >
      <span
        title={fullLocationTitle}
        className="flex max-w-[180px] items-center gap-1.5 truncate px-1.5 font-mono text-[11px] text-slate-700"
      >
        <span className="font-semibold text-slate-900">
          Change {activeIndex + 1}/{hunks.length}
        </span>
        <span className="truncate text-slate-500">{locationRef}</span>
      </span>

      <button
        type="button"
        onClick={stepPrev}
        disabled={!canStep}
        aria-label="Previous change"
        title="Previous change (k)"
        className="inline-flex h-6 w-6 items-center justify-center rounded-full text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-35"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="h-3.5 w-3.5" aria-hidden="true">
          <path d="M12 19V5M6 11l6-6 6 6" />
        </svg>
      </button>
      <button
        type="button"
        onClick={stepNext}
        disabled={!canStep}
        aria-label="Next change"
        title="Next change (j)"
        className="inline-flex h-6 w-6 items-center justify-center rounded-full text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-35"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="h-3.5 w-3.5" aria-hidden="true">
          <path d="M12 5v14M6 13l6 6 6-6" />
        </svg>
      </button>

      <span className="mx-0.5 h-4 w-px bg-slate-200" aria-hidden="true" />

      <button
        type="button"
        aria-pressed={isReviewed}
        aria-label={isReviewed ? "Unapprove change" : "Approve change"}
        title={isReviewed ? "Approved — click to unmark (r)" : "Approve change and jump to next (r)"}
        onClick={handleToggleApprove}
        className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-medium transition ${
          isReviewed
            ? "border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
            : "border-slate-900 bg-slate-900 text-white hover:bg-slate-800"
        }`}
      >
        <IconCheck className="h-3 w-3" />
        <span>{isReviewed ? "Approved" : "Approve"}</span>
      </button>

      <button
        type="button"
        onClick={() => onOpenNote(current.hunk.id)}
        aria-label="Add note to change"
        title="Add review note (n)"
        className="inline-flex h-6 w-6 items-center justify-center rounded-full text-slate-600 transition hover:bg-slate-100 hover:text-slate-900"
      >
        <IconComment className="h-3.5 w-3.5" />
      </button>

      <button
        type="button"
        disabled={current.file.is_sensitive}
        onClick={() => onExplainHunk(current.hunk, current.file)}
        aria-label="Explain change"
        title={
          current.file.is_sensitive
            ? "Sensitive files stay local and cannot be sent to AI providers"
            : "Explain this change (e)"
        }
        className="inline-flex h-6 w-6 items-center justify-center rounded-full text-sky-700 transition hover:bg-sky-50 disabled:cursor-not-allowed disabled:opacity-35"
      >
        <IconSparkles className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
