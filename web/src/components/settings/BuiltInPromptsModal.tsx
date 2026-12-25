import { useEffect, useMemo, useRef, useState } from "react";
import { fetchPrompts, resetAllPrompts, resetPrompt, updatePrompt } from "../../lib/api";
import type { PromptItem, PromptsResponse } from "../../types/api";
import { Dialog } from "../ui/Dialog";
import {
  IconCheckCircle,
  IconCode,
  IconDiff,
  IconRotateCcw,
  IconShield,
  IconX,
} from "../ui/Icons";

export interface BuiltInPromptsApi {
  list: () => Promise<PromptsResponse>;
  save: (id: string, template: string) => Promise<PromptsResponse>;
  resetOne: (id: string) => Promise<PromptsResponse>;
  resetAll: () => Promise<PromptsResponse>;
}

const DEFAULT_API: BuiltInPromptsApi = {
  list: fetchPrompts,
  save: updatePrompt,
  resetOne: resetPrompt,
  resetAll: resetAllPrompts,
};

export interface BuiltInPromptsModalProps {
  open: boolean;
  onClose: () => void;
  api?: BuiltInPromptsApi;
}

function renderInlineDiff(defaultText: string, currentText: string) {
  const defLines = defaultText.split("\n");
  const curLines = currentText.split("\n");
  const maxLen = Math.max(defLines.length, curLines.length);
  const rows: Array<{ kind: "ctx" | "del" | "add"; text: string; key: string }> = [];
  for (let i = 0; i < maxLen; i += 1) {
    const a = defLines[i];
    const b = curLines[i];
    if (a === b) {
      rows.push({ kind: "ctx", text: a ?? "", key: `ctx-${i}` });
    } else {
      if (a !== undefined) rows.push({ kind: "del", text: a, key: `del-${i}` });
      if (b !== undefined) rows.push({ kind: "add", text: b, key: `add-${i}` });
    }
  }
  return (
    <div
      data-testid="prompt-diff-view"
      className="max-h-72 overflow-auto rounded-lg border border-[var(--hw-border)] bg-[var(--hw-canvas)] font-mono text-xs leading-5"
    >
      {rows.map((row) => (
        <div
          key={row.key}
          className={`whitespace-pre-wrap px-3 py-0.5 ${
            row.kind === "del"
              ? "bg-rose-50 text-rose-800"
              : row.kind === "add"
              ? "bg-emerald-50 text-emerald-800"
              : "text-slate-500"
          }`}
        >
          {row.kind === "del" ? "- " : row.kind === "add" ? "+ " : "  "}
          {row.text}
        </div>
      ))}
    </div>
  );
}

