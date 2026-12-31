import { useEffect, useRef, useState } from "react";
import type { ReviewNote } from "../../types/api";
import { copyTextToClipboard } from "../../lib/clipboard";
import { Markdown } from "../../lib/markdown";
import type { ForkContextPreview } from "../../types/start";
import { Button, Dialog, SegmentedControl, Textarea } from "../ui";
import { IconCheck, IconCopy } from "../ui/Icons";

export interface AgentPromptModalProps {
  open: boolean;
  notes: ReviewNote[];
  changedNotes: ReviewNote[];
  focusNoteId?: string | null;
  onClose: () => void;
  /** Opens the note's current diff location or source file; returns false when unavailable. */
  onOpenNote?: (note: ReviewNote) => boolean;
  onToggleResolved: (noteId: string, resolved: boolean) => Promise<void>;
  onDeleteNote: (noteId: string) => Promise<void>;
  onResolveAll: () => Promise<void>;
  onPreviewVerification?: () => Promise<ForkContextPreview>;
  onStartVerification?: (fingerprint: string) => Promise<void>;
  verifyDisabled?: boolean;
  agentProvider?: string | null;
  onExportPrompt: (noteIds?: string[]) => Promise<string>;
  onExportMarkdown: () => Promise<string>;
  onExportPrDigest?: () => string;
}

