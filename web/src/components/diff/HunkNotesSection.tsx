import { useEffect, useRef, useState } from "react";
import type { FileEntry, HunkEntry, ReviewNote, ReviewNoteDraft } from "../../types/api";
import { hunkEndLine } from "../../lib/diff";
import {
  IconAlertTriangle,
  IconCheck,
  IconCopy,
  IconLightbulb,
  IconOctagonAlert,
} from "../ui/Icons";
import { SEVERITY_STYLES } from "./diffCodeRender";

const SEVERITY_PILLS = [
  {
    value: "suggestion",
    label: "Suggestion",
    Icon: IconLightbulb,
    activeClass: "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]",
  },
  {
    value: "warning",
    label: "Warning",
    Icon: IconAlertTriangle,
    activeClass: "border-amber-400 bg-amber-50 text-amber-800",
  },
  {
    value: "blocker",
    label: "Blocker",
    Icon: IconOctagonAlert,
    activeClass: "border-rose-400 bg-rose-50 text-rose-800",
  },
] as const;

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
  onCopyNotePrompt?: (noteId: string) => Promise<void>;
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
  onCopyNotePrompt,
  onError,
}: HunkNotesSectionProps) {
  const noteInputRef = useRef<HTMLTextAreaElement | null>(null);
  const [noteBody, setNoteBody] = useState("");
  const [noteSeverity, setNoteSeverity] = useState("suggestion");
  const [submittingNote, setSubmittingNote] = useState(false);
  const [copiedNoteId, setCopiedNoteId] = useState<string | null>(null);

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

  const handleCopyPrompt = async (noteId: string) => {
    if (!onCopyNotePrompt) return;
    await runNoteAction(async () => {
      await onCopyNotePrompt(noteId);
      setCopiedNoteId(noteId);
      window.setTimeout(() => {
        setCopiedNoteId((curr) => (curr === noteId ? null : curr));
      }, 1500);
    }, "Failed to copy agent prompt");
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
    <div className="space-y-2 border-t border-[var(--hw-border)] bg-[var(--hw-subtle)]/60 p-2.5">
      {attachedNotes.map((note) => {
        const SevIcon =
          note.severity === "blocker"
            ? IconOctagonAlert
            : note.severity === "warning"
            ? IconAlertTriangle
            : IconLightbulb;
        return (
          <div
            key={note.id}
            className={`rounded-md border p-2.5 text-xs ${
              note.resolved
                ? "border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-500"
                : "border-amber-300 bg-amber-50/70 text-slate-900"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5">
                <span
                  className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                    SEVERITY_STYLES[note.severity ?? ""] ?? SEVERITY_STYLES.suggestion
                  }`}
                >
                  <SevIcon className="h-3 w-3" />
                  <span>{note.severity ?? "note"}</span>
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
                {onCopyNotePrompt && !note.resolved && (
                  <button
                    type="button"
                    onClick={() => void handleCopyPrompt(note.id)}
                    title="Copy focused AI agent fix prompt for this note"
                    className="inline-flex items-center gap-1 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-1.5 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-[var(--hw-subtle)]"
                  >
                    {copiedNoteId === note.id ? (
                      <>
                        <IconCheck className="h-3 w-3 text-emerald-600" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <IconCopy className="h-3 w-3" />
                        <span>Agent Prompt</span>
                      </>
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    void runNoteAction(
                      () => onToggleNoteResolved(note.id, !note.resolved),
                      "Failed to update note"
                    )
                  }
                  className="text-[var(--hw-accent-text)] hover:underline"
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
            <p className="mt-1.5 whitespace-pre-wrap">{note.body}</p>
          </div>
        );
      })}

      {noteComposerOpen && (
        <form
          onSubmit={handleSaveNote}
          className="space-y-2.5 rounded-lg border border-[var(--hw-accent)] bg-[var(--hw-card)] p-3 shadow-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={`note-${hunk.id}`} className="text-xs font-semibold text-slate-900">
              New review note
              <span className="ml-1.5 font-mono font-normal text-slate-500">
                L{noteRange?.start ?? hunk.new_start}–{noteRange?.end ?? hunkEndLine(hunk)}
              </span>
            </label>
            <div role="group" aria-label="Note severity" className="flex flex-wrap items-center gap-1">
              {SEVERITY_PILLS.map(({ value, label, Icon, activeClass }) => {
                const active = noteSeverity === value;
                return (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setNoteSeverity(value)}
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition ${
                      active
                        ? activeClass
                        : "border-[var(--hw-border)] bg-transparent text-slate-600 hover:bg-[var(--hw-subtle)]"
                    }`}
                  >
                    <Icon className="h-3 w-3" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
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
            className="w-full rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-canvas)] p-2 font-sans text-xs text-slate-900 placeholder:text-slate-400 focus:border-[var(--hw-accent)] focus:outline-none"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-slate-500">Ctrl/⌘ + Enter to save · Esc to cancel</span>
            <span className="flex gap-2">
              <button
                type="button"
                onClick={() => onToggleNoteComposer(false)}
                className="rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-2.5 py-1 text-xs text-slate-700 hover:bg-[var(--hw-subtle)]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submittingNote || !noteBody.trim()}
                className="rounded-md bg-[var(--hw-accent)] px-3 py-1 text-xs font-semibold text-[var(--hw-accent-btn-text)] transition hover:opacity-90 disabled:opacity-50"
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