/** Master-detail modal allowing users to inspect, override, diff, and reset built-in AI prompts. */
export function BuiltInPromptsModal({
  open,
  onClose,
  api = DEFAULT_API,
}: BuiltInPromptsModalProps) {
  const [prompts, setPrompts] = useState<PromptItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<string>("");
  const [diffMode, setDiffMode] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    setError(null);
    setSavedNotice(null);
    api
      .list()
      .then((resp) => {
        if (!alive) return;
        setPrompts(resp.prompts);
        const first = resp.prompts[0];
        setSelectedId((prev) =>
          prev && resp.prompts.some((p) => p.id === prev) ? prev : first?.id ?? null
        );
        setLoading(false);
      })
      .catch((err) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : "Failed to load built-in prompts");
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, api]);

  const activePrompt = useMemo(
    () => prompts.find((p) => p.id === selectedId) ?? prompts[0] ?? null,
    [prompts, selectedId]
  );

  useEffect(() => {
    if (activePrompt) {
      setDraft(activePrompt.effective_template);
      setDiffMode(false);
    }
  }, [activePrompt?.id, activePrompt?.effective_template]);

  const categories = useMemo(() => {
    const out: string[] = [];
    for (const item of prompts) {
      if (!out.includes(item.category)) out.push(item.category);
    }
    return out;
  }, [prompts]);

  const customCount = useMemo(
    () => prompts.filter((p) => p.override_template !== null).length,
    [prompts]
  );

  if (!open) return null;

  const isCustomized = activePrompt ? activePrompt.override_template !== null : false;
  const isDirty = activePrompt ? draft !== activePrompt.effective_template : false;
  const estTokens = Math.max(1, Math.round(draft.length / 4));

  const showSaved = (msg: string) => {
    setSavedNotice(msg);
    window.setTimeout(() => {
      setSavedNotice((cur) => (cur === msg ? null : cur));
    }, 2200);
  };

  const handleSave = async () => {
    if (!activePrompt || saving) return;
    setSaving(true);
    setError(null);
    try {
      const resp =
        draft === activePrompt.default_template
          ? await api.resetOne(activePrompt.id)
          : await api.save(activePrompt.id, draft);
      setPrompts(resp.prompts);
      showSaved("Saved to config.toml");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save prompt override");
    } finally {
      setSaving(false);
    }
  };

  const handleResetOne = async () => {
    if (!activePrompt || saving) return;
    setSaving(true);
    setError(null);
    try {
      const resp = await api.resetOne(activePrompt.id);
      setPrompts(resp.prompts);
      setDiffMode(false);
      showSaved("Reset to default");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reset prompt");
    } finally {
      setSaving(false);
    }
  };

  const handleResetAll = async () => {
    if (saving || customCount === 0) return;
    setSaving(true);
    setError(null);
    try {
      const resp = await api.resetAll();
      setPrompts(resp.prompts);
      setDiffMode(false);
      showSaved("All prompts reset to defaults");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reset prompts");
    } finally {
      setSaving(false);
    }
  };

  const insertVariable = (variable: string) => {
    const el = textareaRef.current;
    if (el && !diffMode) {
      const start = el.selectionStart ?? draft.length;
      const end = el.selectionEnd ?? draft.length;
      const next = draft.slice(0, start) + variable + draft.slice(end);
      setDraft(next);
      window.requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(start + variable.length, start + variable.length);
      });
    } else {
      setDiffMode(false);
      setDraft((prev) => `${prev}${prev.endsWith(" ") || prev.endsWith("\n") ? "" : " "}${variable}`);
    }
  };

  return (
    <Dialog open={open} label="Built-in Prompts" onClose={onClose}>
      <div
        data-testid="builtin-prompts-modal"
        className="flex max-h-[88vh] min-h-0 flex-col overflow-hidden bg-[var(--hw-card)] text-[var(--hw-text)]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <IconCode className="h-4 w-4 shrink-0 text-[var(--hw-accent-text)]" />
            <h2 className="text-sm font-semibold">Built-in Prompts</h2>
            <span className="rounded-full bg-[var(--hw-subtle)] px-2 py-0.5 text-[11px] text-[var(--hw-muted)]">
              {customCount} customized of {prompts.length}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {savedNotice && (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700">
                <IconCheckCircle className="h-3.5 w-3.5" />
                {savedNotice}
              </span>
            )}
            <button
              type="button"
              disabled={saving || customCount === 0}
              onClick={() => void handleResetAll()}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--hw-subtle)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <IconRotateCcw className="h-3.5 w-3.5" />
              Reset All
            </button>
            <button
              type="button"
              aria-label="Close prompts editor"
              onClick={onClose}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-card)] text-slate-600 hover:bg-[var(--hw-subtle)]"
            >
              <IconX className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {error && (
          <div role="alert" className="border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-800">
            {error}
          </div>
        )}

        {loading ? (
          <div className="p-8 text-center text-xs text-slate-500">Loading built-in prompts…</div>
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[250px_minmax(0,1fr)]">
            <nav
              aria-label="Prompt catalog"
              className="max-h-48 overflow-y-auto border-b border-[var(--hw-border)] bg-[var(--hw-sidebar)] p-3 md:max-h-none md:border-b-0 md:border-r"
            >
              <div className="space-y-3">
                {categories.map((cat) => (
                  <div key={cat} className="space-y-1">
                    <div className="px-2 text-[10px] font-semibold uppercase tracking-wide text-[var(--hw-muted)]">
                      {cat}
                    </div>
                    {prompts
                      .filter((p) => p.category === cat)
                      .map((item) => {
                        const selected = item.id === activePrompt?.id;
                        const custom = item.override_template !== null;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            aria-current={selected ? "true" : undefined}
                            onClick={() => setSelectedId(item.id)}
                            className={`flex w-full items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs transition ${
                              selected
                                ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] font-medium text-[var(--hw-accent-text)]"
                                : "border-transparent text-slate-700 hover:bg-[var(--hw-subtle)]"
                            }`}
                          >
                            <span className="min-w-0 truncate">{item.name}</span>
                            {custom && (
                              <span className="shrink-0 rounded-full border border-amber-200 bg-amber-50 px-1.5 text-[10px] font-semibold text-amber-800">
                                Custom
                              </span>
                            )}
                          </button>
                        );
                      })}
                  </div>
                ))}
              </div>
            </nav>

            {activePrompt ? (
              <div className="flex min-h-0 min-w-0 flex-col gap-3 overflow-y-auto p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold">{activePrompt.name}</h3>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                          isCustomized
                            ? "border border-amber-200 bg-amber-50 text-amber-800"
                            : "bg-[var(--hw-subtle)] text-[var(--hw-muted)]"
                        }`}
                      >
                        {isCustomized ? "Customized" : "Default"}
                      </span>
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-[var(--hw-muted)]">
                      {activePrompt.id}
                    </div>
                    <p className="mt-1 text-xs text-slate-600">{activePrompt.description}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={!isCustomized && draft === activePrompt.default_template}
                      aria-pressed={diffMode}
                      onClick={() => setDiffMode((v) => !v)}
                      className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                        diffMode
                          ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
                          : "border-[var(--hw-border-strong)] bg-[var(--hw-card)] hover:bg-[var(--hw-subtle)]"
                      }`}
                    >
                      <IconDiff className="h-3.5 w-3.5" />
                      Diff vs. Default
                    </button>
                    <button
                      type="button"
                      disabled={saving || (!isCustomized && !isDirty)}
                      onClick={() => void handleResetOne()}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--hw-subtle)] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <IconRotateCcw className="h-3.5 w-3.5" />
                      Reset to Default
                    </button>
                  </div>
                </div>

                {activePrompt.structured && (
                  <div className="flex items-start gap-2 rounded-md border border-[var(--hw-border)] bg-[var(--hw-accent-soft)] px-3 py-2 text-xs text-[var(--hw-accent-text)]">
                    <IconShield className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      <strong>Output schema protected:</strong> Hunkweave appends the required JSON
                      schema contract and untrusted-data rule automatically so editing instructions
                      will not break parsing.
                    </span>
                  </div>
                )}

                {diffMode ? (
                  renderInlineDiff(activePrompt.default_template, draft)
                ) : (
                  <textarea
                    ref={textareaRef}
                    aria-label={`Prompt template for ${activePrompt.name}`}
                    rows={10}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    className="w-full flex-1 resize-y rounded-lg border border-[var(--hw-border-strong)] bg-[var(--hw-canvas)] p-3 font-mono text-xs leading-6 text-[var(--hw-text)] focus:border-[var(--hw-accent)] focus:outline-none"
                  />
                )}

                {activePrompt.variables.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="text-[var(--hw-muted)]">Insert variable:</span>
                    {activePrompt.variables.map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => insertVariable(v)}
                        className="rounded border border-[var(--hw-border)] bg-[var(--hw-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--hw-accent-text)] hover:border-[var(--hw-accent)]"
                      >
                        {v}
                      </button>
                    ))}
                  </div>
                )}

                <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hw-border)] pt-3 text-xs">
                  <span className="font-mono text-[var(--hw-muted)]">
                    {draft.length} chars · ~{estTokens} est. tokens
                  </span>
                  <button
                    type="button"
                    disabled={saving || !isDirty}
                    onClick={() => void handleSave()}
                    className="rounded-md bg-[var(--hw-accent)] px-3.5 py-1.5 text-xs font-semibold text-[var(--hw-accent-btn-text)] transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {saving ? "Saving…" : "Save Override"}
                  </button>
                </div>
              </div>
            ) : (
              <div className="p-8 text-center text-xs text-slate-500">No prompts available.</div>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
