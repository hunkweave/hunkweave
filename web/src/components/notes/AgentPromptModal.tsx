import { useEffect, useState } from "react";
import type { ReviewNote } from "../../types/api";
import { Dialog } from "../ui/Dialog";

export interface AgentPromptModalProps {
  open: boolean;
  notes: ReviewNote[];
  changedNotes: ReviewNote[];
  onClose: () => void;
  /** Jumps to the note's hunk; returns false when that code is no longer in the diff. */
  onOpenNote?: (note: ReviewNote) => boolean;
  onToggleResolved: (noteId: string, resolved: boolean) => Promise<void>;
  onDeleteNote: (noteId: string) => Promise<void>;
  onResolveAll: () => Promise<void>;
  onExportPrompt: (noteIds?: string[]) => Promise<string>;
  onExportMarkdown: () => Promise<string>;
}

export function AgentPromptModal({
  open,
  notes,
  changedNotes,
  onClose,
  onOpenNote,
  onToggleResolved,
  onDeleteNote,
  onResolveAll,
  onExportPrompt,
  onExportMarkdown,
}: AgentPromptModalProps) {
  const [exportedText, setExportedText] = useState<string | null>(null);
  const [exportKind, setExportKind] = useState<"prompt" | "markdown" | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setExportedText(null);
      setExportKind(null);
      setCopied(false);
      setError(null);
    }
  }, [open]);

  if (!open) {
    return null;
  }

  const unresolvedNoteIds = new Set<string>();
  for (const n of notes) {
    if (!n.resolved) unresolvedNoteIds.add(n.id);
  }
  for (const n of changedNotes) {
    if (!n.resolved) unresolvedNoteIds.add(n.id);
  }
  const unresolvedTotalCount = unresolvedNoteIds.size;
  const unresolvedChangedNotes = changedNotes.filter((n) => !n.resolved);

  const clearExportPreview = () => {
    setExportedText(null);
    setExportKind(null);
    setCopied(false);
  };

  const handleToggleResolvedSafe = async (noteId: string, resolved: boolean) => {
    setError(null);
    try {
      await onToggleResolved(noteId, resolved);
      clearExportPreview();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update note");
    }
  };

  const handleDeleteNoteSafe = async (noteId: string) => {
    setError(null);
    try {
      await onDeleteNote(noteId);
      clearExportPreview();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete note");
    }
  };

  const handleResolveAllSafe = async () => {
    setError(null);
    try {
      await onResolveAll();
      clearExportPreview();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to resolve all notes");
    }
  };

  const copyToClipboard = async (text: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }
    } catch {
      // Clipboard may be unavailable in headless/restricted environments; preview remains visible.
    }
  };

  const handleCopyAgentPrompt = async () => {
    setBusy(true);
    setError(null);
    try {
      const prompt = await onExportPrompt();
      setExportKind("prompt");
      setExportedText(prompt);
      await copyToClipboard(prompt);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to generate agent prompt");
    } finally {
      setBusy(false);
    }
  };

  const handleExportMarkdown = async () => {
    setBusy(true);
    setError(null);
    try {
      const md = await onExportMarkdown();
      setExportKind("markdown");
      setExportedText(md);
      await copyToClipboard(md);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to export Markdown");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} label="Review Notes and Export" onClose={onClose}>
      <div className="flex max-h-[90vh] min-h-0 flex-col overflow-hidden bg-white text-slate-900">
        <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-5 py-3">
          <div>
            <h1 className="text-sm font-semibold text-slate-900">
              Review Notes &amp; Agent Fix Export
            </h1>
            <p className="text-xs text-slate-600">
              {unresolvedTotalCount} unresolved note(s) · {unresolvedChangedNotes.length} changed since last run
            </p>
          </div>
          <button
            type="button"
            autoFocus
            onClick={onClose}
            className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-100"
          >
            Close
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {error && (
            <div className="rounded border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-800">
              {error}
            </div>
          )}

          {changedNotes.length > 0 && (
            <section className="rounded-lg border border-amber-200 bg-amber-50 p-3">
              <div className="text-xs font-semibold text-amber-900">
                Notes to verify ({changedNotes.length})
              </div>
              <p className="mt-0.5 text-[11px] text-amber-800">
                The code these notes were attached to has changed since your last run. Check the fix, then resolve them.
              </p>
              <div className="mt-2 space-y-2">
                {changedNotes.map((note) => (
                  <div
                    key={note.id}
                    className="flex items-start justify-between gap-3 rounded border border-amber-200 bg-white p-2.5 text-xs"
                  >
                    <div>
                      <div className="font-mono text-[11px] text-amber-800">
                        {note.repo_id ?? "repo"}:{note.file_path ?? "file"}
                        {note.line_start ? `:${note.line_start}` : ""}
                      </div>
                      <p className="mt-1 text-slate-800">{note.body}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleToggleResolvedSafe(note.id, !note.resolved)}
                        className="rounded border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[11px] text-emerald-800 hover:bg-emerald-100"
                      >
                        {note.resolved ? "Reopen" : "Mark fixed"}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteNoteSafe(note.id)}
                        className="text-[11px] text-rose-700 hover:underline"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                Active Notes ({notes.length})
              </h3>
              {unresolvedTotalCount > 0 && (
                <button
                  type="button"
                  onClick={() => void handleResolveAllSafe()}
                  className="rounded border border-slate-300 bg-white px-2 py-0.5 text-xs text-slate-700 hover:bg-slate-100"
                >
                  Resolve All
                </button>
              )}
            </div>

            {notes.length === 0 ? (
              <p className="rounded border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
                No attached review notes yet. Press <kbd className="rounded border border-slate-200 bg-white px-1 text-slate-800">n</kbd> on any hunk to add one.
              </p>
            ) : (
              <div className="space-y-2">
                {notes.map((note) => (
                  <div
                    key={note.id}
                    className={`flex items-start justify-between gap-3 rounded border p-2.5 text-xs ${
                      note.resolved
                        ? "border-slate-200 bg-slate-50 text-slate-500"
                        : "border-slate-200 bg-white text-slate-900"
                    }`}
                  >
                    <div>
                      <div className="flex items-center gap-2 font-mono text-[11px] text-slate-500">
                        <span className="rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 uppercase text-slate-700">
                          {note.severity ?? "note"}
                        </span>
                        {onOpenNote && note.file_path ? (
                          <button
                            type="button"
                            title="Go to this code"
                            onClick={() => onOpenNote(note)}
                            className="text-sky-700 hover:underline"
                          >
                            {note.file_path}
                            {note.line_start ? `:${note.line_start}` : ""}
                          </button>
                        ) : (
                          <span>
                            {note.file_path ?? "session"}
                            {note.line_start ? `:${note.line_start}` : ""}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 whitespace-pre-wrap">{note.body}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleToggleResolvedSafe(note.id, !note.resolved)}
                        className="text-sky-700 hover:underline"
                      >
                        {note.resolved ? "Reopen" : "Resolve"}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteNoteSafe(note.id)}
                        className="text-rose-700 hover:underline"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {exportedText !== null && (
            <section className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold uppercase tracking-wide text-slate-500">
                  {exportKind === "prompt" ? "Agent Fix Prompt" : "Markdown Review Export"}
                </span>
                {copied && (
                  <span className="font-medium text-emerald-700">Copied to clipboard ✓</span>
                )}
              </div>
              <textarea
                readOnly
                rows={12}
                value={exportedText}
                className="w-full rounded border border-slate-300 bg-slate-50 p-3 font-mono text-xs text-slate-900"
              />
            </section>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3">
          <button
            type="button"
            disabled={busy}
            onClick={handleExportMarkdown}
            className="rounded border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-50"
          >
            Export Markdown Review
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={handleCopyAgentPrompt}
            className="rounded bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
          >
            Copy Agent Fix Prompt
          </button>
        </div>
      </div>
    </Dialog>
  );
}
