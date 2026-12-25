import { hunkRefLabel, hunkTitle } from "../../lib/diff";
import type { FileEntry, HunkEntry } from "../../types/api";
import { IconArrowDown, IconArrowUp, IconCheck, IconComment, IconSparkles } from "../ui/Icons";

export interface ChangeNavigatorBarProps {
  hunks: Array<{ hunk: HunkEntry; file: FileEntry }>;
  activeHunkId: string | null;
  reviewedHashes: Set<string>;
  hidden?: boolean;
  bottomOffsetClass?: string;
  docked?: boolean;
  inline?: boolean;
  onSelectHunk: (hunkId: string, scroll?: boolean) => void;
  onToggleHunkReviewed: (contentHash: string, nextReviewed: boolean) => void;
  onOpenNote: (hunkId: string) => void;
  onExplainHunk: (hunk: HunkEntry, file: FileEntry) => void;
}

/** Docked bottom bar for stepping through, approving, noting, and explaining hunks without overlapping code. */
export function ChangeNavigatorBar({
  hunks,
  activeHunkId,
  reviewedHashes,
  hidden = false,
  docked = true,
  inline = false,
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

  if (inline) {
    return (
      <div
        data-testid="change-navigator"
        role="region"
        aria-label="Change navigator"
        className="flex min-w-0 items-center justify-center gap-1.5 text-xs"
      >
        <span className="hidden text-[10px] font-semibold uppercase tracking-wide text-slate-400 sm:inline">
          Hunk
        </span>
        <span
          title={fullLocationTitle}
          className="font-mono text-[11px] font-semibold text-slate-700"
        >
          {activeIndex + 1}/{hunks.length}
        </span>
        <button
          type="button"
          onClick={stepPrev}
          disabled={!canStep}
          aria-label="Previous change"
          title={`Previous change (k) · ${locationRef}`}
          className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 transition hover:bg-[var(--hw-subtle)] disabled:cursor-not-allowed disabled:opacity-35"
        >
          <IconArrowUp className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={stepNext}
          disabled={!canStep}
          aria-label="Next change"
          title={`Next change (j) · ${locationRef}`}
          className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 transition hover:bg-[var(--hw-subtle)] disabled:cursor-not-allowed disabled:opacity-35"
        >
          <IconArrowDown className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          aria-pressed={isReviewed}
          aria-label={isReviewed ? "Unapprove change" : "Approve change"}
          title={isReviewed ? "Hunk approved — click to unmark (r)" : "Approve hunk and jump to next (r)"}
          onClick={handleToggleApprove}
          className={`inline-flex h-6 w-6 items-center justify-center rounded-md border transition ${
            isReviewed
              ? "border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
              : "border-[var(--hw-border)] bg-[var(--hw-card)] text-emerald-700 hover:border-emerald-400 hover:bg-emerald-50"
          }`}
        >
          <IconCheck className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="change-navigator"
      role="region"
      aria-label="Change navigator"
      className={`flex shrink-0 items-center justify-between gap-2 border-t border-[var(--hw-border)] bg-[var(--hw-chrome)] px-4 py-1.5 text-xs ${
        docked ? "" : "sticky bottom-0 z-20"
      }`}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span
          title={fullLocationTitle}
          className="font-mono text-[11px] font-semibold text-slate-700"
        >
          {activeIndex + 1}/{hunks.length}
        </span>
        <span className="hidden truncate font-mono text-[11px] text-slate-500 sm:inline">
          {locationRef}
        </span>
        <button
          type="button"
          onClick={stepPrev}
          disabled={!canStep}
          aria-label="Previous change"
          title={`Previous change (k) · ${locationRef}`}
          className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 transition hover:bg-[var(--hw-subtle)] disabled:cursor-not-allowed disabled:opacity-35"
        >
          <IconArrowUp className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={stepNext}
          disabled={!canStep}
          aria-label="Next change"
          title={`Next change (j) · ${locationRef}`}
          className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 transition hover:bg-[var(--hw-subtle)] disabled:cursor-not-allowed disabled:opacity-35"
        >
          <IconArrowDown className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => onOpenNote(current.hunk.id)}
          aria-label="Add note to change"
          title="Add review note (n)"
          className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 text-[11px] font-medium text-slate-700 transition hover:bg-[var(--hw-subtle)]"
        >
          <IconComment className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Note</span>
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
          className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 text-[11px] font-medium text-[var(--hw-accent-text)] transition hover:bg-[var(--hw-accent-soft)] disabled:cursor-not-allowed disabled:opacity-35"
        >
          <IconSparkles className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Explain</span>
        </button>

        <button
          type="button"
          aria-pressed={isReviewed}
          aria-label={isReviewed ? "Unapprove change" : "Approve change"}
          title={isReviewed ? "Approved — click to unmark (r)" : "Approve change and jump to next (r)"}
          onClick={handleToggleApprove}
          className={`inline-flex h-6 items-center gap-1 rounded-md border px-2.5 text-[11px] font-semibold transition ${
            isReviewed
              ? "border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
              : "border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-700"
          }`}
        >
          <IconCheck className="h-3.5 w-3.5" />
          <span>{isReviewed ? "Approved" : "Approve"}</span>
        </button>
      </div>
    </div>
  );
}
