import { useMemo, useState } from "react";
import {
  diffCodeLines,
  extractPostSideLines,
  hunkToVersionDiffLines,
  pairChangedHunks,
  type VersionDiffLine,
} from "../../lib/versionDiff";
import type { HunkEntry, ReviewNote, SessionResponse } from "../../types/api";
import { Badge, Button, Dialog, EmptyState, InlineAlert, PanelHeader, Tabs } from "../ui";
import { IconX } from "../ui/Icons";

interface VersionComparisonModalProps {
  original: SessionResponse;
  verification: SessionResponse;
  onClose: () => void;
  onSetVerificationNoteResolved?: (noteId: string, resolved: boolean) => Promise<void>;
  onOpenOriginalHunk?: (hunkId: string) => void;
  onOpenVerificationHunk?: (hunkId: string) => void;
}

interface LocatedHunk extends HunkEntry {
  key: string;
}

type ComparedNote = {
  note: ReviewNote;
  original: ReviewNote | null;
  verification: ReviewNote | null;
  status: "unchanged" | "added" | "removed" | "updated" | "resolved";
};

function collectHunks(session: SessionResponse): Map<string, LocatedHunk> {
  const hunks = new Map<string, LocatedHunk>();
  const counts = new Map<string, number>();
  for (const file of session.ledger.files) {
    for (const hunk of file.hunks) {
      const baseKey = `${hunk.repo_id}\0${hunk.file_path}\0${hunk.content_hash}`;
      const occurrence = counts.get(baseKey) ?? 0;
      counts.set(baseKey, occurrence + 1);
      const key = `${baseKey}\0${occurrence}`;
      hunks.set(key, { ...hunk, key });
    }
  }
  return hunks;
}

function collectNotes(session: SessionResponse): Map<string, ReviewNote> {
  return new Map(
    [...session.notes, ...session.changed_notes].map((note) => [
      note.origin_note_id ?? note.id,
      note,
    ])
  );
}

function noteLocation(note: ReviewNote): string {
  if (!note.file_path) return "Unlocated";
  const lineRange =
    note.line_start === null
      ? ""
      : note.line_end !== null && note.line_end !== note.line_start
        ? `:${note.line_start}-${note.line_end}`
        : `:${note.line_start}`;
  return `${note.file_path}${lineRange}`;
}

function compareNotes(original: SessionResponse, verification: SessionResponse): ComparedNote[] {
  const before = collectNotes(original);
  const after = collectNotes(verification);
  const compared: ComparedNote[] = [];

  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(id) ?? null;
    const current = after.get(id) ?? null;
    const note = current ?? previous;
    if (!note) continue;
    const status: ComparedNote["status"] = !previous
      ? "added"
      : !current
        ? "removed"
        : !previous.resolved && current.resolved
          ? "resolved"
          : previous.body !== current.body ||
              previous.resolved !== current.resolved ||
              previous.file_path !== current.file_path ||
              previous.line_start !== current.line_start ||
              previous.line_end !== current.line_end ||
              previous.severity !== current.severity
            ? "updated"
            : "unchanged";
    compared.push({ note, original: previous, verification: current, status });
  }
  return compared;
}

type HunkRelation = "content" | "hunk" | "location" | "file" | null;

interface RelatedHunks {
  matches: LocatedHunk[];
  relation: HunkRelation;
}

function relatedHunks(
  note: ReviewNote,
  hunks: Map<string, LocatedHunk>
): RelatedHunks {
  const all = [...hunks.values()];
  if (!note.file_path) return { matches: [], relation: null };
  const sameFile = all.filter(
    (hunk) =>
      (note.repo_id === null || hunk.repo_id === note.repo_id) &&
      hunk.file_path === note.file_path
  );
  if (note.content_hash) {
    const exact = sameFile.filter((hunk) => hunk.content_hash === note.content_hash);
    if (exact.length > 0) return { matches: exact, relation: "content" };
  }
  if (note.hunk_id) {
    const exact = sameFile.filter((hunk) => hunk.id === note.hunk_id);
    if (exact.length > 0) return { matches: exact, relation: "hunk" };
  }
  if (note.line_start !== null) {
    const noteEnd = note.line_end ?? note.line_start;
    const overlapping = sameFile.filter((hunk) => {
      const start = hunk.new_start;
      const count = hunk.new_count;
      const end = start + Math.max(count - 1, 0);
      return note.line_start! <= end && noteEnd >= start;
    });
    if (overlapping.length > 0) return { matches: overlapping, relation: "location" };
  }
  return { matches: sameFile, relation: sameFile.length > 0 ? "file" : null };
}

