import { useState } from "react";
import type { HunkEntry, ReviewNote, SessionResponse } from "../../types/api";
import { Dialog, Disclosure } from "../ui";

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
  const lineRange = note.line_start === null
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
      // Notes are anchored to new-side line numbers of their review's diff on both sides.
      const start = hunk.new_start;
      const count = hunk.new_count;
      const end = start + Math.max(count - 1, 0);
      return note.line_start! <= end && noteEnd >= start;
    });
    if (overlapping.length > 0) return { matches: overlapping, relation: "location" };
  }
  return { matches: sameFile, relation: sameFile.length > 0 ? "file" : null };
}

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
  const beforeHunks = collectHunks(original);
  const afterHunks = collectHunks(verification);
  const addedHunks = [...afterHunks.values()].filter((hunk) => !beforeHunks.has(hunk.key));
  const removedHunks = [...beforeHunks.values()].filter((hunk) => !afterHunks.has(hunk.key));
  const unchangedHunks = [...afterHunks.keys()].filter((key) => beforeHunks.has(key)).length;
  const notes = compareNotes(original, verification);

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
      className="w-full max-w-3xl rounded-lg border border-slate-200 bg-white p-0 shadow-xl"
    >
      <section
        aria-labelledby="version-comparison-title"
        className="flex max-h-[85vh] w-full flex-col overflow-hidden bg-white"
      >
        <header className="flex items-start justify-between gap-4 border-b border-slate-200 px-4 py-3">
          <div className="min-w-0">
            <h2 id="version-comparison-title" className="font-semibold text-slate-900">
              Verification comparison
            </h2>
            <p className="mt-1 truncate text-xs text-slate-600">
              {original.title} <span aria-hidden="true">→</span> {verification.title}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close comparison"
            className="rounded px-2 py-1 text-sm text-slate-600 hover:bg-slate-100"
          >
            Close
          </button>
        </header>
        <div className="overflow-y-auto p-4 text-sm">
          <section aria-label="Hunk changes">
            <h3 className="font-semibold text-slate-800">Changed hunks</h3>
            <p className="mt-1 text-slate-600">
              {addedHunks.length} added · {removedHunks.length} removed · {unchangedHunks} unchanged
            </p>
            {addedHunks.length + removedHunks.length > 0 && (
              <ul className="mt-2 space-y-1">
                {addedHunks.map((hunk) => (
                  <li key={`added-${hunk.key}`} className="rounded border border-emerald-100 p-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-emerald-800">
                        Added · {hunk.file_path} · {hunk.header || `line ${hunk.new_start}`}
                      </span>
                      {onOpenVerificationHunk && (
                        <button
                          type="button"
                          onClick={() => onOpenVerificationHunk(hunk.id)}
                          className="rounded border border-emerald-200 bg-white px-2 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-50"
                        >
                          Open in verification
                        </button>
                      )}
                    </div>
                    {hunk.lines.length > 0 && (
                      <Disclosure
                        title="Preview hunk"
                        className="mt-2"
                        triggerClassName="normal-case tracking-normal text-xs font-medium text-[var(--hw-text-secondary)] hover:text-[var(--hw-text)]"
                      >
                        <pre className="mt-2 max-h-48 overflow-auto rounded bg-slate-950 p-2 font-mono text-xs leading-5 text-slate-100">
                          {hunk.lines.join("\n")}
                        </pre>
                      </Disclosure>
                    )}
                  </li>
                ))}
                {removedHunks.map((hunk) => (
                  <li key={`removed-${hunk.key}`} className="rounded border border-[var(--hw-danger-border)] p-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[var(--hw-danger-text)]">
                        Removed · {hunk.file_path} · {hunk.header || `line ${hunk.old_start}`}
                      </span>
                      {onOpenOriginalHunk && (
                        <button
                          type="button"
                          onClick={() => onOpenOriginalHunk(hunk.id)}
                          className="rounded border border-[var(--hw-danger-border)] bg-[var(--hw-card)] px-2 py-1 text-xs font-medium text-[var(--hw-danger-text)] hover:bg-[var(--hw-danger-bg)]"
                        >
                          Open in original
                        </button>
                      )}
                    </div>
                    {hunk.lines.length > 0 && (
                      <Disclosure
                        title="Preview hunk"
                        className="mt-2"
                        triggerClassName="normal-case tracking-normal text-xs font-medium text-[var(--hw-text-secondary)] hover:text-[var(--hw-text)]"
                      >
                        <pre className="mt-2 max-h-48 overflow-auto rounded bg-slate-950 p-2 font-mono text-xs leading-5 text-slate-100">
                          {hunk.lines.join("\n")}
                        </pre>
                      </Disclosure>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section aria-label="Note changes" className="mt-5 border-t border-slate-100 pt-4">
            <h3 className="font-semibold text-slate-800">Notes and verification hunks</h3>
            {actionError && <p role="alert" className="mt-2 text-rose-700">{actionError}</p>}
            {notes.length === 0 ? (
              <p className="mt-1 text-slate-600">Neither review contains notes.</p>
            ) : (
              <ul className="mt-2 space-y-2">
                {notes.map(({ status, note, original: before, verification: after }) => {
                  const relatedSides = [
                    {
                      key: "original",
                      label: "Original",
                      note: before,
                      hunks: before ? relatedHunks(before, beforeHunks) : null,
                      onOpen: onOpenOriginalHunk,
                    },
                    {
                      key: "verification",
                      label: "Verification",
                      note: after,
                      hunks: after ? relatedHunks(after, afterHunks) : null,
                      onOpen: onOpenVerificationHunk,
                    },
                  ];
                  const isResolved = Boolean(after?.resolved);
                  const bodyChanged = Boolean(before && after && before.body !== after.body);
                  const locationChanged = Boolean(
                    before && after &&
                    (before.file_path !== after.file_path ||
                      before.line_start !== after.line_start ||
                      before.line_end !== after.line_end)
                  );
                  const severityChanged = Boolean(
                    before && after && before.severity !== after.severity
                  );
                  const relationLabel = {
                    content: "Matched by unchanged content",
                    hunk: "Matched by hunk ID",
                    location: "Matched by line overlap",
                    file: "Possible related hunks in the same file",
                  } as const;
                  return (
                  <li key={note.id} className="rounded border border-slate-200 p-2">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <p className="font-medium text-slate-800">
                          {status === "unchanged" ? "No note change" : status[0].toUpperCase() + status.slice(1)}
                          {note.file_path ? ` · ${note.file_path}` : ""}
                          {note.line_start ? `:${note.line_start}` : ""}
                        </p>
                        {bodyChanged ? (
                          <div className="mt-1 space-y-1">
                            <p className="whitespace-pre-wrap text-slate-600">
                              <span className="font-medium text-slate-500">Original: </span>
                              {before?.body}
                            </p>
                            <p className="whitespace-pre-wrap text-slate-600">
                              <span className="font-medium text-slate-500">Verification: </span>
                              {after?.body}
                            </p>
                          </div>
                        ) : (
                          <p className="mt-1 whitespace-pre-wrap text-slate-600">{note.body}</p>
                        )}
                        {locationChanged && before && after && (
                          <div className="mt-1 text-xs text-slate-600">
                            <p>Original location: {noteLocation(before)}</p>
                            <p>Verification location: {noteLocation(after)}</p>
                          </div>
                        )}
                        {severityChanged && before && after && (
                          <div className="mt-1 text-xs text-slate-600">
                            <p>Original severity: {before.severity ?? "unspecified"}</p>
                            <p>Verification severity: {after.severity ?? "unspecified"}</p>
                          </div>
                        )}
                      </div>
                      {isResolved && (
                        <span className="rounded bg-emerald-50 px-2 py-1 text-xs font-medium text-emerald-800">
                          Verified
                        </span>
                      )}
                      {onSetVerificationNoteResolved && after && (
                        <button
                          type="button"
                          disabled={verifyingNoteId !== null}
                          onClick={() => void setNoteResolved(after.id, !isResolved)}
                          className={`shrink-0 rounded px-2.5 py-1 text-xs font-semibold disabled:opacity-50 ${
                            isResolved
                              ? "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                              : "bg-emerald-700 text-white hover:bg-emerald-800"
                          }`}
                        >
                          {verifyingNoteId === after.id
                            ? isResolved ? "Reopening…" : "Marking…"
                            : isResolved ? "Reopen" : "Mark verified"}
                        </button>
                      )}
                    </div>
                    <p className="mt-2 text-[11px] text-slate-500">
                      Original: {before ? (before.resolved ? "resolved" : "unresolved") : "not present"}
                      {" · "}
                      Verification: {after ? (after.resolved ? "resolved" : "unresolved") : "not present"}
                    </p>
                    <div className="mt-2 grid gap-2 sm:grid-cols-2">
                      {relatedSides.map(({ key, label, hunks: related, onOpen }) => (
                        <div key={key} className="rounded bg-slate-50 p-2">
                          <p className="text-[11px] font-semibold text-slate-600">{label}</p>
                          {related && related.matches.length > 0 ? (
                            <>
                              <p className="mt-1 text-[11px] text-slate-500">
                                {relationLabel[related.relation ?? "file"]}
                              </p>
                              <ul className="mt-1 space-y-1">
                                {related.matches.map((hunk) => (
                                  <li key={hunk.key} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                                    <span className="text-slate-700">
                                      {hunk.file_path} · {hunk.header || `line ${hunk.new_start}`}
                                    </span>
                                    {onOpen && (
                                      <button
                                        type="button"
                                        onClick={() => onOpen(hunk.id)}
                                        className="rounded border border-sky-200 bg-white px-2 py-1 font-medium text-sky-800 hover:bg-sky-50"
                                      >
                                        Open in {key}
                                      </button>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            </>
                          ) : (
                            <p className="mt-1 text-[11px] text-slate-500">
                              {related ? "No hunk matched this note’s file or location." : "Note not present."}
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      </section>
    </Dialog>
  );
}
