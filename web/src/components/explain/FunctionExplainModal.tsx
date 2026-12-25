import { useEffect, useMemo, useState } from "react";
import {
  parseFunctionExplainResponse,
  type FunctionExplainRequest,
} from "../../lib/functionExplain";
import { IconSparkles, IconX } from "../ui/Icons";
import { CodeBreakdownView } from "./CodeBreakdownView";

export interface FunctionExplainModalProps {
  open: boolean;
  request: FunctionExplainRequest | null;
  loading: boolean;
  streamingText: string;
  rawText: string | null;
  error: string | null;
  onOpenInDock?: () => void;
  onClose: () => void;
}

/**
 * Style 3 (Combined Adaptive) Function Explainer modal:
 * Starts on the fast 5-second Black Box summary + concrete worked examples,
 * with a 1-click toggle into an interactive Step-by-Step Slide Deck synced to highlighted code lines.
 */
export function FunctionExplainModal({
  open,
  request,
  loading,
  streamingText,
  rawText,
  error,
  onOpenInDock,
  onClose,
}: FunctionExplainModalProps) {
  const [pane, setPane] = useState<"blackbox" | "slides">("blackbox");

  const data = useMemo(
    () => (rawText ? parseFunctionExplainResponse(rawText) : null),
    [rawText]
  );

  useEffect(() => {
    setPane("blackbox");
  }, [request?.filePath, request?.symbolName, request?.startLine]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open || !request) return null;

  const slides = data?.slides ?? [];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 bg-slate-900/35 backdrop-blur-[1px]"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Explain function ${request.symbolName}`}
        data-testid="function-explain-modal"
        className="relative z-10 flex max-h-[86vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-card)] font-sans text-xs shadow-2xl"
      >
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--hw-accent)]/30 bg-[var(--hw-accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--hw-accent-text)]">
              <IconSparkles className="h-3.5 w-3.5" />
              <span>Explain Function</span>
            </span>
            <span className="truncate font-mono text-xs font-semibold text-slate-900">
              {request.symbolName}
            </span>
            <span className="hidden truncate font-mono text-[11px] text-slate-500 sm:inline">
              {request.filePath}:{request.startLine}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {data && slides.length > 0 && (
              <div
                role="tablist"
                aria-label="Explanation view"
                className="inline-flex overflow-hidden rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-canvas)] p-0.5 text-[11px]"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={pane === "blackbox"}
                  onClick={() => setPane("blackbox")}
                  className={`rounded px-2.5 py-1 font-medium transition ${
                    pane === "blackbox"
                      ? "bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)]"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Black Box
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={pane === "slides"}
                  onClick={() => setPane("slides")}
                  className={`rounded px-2.5 py-1 font-medium transition ${
                    pane === "slides"
                      ? "bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)]"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Step-by-Step Slides ({slides.length})
                </button>
              </div>
            )}
            <button
              type="button"
              aria-label="Close function explanation"
              onClick={onClose}
              className="inline-flex h-7 w-7 items-center justify-center rounded text-slate-500 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
            >
              <IconX className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto bg-[var(--hw-canvas)] p-4">
          <CodeBreakdownView
            data={data}
            rawText={rawText}
            code={request.code}
            startLine={request.startLine}
            filePath={request.filePath}
            subjectKind="function"
            compact={false}
            showInlineTabs={false}
            pane={pane}
            onPaneChange={setPane}
            loading={loading}
            streamingText={streamingText}
            error={error}
            loadingLabel={`Building Black Box & Step-by-Step Slides for ${request.symbolName}…`}
            enableKeyboardNav
          />
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-[var(--hw-border)] bg-[var(--hw-chrome)] px-4 py-2 text-[11px] text-slate-500">
          <span>Use ← / → keys in Slides view · Esc to close</span>
          {onOpenInDock && (
            <button
              type="button"
              onClick={onOpenInDock}
              className="rounded border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-2.5 py-1 font-medium text-slate-700 hover:border-[var(--hw-accent)] hover:text-[var(--hw-accent-text)]"
            >
              Open in AI Dock
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
