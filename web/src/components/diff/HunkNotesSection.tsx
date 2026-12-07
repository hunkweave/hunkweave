import { useEffect, useRef, useState } from "react";
import type { FileEntry, HunkEntry, ReviewNote, ReviewNoteDraft } from "../../types/api";
import { hunkEndLine } from "../../lib/diff";
import { SEVERITY_STYLES } from "./diffCodeRender";

interface HunkNotesSectionProps {
  hunk: HunkEntry;
  file: FileEntry;
  attachedNotes: ReviewNote[];
  noteComposerOpen: boolean;
  noteRange: { start: number; end: number } | null;
  onClearNoteRange: () => void;
  onToggleNoteComposer: (open: boolean) => void;
  onCreateNote: (draft: ReviewNoteDraft) => Promise<void>;
  onToggleNoteResolved: (noteId: string, resolved: boolean) => Promise<void>;
  onDeleteNote: (noteId: string) => Promise<void>;
  onError: (msg: string | null) => void;
}

export function HunkNotesSection({
  hunk,
  file,
  attachedNotes,
  noteComposerOpen,
  noteRange,
  onClearNoteRange,
  onToggleNoteComposer,
  onCreateNote,
  onToggleNoteResolved,
  onDeleteNote,
  onError,
}: HunkNotesSectionProps) {
  const noteInputRef = useRef<HTMLTextAreaElement | null>(null);
  const [noteBody, setNoteBody] = useState("");
  const [noteSeverity, setNoteSeverity] = useState("suggestion");
  const [submittingNote, setSubmittingNote] = useState(false);

  useEffect(() => {
    if (noteComposerOpen) noteInputRef.current?.focus();
  }, [noteComposerOpen]);

  if (!noteComposerOpen && attachedNotes.length === 0) {
    return null;
  }

  const runNoteAction = async (action: () => Promise<void>, fallback: string) => {
    onError(null);
    try {
      await action();
    } catch (err) {
      onError(err instanceof Error ? err.message : fallback);
    }
  };

  const handleSaveNote = async (e?: { preventDefault: () => void }) => {
    e?.preventDefault();
    if (!noteBody.trim() || submittingNote) return;
    setSubmittingNote(true);
    onError(null);
    try {
      await onCreateNote({
        hunk_id: hunk.id,
        content_hash: hunk.content_hash,
        repo_id: file.repo_id,
        file_path: file.rel_path,
        line_start: noteRange?.start ?? hunk.new_start,
        line_end: noteRange?.end ?? hunkEndLine(hunk),
        body: noteBody.trim(),
        severity: noteSeverity,
      });
      setNoteBody("");
      onClearNoteRange();
      onToggleNoteComposer(false);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Failed to save note");
    } finally {
      setSubmittingNote(false);
    }
  };

  return (
    <div className="space-y-2 border-t border-slate-200 bg-slate-50 p-2.5">
      {attachedNotes.map((note) => (
        <div
          key={note.id}
          className={`rounded border p-2 text-xs ${
            note.resolved
              ? "border-slate-200 bg-white text-slate-500"
              : "border-amber-300 bg-amber-50/70 text-slate-900"
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5">
              <span
                className={`rounded border px-1.5 py-0.5 text-[10px] uppercase ${
                  SEVERITY_STYLES[note.severity ?? ""] ?? SEVERITY_STYLES.suggestion
                }`}
              >
                {note.severity ?? "note"}
              </span>
              {note.line_start !== null && (
                <span className="font-mono text-[11px] text-slate-500">
                  L{note.line_start}
                  {note.line_end !== null && note.line_end !== note.line_start ? `–${note.line_end}` : ""}
                </span>
              )}
              {note.resolved && <span className="text-[11px] font-medium text-emerald-700">resolved</span>}
            </span>
            <span className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  void runNoteAction(
                    () => onToggleNoteResolved(note.id, !note.resolved),
                    "Failed to update note"
                  )
                }
                className="text-sky-700 hover:underline"
              >
                {note.resolved ? "Reopen" : "Resolve"}
              </button>
              <button
                type="button"
                onClick={() => void runNoteAction(() => onDeleteNote(note.id), "Failed to delete note")}
                className="text-rose-700 hover:underline"
              >
                Delete
              </button>
            </span>
          </div>
          <p className="mt-1 whitespace-pre-wrap">{note.body}</p>
        </div>
      ))}

      {noteComposerOpen && (
        <form onSubmit={handleSaveNote} className="space-y-2 rounded border border-sky-300 bg-white p-2.5 shadow-xs">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={`note-${hunk.id}`} className="text-xs font-semibold text-slate-900">
              New review note
              <span className="ml-1.5 font-mono font-normal text-slate-500">
                L{noteRange?.start ?? hunk.new_start}–{noteRange?.end ?? hunkEndLine(hunk)}
              </span>
            </label>
            <select
              aria-label="Note severity"
              value={noteSeverity}
              onChange={(e) => setNoteSeverity(e.target.value)}
              className="rounded border border-slate-300 bg-white px-2 py-0.5 text-xs text-slate-800"
            >
              <option value="suggestion">suggestion</option>
              <option value="warning">warning</option>
              <option value="blocker">blocker</option>
            </select>
          </div>
          <textarea
            id={`note-${hunk.id}`}
            ref={noteInputRef}
            rows={3}
            value={noteBody}
            onChange={(e) => setNoteBody(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void handleSaveNote();
              }
            }}
            placeholder="Describe the issue, question or requested fix…"
            className="w-full rounded border border-slate-300 bg-white p-2 font-sans text-xs text-slate-900 placeholder:text-slate-400 focus:border-sky-500 focus:outline-none"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-slate-500">Ctrl/⌘ + Enter to save · Esc to cancel</span>
            <span className="flex gap-2">
              <button
                type="button"
                onClick={() => onToggleNoteComposer(false)}
                className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submittingNote || !noteBody.trim()}
                className="rounded bg-sky-600 px-3 py-1 text-xs font-medium text-white hover:bg-sky-700 disabled:opacity-50"
              >
                {submittingNote ? "Saving…" : "Save note"}
              </button>
            </span>
          </div>
        </form>
      )}
    </div>
  );
}