function InlineDiffBlock({ lines }: { lines: VersionDiffLine[] }) {
  if (lines.length === 0) return null;
  return (
    <div className="overflow-x-auto rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] font-mono text-[11px] leading-5">
      {lines.map((row, idx) => {
        const bg =
          row.kind === "add"
            ? "var(--hw-success-bg)"
            : row.kind === "del"
            ? "var(--hw-danger-bg)"
            : "transparent";
        const fg =
          row.kind === "add"
            ? "var(--hw-success-text)"
            : row.kind === "del"
            ? "var(--hw-danger-text)"
            : "var(--hw-text)";
        const sym = row.kind === "add" ? "+" : row.kind === "del" ? "-" : " ";
        const ln = row.newLine ?? row.oldLine ?? "";
        return (
          <div
            key={`${idx}-${row.kind}-${ln}`}
            className="flex whitespace-pre px-2"
            style={{ backgroundColor: bg, color: fg }}
          >
            <span className="w-8 shrink-0 select-none pr-2 text-right tabular-nums opacity-65">
              {ln}
            </span>
            <span className="w-3.5 shrink-0 select-none font-semibold">{sym}</span>
            <span>{sym === " " ? row.text : `${row.text}`}</span>
          </div>
        );
      })}
    </div>
  );
}

const RELATION_LABEL = {
  content: "Matched by unchanged content",
  hunk: "Matched by hunk ID",
  location: "Matched by line overlap",
  file: "Possible related hunks in the same file",
} as const;

/**
 * Redesigned Verification Comparison modal (`NR-002`): note-first tab with inline before/after
 * line diffs, paired modified hunks instead of raw added/removed dumps, and in-place verification.
 */
