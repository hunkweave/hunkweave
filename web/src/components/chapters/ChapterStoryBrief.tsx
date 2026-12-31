import { hunkRefLabel } from "../../lib/diff";
import { renderInline } from "../../lib/markdown";
import type {
  Chapter,
  ExternalCallerGroup,
  FileEntry,
  HunkEntry,
  ReviewNoteDraft,
  SpecTraceItem,
} from "../../types/api";
import { Checkbox } from "../ui";
import {
  IconAlertTriangle,
  IconChevronDown,
  IconChevronUp,
  IconComment,
} from "../ui/Icons";

const SPEC_STATUS: Record<string, string> = {
  covered: "border-emerald-200 bg-emerald-50 text-emerald-800",
  partial: "border-amber-200 bg-amber-50 text-amber-800",
  missing: "border-rose-200 bg-rose-50 text-rose-800",
};

export interface StoryBriefToggleButtonProps {
  open: boolean;
  onToggle: () => void;
  className?: string;
}

/** Shared editorial toggle button for expanding/collapsing a chapter's story brief. */
export function StoryBriefToggleButton({
  open,
  onToggle,
  className = "",
}: StoryBriefToggleButtonProps) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className={`inline-flex h-7 items-center gap-1 rounded-md border border-[var(--hw-border)] bg-[var(--hw-accent-soft)] px-2 text-[11px] font-medium text-[var(--hw-accent-text)] transition hover:opacity-85 ${className}`}
      title={open ? "Collapse story brief" : "Expand story brief"}
    >
      <span>Story brief</span>
      {open ? (
        <IconChevronUp className="h-3.5 w-3.5" />
      ) : (
        <IconChevronDown className="h-3.5 w-3.5" />
      )}
    </button>
  );
}

export interface ChapterStoryBriefProps {
  chapter: Chapter;
  isFallback: boolean;
  overview: string;
  specItems: SpecTraceItem[];
  hunksById: Map<string, { hunk: HunkEntry; file: FileEntry }>;
  verifiedChecks: Set<string>;
  checksOpen: boolean;
  onToggleChecksOpen: () => void;
  onToggleVerifiedCheck: (id: string) => void;
  onSelectHunk: (hunkId: string, scroll?: boolean) => void;
  onCreateNote: (draft: ReviewNoteDraft) => Promise<void>;
  externalCallers?: ExternalCallerGroup[];
  onOpenExternalCaller?: (repoId: string, filePath: string, line: number) => void;
}

/**
 * Shared chapter brief content rendered identically in both Main and Focus review modes:
 * summary, spec badges, key decisions, convention drift alerts, and Verify This checklist.
 */
