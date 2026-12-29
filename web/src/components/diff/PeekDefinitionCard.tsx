import { useEffect, useMemo, useState } from "react";
import { highlightLinesSync } from "../../lib/shiki";
import { useShikiHighlight } from "../../hooks/useShikiHighlight";
import type { IdeDefinitionTarget } from "../../types/ideIntel";
import { Spinner } from "../ui";
import { IconCpu, IconExternalLink, IconX } from "../ui/Icons";
import { renderPlainTokens } from "./diffCodeRender";

export interface PeekDefinitionCardProps {
  symbolWord: string;
  loading: boolean;
  indexing?: boolean;
  targets: IdeDefinitionTarget[];
  onOpenTarget: (target: IdeDefinitionTarget) => void;
  onExplainFunction?: (target: IdeDefinitionTarget, symbolWord: string) => void;
  onClose: () => void;
}

/** Inline expandable Peek Definition preview rendered directly below a code line with Shiki highlighting. */
export function PeekDefinitionCard({
  symbolWord,
  loading,
  indexing,
  targets,
  onOpenTarget,
  onExplainFunction,
  onClose,
}: PeekDefinitionCardProps) {
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [expandedHeight, setExpandedHeight] = useState(false);

  useEffect(() => {
    setSelectedIdx(0);
    setExpandedHeight(false);
  }, [targets]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const active = targets[Math.min(selectedIdx, Math.max(0, targets.length - 1))] ?? null;
  const startLine = active?.previewStartLine ?? active?.line ?? 1;
  const lineCount = active?.previewLines?.length ?? 0;
  const { highlighter, lang, theme, tick: shikiTick } = useShikiHighlight(
    active?.repoRelPath || active?.absPath || null
  );

  const highlightedLines = useMemo(
    () => highlightLinesSync(highlighter, active?.previewLines ?? [], lang, theme),
    [highlighter, shikiTick, active?.previewLines, lang, theme]
  );

  return (
    <div
      data-testid="peek-definition-card"
      className="my-1.5 overflow-hidden rounded-lg border border-[var(--hw-accent)]/60 bg-[var(--hw-card)] font-sans text-xs shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-accent-soft)]/50 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="rounded bg-[var(--hw-accent)] px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wide text-[var(--hw-accent-btn-text)]">
            Peek
          </span>
          <span className="truncate font-mono text-[11px] font-semibold text-slate-900">
            {active ? active.repoRelPath || active.absPath : symbolWord}
          </span>
          {active && (
            <span className="shrink-0 font-mono text-[10.5px] text-slate-600">
              :{active.line}:{active.column}
            </span>
          )}
          {active && lineCount > 0 && (
            <span
              data-testid="peek-line-count"
              className="shrink-0 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-1.5 py-0.5 font-mono text-[9.5px] text-slate-600"
            >
              {lineCount}
              {active.previewTruncated ? "+" : ""} lines
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {active && lineCount > 16 && (
            <button
              type="button"
              data-testid="peek-toggle-height-btn"
              onClick={() => setExpandedHeight((prev) => !prev)}
              className="inline-flex items-center rounded border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-2 py-0.5 text-[10.5px] font-medium text-slate-700 hover:border-[var(--hw-accent)] hover:text-[var(--hw-accent-text)]"
            >
              {expandedHeight ? "Compact" : "Expand"}
            </button>
          )}
          {active && onExplainFunction && (active.previewLines?.length ?? 0) > 0 && (
            <button
              type="button"
              data-testid="peek-explain-btn"
              onClick={() => onExplainFunction(active, symbolWord)}
              className="inline-flex items-center gap-1 rounded border border-[var(--hw-accent)]/40 bg-[var(--hw-accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--hw-accent-text)] hover:border-[var(--hw-accent)]"
            >
              <IconCpu className="h-3 w-3" />
              <span>Explain</span>
            </button>
          )}
          {active && (
            <button
              type="button"
              onClick={() => onOpenTarget(active)}
              className="inline-flex items-center gap-1 rounded border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-2 py-0.5 text-[10.5px] font-medium text-slate-700 hover:border-[var(--hw-accent)] hover:text-[var(--hw-accent-text)]"
            >
              <IconExternalLink className="h-3 w-3" />
              <span>Open in IDE</span>
            </button>
          )}
          <button
            type="button"
            aria-label="Close peek definition"
            onClick={onClose}
            className="inline-flex h-5 w-5 items-center justify-center rounded text-slate-500 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
          >
            <IconX className="h-3 w-3" />
          </button>
        </div>
      </div>

      {targets.length > 1 && (
        <div className="flex gap-1 overflow-x-auto border-b border-[var(--hw-border)] bg-[var(--hw-subtle)]/60 px-2.5 py-1">
          {targets.map((t, i) => {
            const label = t.repoRelPath || t.absPath.split("/").slice(-2).join("/");
            const isSel = i === selectedIdx;
            return (
              <button
                key={`${t.absPath}:${t.line}`}
                type="button"
                onClick={() => setSelectedIdx(i)}
                className={`shrink-0 rounded px-2 py-0.5 font-mono text-[10px] transition ${
                  isSel
                    ? "bg-[var(--hw-accent)] font-semibold text-[var(--hw-accent-btn-text)]"
                    : "border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-600 hover:text-slate-900"
                }`}
              >
                {label}:{t.line}
              </button>
            );
          })}
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 px-3 py-3 text-[11px] text-[var(--hw-muted)]">
          <Spinner size="xs" className="text-[var(--hw-accent-text)]" />
          <span>Resolving definition in IDE…</span>
        </div>
      ) : !active ? (
        <div className="px-3 py-2.5 text-[11px] text-slate-600">
          {indexing
            ? "IDE is still indexing this project. Try again in a moment."
            : `No definition found for "${symbolWord}".`}
        </div>
      ) : (
        <>
          <div
            data-testid="peek-definition-scroll"
            className={`${
              expandedHeight ? "max-h-[75vh]" : "max-h-[380px]"
            } overflow-auto overscroll-contain bg-[var(--hw-card)] font-mono text-[11.5px] leading-[1.55]`}
          >
            <table className="w-full min-w-max border-collapse">
              <tbody>
                {(active.previewLines ?? []).map((text, idx) => {
                  const lineNum = startLine + idx;
                  const isTarget = lineNum === active.line;
                  return (
                    <tr
                      key={lineNum}
                      className={
                        isTarget
                          ? "border-l-[3px] border-l-[var(--hw-accent)] bg-[var(--hw-accent-soft)]/60"
                          : "border-l-[3px] border-l-transparent hover:bg-[var(--hw-subtle)]/50"
                      }
                    >
                      <td className="w-11 select-none border-r border-[var(--hw-border)] px-2 text-right tabular-nums text-slate-400">
                        {lineNum}
                      </td>
                      <td className="whitespace-pre px-3 text-slate-900">
                        {renderPlainTokens(text, highlightedLines?.[idx])}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {active.previewTruncated && (
            <div
              data-testid="peek-truncated-footer"
              className="flex items-center justify-between gap-2 border-t border-[var(--hw-border)] bg-[var(--hw-subtle)]/70 px-3 py-1.5 font-sans text-[10.5px] text-slate-600"
            >
              <span>Showing first {lineCount} lines</span>
              <button
                type="button"
                onClick={() => onOpenTarget(active)}
                className="font-medium text-[var(--hw-accent-text)] hover:underline"
              >
                Open in IDE for full declaration
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