export function VersionComparisonModal({
  original,
  verification,
  onClose,
  onSetVerificationNoteResolved,
  onOpenOriginalHunk,
  onOpenVerificationHunk,
}: VersionComparisonModalProps) {
  const [verifyingNoteId, setVerifyingNoteId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const beforeHunks = useMemo(() => collectHunks(original), [original]);
  const afterHunks = useMemo(() => collectHunks(verification), [verification]);
  const paired = useMemo(
    () => pairChangedHunks(original, verification),
    [original, verification]
  );
  const notes = useMemo(
    () => compareNotes(original, verification),
    [original, verification]
  );

  const [activeTab, setActiveTab] = useState<"notes" | "code">(() =>
    notes.length > 0 ? "notes" : "code"
  );

  const modifiedCount = paired.changes.filter((c) => c.kind === "modified").length;
  const addedCount = paired.changes.filter((c) => c.kind === "added").length;
  const removedCount = paired.changes.filter((c) => c.kind === "removed").length;
  const verifiedCount = notes.filter((n) => Boolean(n.verification?.resolved)).length;

  const setNoteResolved = async (noteId: string, resolved: boolean) => {
    if (!onSetVerificationNoteResolved) return;
    setVerifyingNoteId(noteId);
    setActionError(null);
    try {
      await onSetVerificationNoteResolved(noteId, resolved);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setVerifyingNoteId(null);
    }
  };

  return (
    <Dialog
      open
      label="Verification comparison"
      onClose={onClose}
      className="w-full max-w-4xl overflow-hidden rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-card)] p-0 shadow-2xl"
    >
      <section
        aria-labelledby="version-comparison-title"
        className="flex max-h-[86vh] w-full flex-col overflow-hidden bg-[var(--hw-card)] text-xs text-[var(--hw-text)]"
      >
        <PanelHeader
          title={
            <span id="version-comparison-title" className="inline-flex items-center gap-2">
              <span>Verification comparison</span>
              <Badge tone="neutral" mono>
                v1 → v2
              </Badge>
            </span>
          }
          subtitle={`${original.title} → ${verification.title}`}
          actions={
            <>
              {notes.length > 0 && (
                <Badge tone={verifiedCount === notes.length ? "success" : "warning"} mono>
                  {verifiedCount}/{notes.length} verified
                </Badge>
              )}
              <Button
                variant="icon"
                size="sm"
                aria-label="Close comparison"
                title="Close comparison"
                shortcut="Esc"
                onClick={onClose}
              >
                <IconX className="h-4 w-4" />
              </Button>
            </>
          }
        />

        <div className="bg-[var(--hw-card)] px-4">
          <Tabs
            ariaLabel="Comparison sections"
            value={activeTab}
            onChange={setActiveTab}
            items={[
              { value: "notes", label: `Notes & Fixes (${notes.length})` },
              { value: "code", label: `Changed Code (${paired.changes.length})` },
            ]}
          />
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto bg-[var(--hw-canvas)] p-4">
          {activeTab === "notes" ? (
            <section aria-label="Note changes" className="space-y-3">
              {actionError && <InlineAlert tone="danger">{actionError}</InlineAlert>}
              {notes.length === 0 ? (
                <EmptyState
                  title="No review notes"
                  description="Neither review version contains notes to verify."
                />
              ) : (
                <ul className="space-y-3">
                  {notes.map(({ status, note, original: before, verification: after }) => {
                    const beforeRel = before ? relatedHunks(before, beforeHunks) : null;
                    const afterRel = after ? relatedHunks(after, afterHunks) : null;
                    const isResolved = Boolean(after?.resolved);
                    const bodyChanged = Boolean(before && after && before.body !== after.body);
                    const locationChanged = Boolean(
                      before &&
                        after &&
                        (before.file_path !== after.file_path ||
                          before.line_start !== after.line_start ||
                          before.line_end !== after.line_end)
                    );
                    const severityChanged = Boolean(
                      before && after && before.severity !== after.severity
                    );

                    const beforeMatch = beforeRel?.matches[0] ?? null;
                    const afterMatch = afterRel?.matches[0] ?? null;
                    const inlineDiff: VersionDiffLine[] =
                      beforeMatch && afterMatch
                        ? diffCodeLines(
                            extractPostSideLines(beforeMatch),
                            extractPostSideLines(afterMatch)
                          )
                        : afterMatch
                        ? hunkToVersionDiffLines(afterMatch, "add").slice(0, 10)
                        : beforeMatch
                        ? hunkToVersionDiffLines(beforeMatch, "del").slice(0, 10)
                        : [];
                    const codeChanged = inlineDiff.some((l) => l.kind !== "ctx");

                    return (
                      <li
                        key={note.id}
                        className="overflow-hidden rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)]"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[var(--hw-border)] px-3 py-2.5">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono font-semibold text-[var(--hw-text)]">
                                {status === "unchanged"
                                  ? "No note change"
                                  : status[0].toUpperCase() + status.slice(1)}
                                {note.file_path ? ` · ${note.file_path}` : ""}
                                {note.line_start ? `:${note.line_start}` : ""}
                              </span>
                              <Badge tone={codeChanged ? "success" : "warning"}>
                                {codeChanged ? "Code changed" : "Unchanged code"}
                              </Badge>
                              {isResolved && <Badge tone="success">Verified</Badge>}
                            </div>
                            {bodyChanged ? (
                              <div className="space-y-0.5 text-xs text-[var(--hw-text-secondary)]">
                                <p className="whitespace-pre-wrap">
                                  <span className="font-medium text-[var(--hw-muted)]">Original: </span>
                                  {before?.body}
                                </p>
                                <p className="whitespace-pre-wrap">
                                  <span className="font-medium text-[var(--hw-muted)]">Verification: </span>
                                  {after?.body}
                                </p>
                              </div>
                            ) : (
                              <p className="whitespace-pre-wrap text-xs text-[var(--hw-text-secondary)]">
                                {note.body}
                              </p>
                            )}
                            {locationChanged && before && after && (
                              <div className="text-[11px] text-[var(--hw-muted)]">
                                <p>Original location: {noteLocation(before)}</p>
                                <p>Verification location: {noteLocation(after)}</p>
                              </div>
                            )}
                            {severityChanged && before && after && (
                              <div className="text-[11px] text-[var(--hw-muted)]">
                                <p>Original severity: {before.severity ?? "unspecified"}</p>
                                <p>Verification severity: {after.severity ?? "unspecified"}</p>
                              </div>
                            )}
                          </div>
                          {onSetVerificationNoteResolved && after && (
                            <Button
                              variant={isResolved ? "secondary" : "primary"}
                              size="sm"
                              loading={verifyingNoteId === after.id}
                              disabled={verifyingNoteId !== null && verifyingNoteId !== after.id}
                              onClick={() => void setNoteResolved(after.id, !isResolved)}
                            >
                              {verifyingNoteId === after.id
                                ? isResolved
                                  ? "Reopening…"
                                  : "Marking…"
                                : isResolved
                                ? "Reopen"
                                : "Mark verified"}
                            </Button>
                          )}
                        </div>

                        {inlineDiff.length > 0 && (
                          <div className="bg-[var(--hw-subtle)] p-2.5">
                            <InlineDiffBlock lines={inlineDiff} />
                          </div>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hw-border)] bg-[var(--hw-chrome)] px-3 py-1.5 text-[11px] text-[var(--hw-muted)]">
                          <div className="flex flex-wrap items-center gap-3">
                            {beforeRel && beforeRel.matches.length > 0 && (
                              <span>{RELATION_LABEL[beforeRel.relation ?? "file"]}</span>
                            )}
                            {afterRel && afterRel.matches.length > 0 && (
                              <span>{RELATION_LABEL[afterRel.relation ?? "file"]}</span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {beforeMatch && onOpenOriginalHunk && (
                              <Button
                                variant="secondary"
                                size="xs"
                                onClick={() => onOpenOriginalHunk(beforeMatch.id)}
                              >
                                Open in original
                              </Button>
                            )}
                            {afterMatch && onOpenVerificationHunk && (
                              <Button
                                variant="secondary"
                                size="xs"
                                onClick={() => onOpenVerificationHunk(afterMatch.id)}
                              >
                                Open in verification
                              </Button>
                            )}
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          ) : (
            <section aria-label="Hunk changes" className="space-y-3">
              <p className="font-mono text-xs tabular-nums text-[var(--hw-muted)]">
                {modifiedCount} modified · {addedCount} added · {removedCount} removed ·{" "}
                {paired.unchangedCount} unchanged
              </p>
              {paired.changes.length === 0 ? (
                <EmptyState
                  title="Identical diffs"
                  description="All hunks match identically between Original and Verification."
                />
              ) : (
                <ul className="space-y-3">
                  {paired.changes.map((change) => (
                    <li
                      key={change.id}
                      className="overflow-hidden rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)]"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-3 py-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <Badge
                            tone={
                              change.kind === "added"
                                ? "success"
                                : change.kind === "removed"
                                ? "danger"
                                : "accent"
                            }
                          >
                            {change.kind === "modified"
                              ? "Modified"
                              : change.kind === "added"
                              ? "Added"
                              : "Removed"}
                          </Badge>
                          <span className="truncate font-mono text-xs font-medium text-[var(--hw-text)]">
                            {change.filePath}
                          </span>
                          <span className="hidden truncate font-mono text-[11px] text-[var(--hw-muted)] sm:inline">
                            {change.after?.header || change.before?.header || ""}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {change.before && onOpenOriginalHunk && (
                            <Button
                              variant="secondary"
                              size="xs"
                              onClick={() => onOpenOriginalHunk(change.before!.id)}
                            >
                              Open in original
                            </Button>
                          )}
                          {change.after && onOpenVerificationHunk && (
                            <Button
                              variant="secondary"
                              size="xs"
                              onClick={() => onOpenVerificationHunk(change.after!.id)}
                            >
                              Open in verification
                            </Button>
                          )}
                        </div>
                      </div>
                      <div className="bg-[var(--hw-subtle)] p-2.5">
                        <InlineDiffBlock lines={change.diffLines} />
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </div>
      </section>
    </Dialog>
  );
}