export function AgentPromptModal({
  open,
  notes,
  changedNotes,
  focusNoteId = null,
  onClose,
  onOpenNote,
  onToggleResolved,
  onDeleteNote,
  onResolveAll,
  onPreviewVerification,
  onStartVerification,
  verifyDisabled = false,
  agentProvider = null,
  onExportPrompt,
  onExportMarkdown,
  onExportPrDigest,
}: AgentPromptModalProps) {
  const [exportedText, setExportedText] = useState<string | null>(null);
  const [exportKind, setExportKind] = useState<"prompt" | "markdown" | "digest" | null>(null);
  const [exportViewMode, setExportViewMode] = useState<"rendered" | "raw">("rendered");
  const [exportedNoteId, setExportedNoteId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const busy = exportBusy || previewBusy;
  const [error, setError] = useState<string | null>(null);
  const [verificationPreview, setVerificationPreview] = useState<ForkContextPreview | null>(null);
  const lastFocusedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (open) {
      setExportedText(null);
      setExportKind(null);
      setExportViewMode("rendered");
      setExportedNoteId(null);
      setCopied(false);
      setError(null);
      setVerificationPreview(null);
    }
  }, [open]);

  useEffect(() => {
    if (!open) {
      lastFocusedKeyRef.current = null;
      return;
    }
    if (!focusNoteId || lastFocusedKeyRef.current === focusNoteId) return;
    const target = [...document.querySelectorAll<HTMLElement>("[data-note-id]")]
      .find((element) => element.dataset.noteId === focusNoteId);
    if (!target) return;
    lastFocusedKeyRef.current = focusNoteId;
    target.scrollIntoView?.({ block: "center" });
    target.focus();
  }, [open, focusNoteId, notes, changedNotes]);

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
    setExportedNoteId(null);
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

  const handlePreviewVerification = async () => {
    if (!onPreviewVerification) return;
    setPreviewBusy(true);
    setError(null);
    try {
      setVerificationPreview(await onPreviewVerification());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to preview a verification version");
    } finally {
      setPreviewBusy(false);
    }
  };

  const handleStartVerification = async () => {
    if (!onStartVerification || !verificationPreview) return;
    setPreviewBusy(true);
    setError(null);
    try {
      await onStartVerification(verificationPreview.preview.fingerprint);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start a verification version");
    } finally {
      setPreviewBusy(false);
    }
  };

  const copyToClipboard = async (text: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleCopyAgentPrompt = async (noteId?: string) => {
    setExportBusy(true);
    setError(null);
    try {
      const prompt = await onExportPrompt(noteId ? [noteId] : undefined);
      setExportKind("prompt");
      setExportedNoteId(noteId ?? null);
      setExportedText(prompt);
      await copyToClipboard(prompt);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to generate agent prompt");
    } finally {
      setExportBusy(false);
    }
  };

  const handleExportMarkdown = async () => {
    setExportBusy(true);
    setError(null);
    try {
      const md = await onExportMarkdown();
      setExportKind("markdown");
      setExportedText(md);
      await copyToClipboard(md);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to export Markdown");
    } finally {
      setExportBusy(false);
    }
  };

  const handleExportPrDigest = async () => {
    if (!onExportPrDigest) return;
    setError(null);
    const digest = onExportPrDigest();
    setExportKind("digest");
    setExportedText(digest);
    await copyToClipboard(digest);
  };

  return (
    <Dialog open={open} label="Review Notes and Export" onClose={onClose}>
      <div className="flex max-h-[90vh] min-h-0 flex-col overflow-hidden bg-[var(--hw-card)] text-[var(--hw-text)]">
        <div className="flex items-center justify-between border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-5 py-3">
          <div>
            <h1 className="text-sm font-semibold text-[var(--hw-text)]">
              Review Notes &amp; Agent Fix Export
            </h1>
            <p className="text-xs text-[var(--hw-text-secondary)]">
              {unresolvedTotalCount} unresolved note(s) · {unresolvedChangedNotes.length} changed since last run
            </p>
          </div>
          <Button variant="secondary" size="xs" autoFocus onClick={onClose}>
            Close
          </Button>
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
                    data-note-id={note.id}
                    tabIndex={-1}
                    className="flex items-start justify-between gap-3 rounded border border-amber-200 bg-white p-2.5 text-xs"
                  >
                    <div>
                      {onOpenNote && note.file_path ? (
                        <button
                          type="button"
                          title="Open the current code for this note"
                          onClick={() => {
                            if (!onOpenNote(note)) {
                              setError("Could not locate the current code for this note.");
                            } else {
                              setError(null);
                            }
                          }}
                          className="font-mono text-[11px] text-amber-800 hover:underline"
                        >
                          {note.repo_id ?? "repo"}:{note.file_path}
                          {note.line_start ? `:${note.line_start}` : ""}
                        </button>
                      ) : (
                        <div className="font-mono text-[11px] text-amber-800">
                          {note.repo_id ?? "repo"}:{note.file_path ?? "file"}
                          {note.line_start ? `:${note.line_start}` : ""}
                        </div>
                      )}
                      <div className="mt-1 text-xs text-[var(--hw-text-secondary)]">
                        <Markdown text={note.body} />
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {!note.resolved && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleCopyAgentPrompt(note.id)}
                          title={`Copy a focused fix prompt for ${agentProvider ?? "your selected"} CLI`}
                          className="text-[var(--hw-accent-text)] hover:underline disabled:opacity-50"
                        >
                          Copy fix prompt
                        </button>
                      )}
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

          {verificationPreview && (
            <section className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs">
              <div className="font-semibold text-emerald-900">Separate verification review</div>
              <p className="mt-1 text-slate-700">
                {verificationPreview.title} · {verificationPreview.preview.send.handwritten_files} reviewable files ·{" "}
                {verificationPreview.preview.send.generated_files} generated ·{" "}
                {verificationPreview.preview.send.sensitive_files} sensitive ·{" "}
                {verificationPreview.preview.send.handwritten_lines} reviewable changed lines
              </p>
              <p className="mt-1 text-[11px] text-slate-600">
                Starting creates a new review from the current diff. This review and its original snapshot stay unchanged.
              </p>
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  disabled={busy || verifyDisabled}
                  onClick={() => void handleStartVerification()}
                  className="rounded bg-emerald-700 px-2.5 py-1 font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                >
                  Start verification version
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setVerificationPreview(null)}
                  className="rounded border border-slate-300 bg-white px-2.5 py-1 text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                >
                  Cancel
                </button>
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
                    data-note-id={note.id}
                    tabIndex={-1}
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
                            className="text-[var(--hw-accent-text)] hover:underline"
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
                      <div className="mt-1 text-xs text-[var(--hw-text-secondary)]">
                        <Markdown text={note.body} />
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {!note.resolved && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleCopyAgentPrompt(note.id)}
                          title={`Copy a focused fix prompt for ${agentProvider ?? "your selected"} CLI`}
                          className="text-[var(--hw-accent-text)] hover:underline disabled:opacity-50"
                        >
                          Copy fix prompt
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleToggleResolvedSafe(note.id, !note.resolved)}
                        className="text-[var(--hw-accent-text)] hover:underline"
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
            <section className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold uppercase tracking-wide text-[var(--hw-muted)]">
                    {exportKind === "prompt"
                      ? `${exportedNoteId ? "Focused " : ""}Agent Fix Prompt${agentProvider ? ` · ${agentProvider} CLI` : ""}`
                      : exportKind === "digest"
                      ? "PR Review Digest (ready to paste)"
                      : "Markdown Review Export"}
                  </span>
                  {copied && (
                    <span className="inline-flex items-center gap-1 font-medium text-[var(--hw-success-text)]">
                      <span>Copied to clipboard</span>
                      <IconCheck className="h-3.5 w-3.5" />
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <SegmentedControl<"rendered" | "raw">
                    size="xs"
                    ariaLabel="Export view mode"
                    value={exportViewMode}
                    onChange={setExportViewMode}
                    options={[
                      { value: "rendered", label: "Rendered" },
                      { value: "raw", label: "Raw" },
                    ]}
                  />
                  <Button
                    variant="secondary"
                    size="xs"
                    leadingIcon={copied ? <IconCheck className="h-3 w-3" /> : <IconCopy className="h-3 w-3" />}
                    onClick={() => void copyToClipboard(exportedText)}
                  >
                    {copied ? "Copied" : "Copy"}
                  </Button>
                </div>
              </div>
              {exportViewMode === "rendered" ? (
                <div
                  data-testid="exported-prompt-rendered"
                  className="max-h-80 overflow-y-auto rounded-md border border-[var(--hw-border)] bg-[var(--hw-sidebar)] p-3 text-xs text-[var(--hw-text)]"
                >
                  <Markdown text={exportedText} />
                </div>
              ) : (
                <Textarea
                  readOnly
                  mono
                  rows={12}
                  value={exportedText}
                  className="w-full p-3"
                />
              )}
              {exportKind === "prompt" && (
                <p className="text-[11px] text-[var(--hw-text-secondary)]">
                  Paste this prompt into the selected CLI in the repository. After applying the fix, return here and preview verification against the current diff.
                </p>
              )}
            </section>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--hw-border)] bg-[var(--hw-chrome)] px-5 py-3">
          {notes.length > 0 && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const lines = notes.map((n, idx) => {
                  const loc = n.file_path
                    ? `${n.file_path}${n.line_start ? `:${n.line_start}` : ""}`
                    : "general";
                  return `${idx + 1}. \`${loc}\` — ${n.body.trim()}`;
                });
                const md = `## Questions for Mentor\n\n${lines.join("\n")}\n`;
                setExportKind("markdown");
                setExportedNoteId(null);
                setExportedText(md);
                setExportViewMode("rendered");
                void copyTextToClipboard(md).then((ok) => {
                  if (ok) {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1800);
                  }
                });
              }}
              className="rounded border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-3 py-1.5 text-xs font-medium text-[var(--hw-text)] hover:bg-[var(--hw-subtle)] disabled:opacity-50"
            >
              Copy Mentor Questions
            </button>
          )}
          {onExportPrDigest && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleExportPrDigest()}
              className="rounded border border-[var(--hw-accent)]/40 bg-[var(--hw-accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--hw-accent-text)] hover:border-[var(--hw-accent)] disabled:opacity-50"
            >
              Copy PR Digest
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={handleExportMarkdown}
            className="rounded border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-50"
          >
            Export Markdown Review
          </button>
          {unresolvedTotalCount > 0 && onPreviewVerification && onStartVerification && !verificationPreview && (
            <button
              type="button"
              disabled={busy || verifyDisabled}
              onClick={() => void handlePreviewVerification()}
              title="When fixes are ready, preview a separate review of the current working diff"
              className="rounded border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-900 hover:bg-emerald-100 disabled:opacity-50"
            >
              {previewBusy ? "Preparing preview…" : "Preview verification"}
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleCopyAgentPrompt()}
            className="rounded-md bg-[var(--hw-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-50"
          >
            {agentProvider ? `Copy All Fix Notes for ${agentProvider} CLI` : "Copy Agent Fix Prompt"}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