export function ChapterStoryBrief({
  chapter,
  isFallback,
  overview,
  specItems,
  hunksById,
  verifiedChecks,
  checksOpen,
  onToggleChecksOpen,
  onToggleVerifiedCheck,
  onSelectHunk,
  onCreateNote,
  externalCallers = [],
  onOpenExternalCaller,
}: ChapterStoryBriefProps) {
  return (
    <>
      {isFallback && overview && (
        <p className="mt-2 text-sm leading-relaxed text-slate-700">{renderInline(overview)}</p>
      )}
      {chapter.summary && (
        <p className="mt-2 text-sm leading-relaxed text-slate-700">{renderInline(chapter.summary)}</p>
      )}

      {specItems.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Spec</span>
          {specItems.map((spec) => (
            <span
              key={spec.requirement}
              className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-xs ${
                SPEC_STATUS[spec.status] ?? "border-[var(--hw-border)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
              }`}
            >
              {spec.requirement}
              <span className="text-[10px] uppercase opacity-80">{spec.status}</span>
            </span>
          ))}
        </div>
      )}

      {chapter.key_decisions.length > 0 && (
        <div className="mt-3">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            Key decisions to check
          </div>
          <div className="mt-1.5 grid gap-2 md:grid-cols-2 2xl:grid-cols-3">
            {chapter.key_decisions.map((card, idx) => (
              <div
                key={`${card.title}-${idx}`}
                className="rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-2.5"
              >
                <div className="text-xs font-semibold text-[var(--hw-text)]">{renderInline(card.title)}</div>
                <p className="mt-1 text-xs leading-relaxed text-[var(--hw-text-secondary)]">{renderInline(card.rationale)}</p>
                {card.hunk_ids.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {card.hunk_ids.map((hunkId) => {
                      const match = hunksById.get(hunkId);
                      if (!match) return null;
                      return (
                        <button
                          key={hunkId}
                          type="button"
                          title={match.file.rel_path}
                          onClick={() => onSelectHunk(hunkId, true)}
                          className="rounded border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--hw-accent-text)] hover:border-[var(--hw-accent)] hover:bg-[var(--hw-accent-soft)]"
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
        </div>
      )}

      {Boolean(chapter.drift_alerts?.length) && (
        <div className="mt-3 space-y-1.5">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-amber-800">
            <IconAlertTriangle className="h-3.5 w-3.5" />
            <span>Convention Drift Alerts ({chapter.drift_alerts!.length})</span>
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            {chapter.drift_alerts!.map((alert, idx) => (
              <div
                key={`${alert.title}-${idx}`}
                className="rounded-lg border border-[var(--hw-warning-border)] bg-[var(--hw-warning-bg)] p-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-amber-950">{alert.title}</span>
                  {alert.rule_source && (
                    <span className="rounded border border-amber-300 bg-white px-1.5 py-0.5 font-mono text-[10px] text-amber-800">
                      {alert.rule_source}
                    </span>
                  )}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-amber-900">{alert.detail}</p>
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-1">
                    {alert.hunk_ids.map((hunkId) => {
                      const match = hunksById.get(hunkId);
                      if (!match) return null;
                      return (
                        <button
                          key={hunkId}
                          type="button"
                          onClick={() => onSelectHunk(hunkId, true)}
                          className="rounded border border-amber-300 bg-white px-1.5 py-0.5 font-mono text-[10px] text-amber-900 hover:bg-amber-100"
                        >
                          {hunkRefLabel(match.file, match.hunk)}
                        </button>
                      );
                    })}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const firstMatch = alert.hunk_ids
                        .map((id) => hunksById.get(id))
                        .find(Boolean);
                      void onCreateNote({
                        chapter_id: chapter.id,
                        hunk_id: firstMatch?.hunk.id ?? null,
                        content_hash: firstMatch?.hunk.content_hash ?? null,
                        repo_id: firstMatch?.file.repo_id ?? null,
                        file_path: firstMatch?.file.rel_path ?? null,
                        line_start: firstMatch?.hunk.new_start ?? null,
                        body: `[Drift: ${alert.rule_source || "conventions"}] ${alert.title} — ${alert.detail}`,
                        severity: "warning",
                      });
                    }}
                    className="inline-flex items-center gap-1 rounded border border-amber-300 bg-white px-2 py-0.5 text-[10px] font-medium text-amber-900 hover:bg-amber-100"
                  >
                    <IconComment className="h-3 w-3" />
                    <span>Flag as Note</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {externalCallers.length > 0 && (
        <div
          data-testid="blast-radius-card"
          className="mt-3 space-y-2 rounded-lg border border-[var(--hw-warning-border)] bg-[var(--hw-warning-bg)] p-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--hw-warning-text)]">
              <IconAlertTriangle className="h-3.5 w-3.5" />
              <span>
                External Callers Outside This Diff (
                {externalCallers.reduce((sum, g) => sum + g.callers.length, 0)})
              </span>
            </span>
            <span className="rounded border border-[var(--hw-warning-border)] bg-[var(--hw-card)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--hw-warning-text)]">
              SQLite index
            </span>
          </div>
          <div className="space-y-2">
            {externalCallers.map((group) => (
              <div key={`${group.repo_id}:${group.symbol}`} className="space-y-1">
                <div className="text-[11.5px] text-[var(--hw-text-secondary)]">
                  Modified symbol{" "}
                  <code className="rounded bg-[var(--hw-card)] px-1 font-mono text-[11px] font-semibold text-[var(--hw-text)]">
                    {group.symbol}
                  </code>{" "}
                  has {group.callers.length} caller{group.callers.length === 1 ? "" : "s"} outside
                  this diff:
                </div>
                <ul className="space-y-1">
                  {group.callers.slice(0, 6).map((caller) => (
                    <li
                      key={`${caller.repo_id}:${caller.file_path}:${caller.line}`}
                      className="flex items-center justify-between gap-2 rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 py-1 font-mono text-[11px]"
                    >
                      <span className="shrink-0 font-semibold text-[var(--hw-accent-text)]">
                        {caller.file_path}:{caller.line}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[var(--hw-text-secondary)]">
                        {caller.snippet}
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        {onOpenExternalCaller && (
                          <button
                            type="button"
                            onClick={() =>
                              onOpenExternalCaller(caller.repo_id, caller.file_path, caller.line)
                            }
                            className="rounded border border-[var(--hw-border-strong)] bg-[var(--hw-subtle)] px-1.5 py-0.5 font-sans text-[10px] font-medium text-[var(--hw-text)] hover:bg-[var(--hw-card)]"
                          >
                            Open in IDE
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            void onCreateNote({
                              chapter_id: chapter.id,
                              hunk_id: null,
                              content_hash: null,
                              repo_id: group.repo_id,
                              file_path: group.defined_in,
                              line_start: null,
                              body: `[Blast radius] Verify external caller \`${caller.file_path}:${caller.line}\` for modified \`${group.symbol}\`: \`${caller.snippet}\``,
                              severity: "warning",
                            })
                          }
                          className="inline-flex items-center gap-1 rounded border border-[var(--hw-border-strong)] bg-[var(--hw-subtle)] px-1.5 py-0.5 font-sans text-[10px] font-medium text-[var(--hw-text)] hover:bg-[var(--hw-card)]"
                        >
                          <IconComment className="h-2.5 w-2.5" />
                          <span>Note</span>
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      )}

      {Boolean(chapter.verification_questions?.length) && (
        <div className="mt-3 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-subtle)]/70 p-2.5">
          <button
            type="button"
            aria-expanded={checksOpen}
            onClick={onToggleChecksOpen}
            className="flex w-full items-center justify-between gap-2 text-left"
          >
            <span className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
              <span>Verify This</span>
              <span className="rounded-full bg-[var(--hw-card)] px-2 py-0.5 font-mono text-[10px] text-[var(--hw-accent-text)] ring-1 ring-[var(--hw-border)]">
                {chapter.verification_questions!.filter((q) => verifiedChecks.has(q.id)).length}/
                {chapter.verification_questions!.length} verified
              </span>
            </span>
            {checksOpen ? (
              <IconChevronUp className="h-3.5 w-3.5 text-slate-500" />
            ) : (
              <IconChevronDown className="h-3.5 w-3.5 text-slate-500" />
            )}
          </button>
          {checksOpen && (
            <ul className="mt-2 space-y-1.5">
              {chapter.verification_questions!.map((q) => {
                const checked = verifiedChecks.has(q.id);
                return (
                  <li
                    key={q.id}
                    className={`flex flex-wrap items-start justify-between gap-2 rounded-md border p-2 transition ${
                      checked
                        ? "border-emerald-200 bg-emerald-50/50"
                        : "border-[var(--hw-border)] bg-[var(--hw-card)]"
                    }`}
                  >
                    <Checkbox
                      checked={checked}
                      onChange={() => onToggleVerifiedCheck(q.id)}
                      label={
                        <span className={checked ? "text-[var(--hw-muted)] line-through" : "text-[var(--hw-text)]"}>
                          {q.question}
                        </span>
                      }
                      className="min-w-0 flex-1 items-start"
                    />
                    <div className="flex shrink-0 items-center gap-1.5">
                      {q.risk_area && (
                        <span className="rounded bg-[var(--hw-subtle)] px-1.5 py-0.5 text-[10px] font-medium uppercase text-slate-600">
                          {q.risk_area}
                        </span>
                      )}
                      {q.hunk_ids.slice(0, 2).map((hunkId) => {
                        const match = hunksById.get(hunkId);
                        if (!match) return null;
                        return (
                          <button
                            key={hunkId}
                            type="button"
                            onClick={() => onSelectHunk(hunkId, true)}
                            className="rounded border border-[var(--hw-border)] bg-[var(--hw-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--hw-accent-text)] hover:border-[var(--hw-accent)]"
                          >
                            {hunkRefLabel(match.file, match.hunk)}
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        onClick={() => {
                          const firstMatch = q.hunk_ids
                            .map((id) => hunksById.get(id))
                            .find(Boolean);
                          void onCreateNote({
                            chapter_id: chapter.id,
                            hunk_id: firstMatch?.hunk.id ?? null,
                            content_hash: firstMatch?.hunk.content_hash ?? null,
                            repo_id: firstMatch?.file.repo_id ?? null,
                            file_path: firstMatch?.file.rel_path ?? null,
                            line_start: firstMatch?.hunk.new_start ?? null,
                            body: `[Check] ${q.question}`,
                            severity: "suggestion",
                          });
                        }}
                        className="inline-flex items-center gap-1 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-1.5 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-[var(--hw-subtle)]"
                      >
                        <IconComment className="h-3 w-3" />
                        <span>Flag</span>
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </>
  );
}
