import { createPortal } from "react-dom";
import { IconComment, IconCopy, IconListOrdered, IconSparkles } from "../ui/Icons";

export interface SelectionActionToolbarProps {
  x: number;
  y: number;
  onExplain: () => void;
  onExplainSlides?: () => void;
  onNote: () => void;
  onCopy: () => void;
}

/**
 * Shared floating editorial pill toolbar rendered via portal so `.hunk-deferred`
 * (`content-visibility: auto`) never clips or offsets it across any diff view mode.
 */
export function SelectionActionToolbar({
  x,
  y,
  onExplain,
  onExplainSlides,
  onNote,
  onCopy,
}: SelectionActionToolbarProps) {
  const toolbar = (
    <div
      role="toolbar"
      aria-label="Selection actions"
      style={{ position: "fixed", left: x, top: y }}
      className="z-50 flex items-center gap-0.5 rounded-full border border-[var(--hw-border-strong)] bg-[var(--hw-chrome)] p-1 text-xs text-[var(--hw-text)] shadow-lg"
    >
      <button
        type="button"
        title="Explain selection"
        onClick={onExplain}
        className="inline-flex items-center gap-1 rounded-full bg-[var(--hw-accent)] px-2.5 py-1 text-[11px] font-semibold text-[var(--hw-accent-btn-text)] transition hover:bg-[var(--hw-accent-hover)]"
      >
        <IconSparkles className="h-3.5 w-3.5" />
        <span>Explain selection</span>
      </button>
      {onExplainSlides && (
        <button
          type="button"
          data-testid="selection-slides-btn"
          title="Explain selection as Black Box & Step-by-Step Slides"
          onClick={onExplainSlides}
          className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium text-[var(--hw-text)] transition hover:bg-[var(--hw-subtle)]"
        >
          <IconListOrdered className="h-3.5 w-3.5" />
          <span>Slides</span>
        </button>
      )}
      <button
        type="button"
        title="Add note on selection"
        onClick={onNote}
        className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium text-[var(--hw-text)] transition hover:bg-[var(--hw-subtle)]"
      >
        <IconComment className="h-3.5 w-3.5" />
        <span>Note</span>
      </button>
      <button
        type="button"
        aria-label="Copy selection"
        title="Copy selected code"
        onClick={onCopy}
        className="inline-flex h-6 w-6 items-center justify-center rounded-full text-[var(--hw-muted)] transition hover:bg-[var(--hw-subtle)] hover:text-[var(--hw-text)]"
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
