import { useEffect, useMemo, useRef, useState } from "react";
import type { HighlighterCore } from "shiki/core";
import { detectLanguageFromPath } from "../../lib/diff";
import type { FunctionExplainData } from "../../lib/functionExplain";
import { Markdown } from "../../lib/markdown";
import {
  ensureShikiLanguage,
  getShikiHighlighter,
  highlightLinesSync,
} from "../../lib/shiki";
import { useTheme } from "../../lib/theme";
import { renderPlainTokens } from "../diff/diffCodeRender";
import { IconChevronLeft, IconChevronRight } from "../ui/Icons";

export interface CodeBreakdownViewProps {
  data: FunctionExplainData | null;
  rawText: string | null;
  code: string;
  startLine: number;
  filePath: string;
  subjectKind?: "function" | "selection";
  compact?: boolean;
  showInlineTabs?: boolean;
  pane?: "blackbox" | "slides";
  onPaneChange?: (pane: "blackbox" | "slides") => void;
  loading?: boolean;
  streamingText?: string;
  error?: string | null;
  loadingLabel?: string;
  enableKeyboardNav?: boolean;
}

/**
 * Reusable Style 3 (Combined Adaptive) breakdown renderer:
 * Shows a fast Black Box summary + concrete worked examples, plus an interactive
 * Step-by-Step Slides deck synced to Shiki-highlighted code lines.
 */
