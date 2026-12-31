import { createPortal } from "react-dom";
import {
  IconComment,
  IconCopy,
  IconCpu,
  IconCrosshair,
  IconEye,
  IconListOrdered,
} from "../ui/Icons";

export interface SelectionActionToolbarProps {
  x: number;
  y: number;
  selectedText?: string;
  isSensitive?: boolean;
  canIdeNavigate?: boolean;
  onPeekDef?: () => void;
  onFindUsages?: () => void;
  onExplain: () => void;
  onExplainSlides?: () => void;
  onAsk?: () => void;
  onNote: () => void;
  onCopy: () => void;
}

/**
 * Shared floating contextual toolbar rendered via portal so `.hunk-deferred`
 * (`content-visibility: auto`) never clips or offsets it across any diff view mode.
 */
export function SelectionActionToolbar({
  x,
  y,
  selectedText = "",
  isSensitive = false,
  canIdeNavigate = false,
  onPeekDef,
  onFindUsages,
  onExplain,
  onExplainSlides,
  onAsk,
  onNote,
  onCopy,
}: SelectionActionToolbarProps) {
  const trimmed = selectedText.trim();
  const lineCount = trimmed ? trimmed.split(/\r?\n/).length : 1;
  const isSingleIdentifier =
    lineCount === 1 && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmed);
  const isMultiLineBlock = lineCount >= 3;

  const showNavActions = !isSensitive && isSingleIdentifier;
  const showSlidesAction = !isSensitive && isMultiLineBlock && Boolean(onExplainSlides);
  const showAskAction = !isSensitive && !isSingleIdentifier && Boolean(onAsk);

  const toolbar = (
    <div
      role="toolbar"
      aria-label="Selection actions"
      style={{ position: "fixed", left: x, top: y }}
      className="z-50 flex items-center gap-1 rounded-lg border border-[var(--hw-border-strong)] bg-[var(--hw-chrome)] p-1 text-xs text-[var(--hw-text)] shadow-lg"
    >
      {showNavActions && canIdeNavigate && onPeekDef && (
        <button
          type="button"
          title="Peek definition"
          onClick={onPeekDef}
          className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 text-[11px] font-medium text-[var(--hw-text)] transition hover:bg-[var(--hw-subtle)]"
        >
          <IconEye className="h-3 w-3" />
          <span>Peek Def</span>
        </button>
      )}
      {showNavActions && onFindUsages && (
        <button
          type="button"
          title="Find usages"
          onClick={onFindUsages}
          className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 text-[11px] font-medium text-[var(--hw-text)] transition hover:bg-[var(--hw-subtle)]"
        >
          <IconCrosshair className="h-3 w-3" />
          <span>Usages</span>
        </button>
      )}
      {!isSensitive && (
        <button
          type="button"
          aria-label="Explain selection"
          title="Explain selection"
          onClick={onExplain}
          className="inline-flex h-6 items-center gap-1 rounded-md bg-[var(--hw-accent)] px-2.5 text-[11px] font-semibold text-[var(--hw-accent-btn-text)] transition hover:bg-[var(--hw-accent-hover)]"
        >
          <IconCpu className="h-3.5 w-3.5" />
          <span>Explain</span>
        </button>
      )}
      {showSlidesAction && onExplainSlides && (
        <button
          type="button"
          data-testid="selection-slides-btn"
          title="Explain selection as Black Box & Step-by-Step Slides"
          onClick={onExplainSlides}
          className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--hw-accent)]/35 bg-[var(--hw-accent-soft)] px-2 text-[11px] font-medium text-[var(--hw-accent-text)] transition hover:border-[var(--hw-accent)]"
        >
          <IconListOrdered className="h-3.5 w-3.5" />
          <span>Slides</span>
        </button>
      )}
      {showAskAction && onAsk && (
        <button
          type="button"
          title="Ask a question about selection"
          onClick={onAsk}
          className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 text-[11px] font-medium text-[var(--hw-text)] transition hover:bg-[var(--hw-subtle)]"
        >
          <IconComment className="h-3 w-3" />
          <span>Ask</span>
        </button>
      )}
      <button
        type="button"
        title="Add note on selection"
        onClick={onNote}
        className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-[var(--hw-text)] transition hover:bg-[var(--hw-subtle)]"
      >
        <IconComment className="h-3.5 w-3.5" />
        <span>Note</span>
      </button>
      <button
        type="button"
        aria-label="Copy selection"
        title="Copy selected code"
        onClick={onCopy}
        className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--hw-muted)] transition hover:bg-[var(--hw-subtle)] hover:text-[var(--hw-text)]"
      >
        <IconCopy className="h-3.5 w-3.5" />
      </button>
    </div>
  );

  if (typeof document === "undefined") {
    return toolbar;
  }
  return createPortal(toolbar, document.body);
}
