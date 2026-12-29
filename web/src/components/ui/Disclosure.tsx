import { useId, useState, type ReactNode } from "react";
import { IconChevronRight } from "./Icons";

export interface DisclosureProps {
  title: ReactNode;
  children: ReactNode;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  triggerClassName?: string;
  contentClassName?: string;
}

/**
 * Custom disclosure replacing native `<details>` / `<summary>`.
 * Keeps children mounted in a CSS `0fr` grid wrapper when collapsed so animations stay smooth
 * and form queries (`getByLabelText` / `getByRole`) match native `<details>` semantics.
 */
export function Disclosure({
  title,
  children,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  className = "",
  triggerClassName = "",
  contentClassName = "",
}: DisclosureProps) {
  const panelId = useId();
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : internalOpen;

  const toggle = () => {
    const next = !open;
    if (!isControlled) setInternalOpen(next);
    onOpenChange?.(next);
  };

  return (
    <div className={className} data-open={open ? "true" : "false"}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={toggle}
        className={`inline-flex w-fit items-center gap-1 rounded py-0.5 text-left text-[11px] font-semibold uppercase tracking-wide text-[var(--hw-muted)] transition hover:text-[var(--hw-text)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--hw-accent)] ${triggerClassName}`}
      >
        <IconChevronRight
          className={`h-3 w-3 shrink-0 transition-transform duration-150 ${
            open ? "rotate-90" : ""
          }`}
        />
        <span>{title}</span>
      </button>
      <div
        id={panelId}
        data-open={open ? "true" : "false"}
        className="hw-disclosure-body"
      >
        <div className="hw-disclosure-inner">
          <div className={contentClassName}>{children}</div>
        </div>
      </div>
    </div>
  );
}