export function CodeBreakdownView({
  data,
  rawText,
  code,
  startLine,
  filePath,
  subjectKind = "function",
  compact = false,
  showInlineTabs = false,
  pane: controlledPane,
  onPaneChange,
  loading = false,
  streamingText = "",
  error = null,
  loadingLabel,
  enableKeyboardNav = false,
}: CodeBreakdownViewProps) {
  const { resolved: theme } = useTheme();
  const [internalPane, setInternalPane] = useState<"blackbox" | "slides">("blackbox");
  const [exampleIdx, setExampleIdx] = useState(0);
  const [slideIdx, setSlideIdx] = useState(0);
  const [highlighter, setHighlighter] = useState<HighlighterCore | null>(null);
  const [shikiTick, setShikiTick] = useState(0);

  const activePane = controlledPane ?? internalPane;
  const setPane = (next: "blackbox" | "slides") => {
    if (controlledPane === undefined) {
      setInternalPane(next);
    }
    onPaneChange?.(next);
  };

  const lang = useMemo(() => detectLanguageFromPath(filePath), [filePath]);
  const codeLines = useMemo(() => code.split("\n"), [code]);

  const controlledPaneRef = useRef(controlledPane);
  controlledPaneRef.current = controlledPane;

  useEffect(() => {
    if (controlledPaneRef.current === undefined) {
      setInternalPane("blackbox");
    }
    setExampleIdx(0);
    setSlideIdx(0);
  }, [filePath, startLine, code]);

  useEffect(() => {
    let alive = true;
    getShikiHighlighter().then(async (hl) => {
      if (!alive || !hl) return;
      const loaded = await ensureShikiLanguage(hl, lang);
      if (!alive) return;
      setHighlighter(hl);
      if (loaded) setShikiTick((n) => n + 1);
    });
    return () => {
      alive = false;
    };
  }, [lang]);

  const highlightedLines = useMemo(
    () => highlightLinesSync(highlighter, codeLines, lang, theme),
    [highlighter, shikiTick, codeLines, lang, theme]
  );

  const slides = data?.slides ?? [];
  const activeSlide = slides[Math.min(slideIdx, Math.max(0, slides.length - 1))] ?? null;
  const examples = data?.examples ?? [];
  const activeExample = examples[Math.min(exampleIdx, Math.max(0, examples.length - 1))] ?? null;

  useEffect(() => {
    if (!enableKeyboardNav || activePane !== "slides" || slides.length <= 1) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "ArrowLeft") setSlideIdx((i) => Math.max(0, i - 1));
      if (e.key === "ArrowRight") setSlideIdx((i) => Math.min(slides.length - 1, i + 1));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enableKeyboardNav, activePane, slides.length]);

  const isSelection = subjectKind === "selection";
  const showInputsCol = !isSelection || (data?.inputs.length ?? 0) > 0;
  const outputValue = data ? (data.output || (isSelection ? "" : "—")) : "";
  const sideEffectsValue = data ? (data.sideEffects || (isSelection ? "" : "Not specified")) : "";
  const showOutputCol = !isSelection || Boolean(outputValue || sideEffectsValue);
  const visibleCols = 1 + (showInputsCol ? 1 : 0) + (showOutputCol ? 1 : 0);
  const isPure = Boolean(sideEffectsValue && /pure|no\s*(db|i\/o|side\s*effect)/i.test(sideEffectsValue));

  const gridClass = compact
    ? "grid grid-cols-1 gap-2.5"
    : visibleCols === 3
    ? "grid gap-2.5 md:grid-cols-3"
    : visibleCols === 2
    ? "grid gap-2.5 md:grid-cols-2"
    : "grid grid-cols-1 gap-2.5";

  return (
    <div className="space-y-3">
      {error && (
        <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
          {error}
        </div>
      )}

      {loading && !data && (
        <div className="space-y-2 py-6 text-center text-xs text-slate-600">
          <div className="inline-flex items-center gap-2 rounded-full border border-[var(--hw-border)] bg-[var(--hw-card)] px-3 py-1.5">
            <span className="h-2 w-2 animate-pulse rounded-full bg-[var(--hw-accent)]" />
            <span>{loadingLabel ?? "Building Black Box & Step-by-Step Slides…"}</span>
          </div>
          {streamingText && (
            <p className="mx-auto max-w-xl truncate font-mono text-[10.5px] text-slate-400">
              {streamingText.slice(-140)}
            </p>
          )}
        </div>
      )}

      {!loading && !error && !data && rawText && (
        <div
          data-testid="function-explain-markdown"
          className="rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-4 text-xs leading-relaxed text-slate-800"
        >
          <Markdown text={rawText} />
        </div>
      )}

      {showInlineTabs && data && slides.length > 0 && (
        <div className="flex items-center justify-between gap-2">
          <div
            role="tablist"
            aria-label="Explanation view"
            className="inline-flex overflow-hidden rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-canvas)] p-0.5 text-[11px]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activePane === "blackbox"}
              onClick={() => setPane("blackbox")}
              className={`rounded px-2.5 py-1 font-medium transition ${
                activePane === "blackbox"
                  ? "bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)]"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Black Box
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activePane === "slides"}
              onClick={() => setPane("slides")}
              className={`rounded px-2.5 py-1 font-medium transition ${
                activePane === "slides"
                  ? "bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)]"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Step-by-Step Slides ({slides.length})
            </button>
          </div>
        </div>
      )}

      {data && activePane === "blackbox" && (
        <div data-testid="function-explain-blackbox" className="space-y-3">
          <div className="rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] px-3.5 py-2.5 text-xs leading-relaxed">
            <span className="font-semibold text-slate-900">Purpose: </span>
            <span className="text-slate-700">{data.purpose}</span>
          </div>

          <div className={gridClass}>
            {showInputsCol && (
              <div className="space-y-1.5 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-3">
                <div className="text-[10.5px] font-semibold uppercase tracking-wide text-slate-500">
                  {isSelection ? "Inputs / Context" : "Inputs"}
                </div>
                {data.inputs.length === 0 ? (
                  <p className="text-xs text-slate-500">None</p>
                ) : (
                  <ul className="space-y-1 text-xs">
                    {data.inputs.map((inp, idx) => (
                      <li key={`${inp.name}-${idx}`}>
                        <span className="font-mono font-medium text-slate-900">{inp.name}</span>
                        {inp.type && <span className="font-mono text-slate-500">: {inp.type}</span>}
                        {inp.description && (
                          <div className="text-[11px] text-slate-600">{inp.description}</div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="space-y-1.5 rounded-lg border border-[var(--hw-accent)]/50 bg-[var(--hw-card)] p-3">
              <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[var(--hw-accent-text)]">
                Core Rules
              </div>
              <ul className="space-y-1 text-xs text-slate-800">
                {data.rules.map((rule, idx) => (
                  <li key={idx} className="leading-snug">
                    • {rule}
                  </li>
                ))}
              </ul>
            </div>

            {showOutputCol && (
              <div className="space-y-1.5 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-3">
                <div className="text-[10.5px] font-semibold uppercase tracking-wide text-slate-500">
                  {isSelection ? "Output & Effects" : "Output & Side Effects"}
                </div>
                {outputValue && <div className="font-mono text-xs text-slate-900">{outputValue}</div>}
                {sideEffectsValue && (
                  <span
                    className={`inline-flex rounded-full border px-2 py-0.5 text-[10.5px] font-medium ${
                      isPure
                        ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                        : "border-amber-200 bg-amber-50 text-amber-800"
                    }`}
                  >
                    {sideEffectsValue}
                  </span>
                )}
              </div>
            )}
          </div>

          {activeExample && (
            <div className="overflow-hidden rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)]">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-subtle)] px-3 py-1.5">
                <span className="font-semibold text-slate-900">Concrete Example</span>
                <div className="flex flex-wrap items-center gap-1">
                  {examples.map((ex, idx) => (
                    <button
                      key={`${ex.label}-${idx}`}
                      type="button"
                      onClick={() => setExampleIdx(idx)}
                      className={`rounded border px-2 py-0.5 text-[11px] font-medium transition ${
                        idx === exampleIdx
                          ? "border-[var(--hw-accent)] bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)]"
                          : "border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-600 hover:text-slate-900"
                      }`}
                    >
                      {ex.label}
                    </button>
                  ))}
                </div>
              </div>
              <div
                className={
                  compact
                    ? "grid grid-cols-1 gap-2 p-3"
                    : "grid items-center gap-3 p-3 md:grid-cols-[1fr_auto_1fr]"
                }
              >
                <div className="rounded border border-[var(--hw-border)] bg-[var(--hw-canvas)] p-2.5 font-mono text-[11.5px] text-slate-900">
                  <div className="mb-1 font-sans text-[10px] font-semibold uppercase text-slate-500">
                    Input
                  </div>
                  <div className="whitespace-pre-wrap break-words">{activeExample.input}</div>
                </div>
                {!compact && (
                  <div className="hidden text-center text-sm font-semibold text-slate-400 md:block">
                    →
                  </div>
                )}
                <div className="rounded border border-emerald-200 bg-emerald-50/60 p-2.5 font-mono text-[11.5px] text-emerald-950">
                  <div className="mb-1 font-sans text-[10px] font-semibold uppercase text-emerald-700">
                    Output
                  </div>
                  <div className="whitespace-pre-wrap break-words">{activeExample.output}</div>
                  {activeExample.note && (
                    <div className="mt-1 font-sans text-[11px] text-emerald-900/80">
                      {activeExample.note}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {data && activePane === "slides" && activeSlide && (
        <div data-testid="function-explain-slides" className="space-y-3">
          <div
            className={
              compact
                ? "grid grid-cols-1 gap-3"
                : "grid gap-3 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]"
            }
          >
            <div
              className={`${
                compact ? "max-h-60" : "max-h-[46vh]"
              } overflow-auto rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] py-2 font-mono text-[11.5px] leading-5`}
            >
              {codeLines.map((text, idx) => {
                const lineNo = startLine + idx;
                const highlighted =
                  lineNo >= activeSlide.startLine && lineNo <= activeSlide.endLine;
                return (
                  <div
                    key={lineNo}
                    data-slide-line={lineNo}
                    data-highlighted={highlighted ? "true" : "false"}
                    className={`flex px-2 ${
                      highlighted
                        ? "border-l-[3px] border-l-[var(--hw-accent)] bg-[var(--hw-accent-soft)]/70"
                        : "border-l-[3px] border-l-transparent opacity-65"
                    }`}
                  >
                    <span className="w-8 shrink-0 select-none pr-2 text-right text-slate-400">
                      {lineNo}
                    </span>
                    <span className="whitespace-pre text-slate-900">
                      {renderPlainTokens(text, highlightedLines?.[idx])}
                    </span>
                  </div>
                );
              })}
            </div>

            <div className="flex flex-col justify-between gap-3 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-3.5">
              <div className="space-y-2">
                <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[var(--hw-accent-text)]">
                  Slide {slideIdx + 1} of {slides.length}
                </div>
                <h3 className="text-sm font-semibold text-slate-900">{activeSlide.title}</h3>
                <p className="text-xs leading-relaxed text-slate-700">{activeSlide.narration}</p>
              </div>

              {activeSlide.state.length > 0 && (
                <div className="rounded-md border border-[var(--hw-border)] bg-[var(--hw-canvas)] px-3 py-2">
                  <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-wide text-slate-500">
                    Live State Snapshot
                  </div>
                  <table className="w-full text-xs">
                    <tbody>
                      {activeSlide.state.map((row, idx) => (
                        <tr
                          key={`${row.name}-${idx}`}
                          className="border-t border-[var(--hw-border)] first:border-t-0"
                        >
                          <td className="py-1 pr-2 font-mono text-slate-500">{row.name}</td>
                          <td className="py-1 font-mono font-medium text-slate-900">{row.value}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <button
              type="button"
              disabled={slideIdx === 0}
              onClick={() => setSlideIdx((i) => Math.max(0, i - 1))}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-[var(--hw-subtle)] disabled:opacity-40"
            >
              <IconChevronLeft className="h-3.5 w-3.5" />
              <span>Prev</span>
            </button>
            <div className="flex items-center gap-1.5">
              {slides.map((s, idx) => (
                <button
                  key={`${s.title}-${idx}`}
                  type="button"
                  aria-label={`Slide ${idx + 1}: ${s.title}`}
                  onClick={() => setSlideIdx(idx)}
                  className={`h-2 rounded-full transition-all ${
                    idx === slideIdx
                      ? "w-6 bg-[var(--hw-accent)]"
                      : "w-2 bg-slate-300 hover:bg-slate-400"
                  }`}
                />
              ))}
            </div>
            <button
              type="button"
              disabled={slideIdx >= slides.length - 1}
              onClick={() => setSlideIdx((i) => Math.min(slides.length - 1, i + 1))}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--hw-accent)] px-2.5 py-1 text-xs font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-40"
            >
              <span>Next</span>
              <IconChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
