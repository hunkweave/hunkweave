import { useEffect, useRef, type InputHTMLAttributes, type ReactNode } from "react";

export interface CheckboxProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  label?: ReactNode;
  description?: ReactNode;
  labelPosition?: "left" | "right";
  indeterminate?: boolean;
  boxClassName?: string;
}

/**
 * Custom-styled accessible checkbox backed by an `sr-only` native `<input type="checkbox">`
 * so `role="checkbox"`, `.toBeChecked()`, `indeterminate`, and `Space` toggling remain native.
 */
export function Checkbox({
  label,
  description,
  labelPosition = "right",
  indeterminate = false,
  checked,
  disabled,
  className = "",
  boxClassName = "",
  ...props
}: CheckboxProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.indeterminate = Boolean(indeterminate);
    }
  }, [indeterminate]);

  const isFilled = Boolean(checked || indeterminate);

  const visualBox = (
    <span
      aria-hidden="true"
      className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border transition peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--hw-accent)] peer-disabled:opacity-45 ${
        isFilled
          ? "border-[var(--hw-accent)] bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)]"
          : "border-[var(--hw-border-strong)] bg-[var(--hw-input-bg)] text-transparent hover:border-[var(--hw-accent)]"
      } ${boxClassName}`}
    >
      {indeterminate ? (
        <svg viewBox="0 0 12 12" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth="2.2">
          <path d="M2.5 6h7" strokeLinecap="round" />
        </svg>
      ) : (
        <svg viewBox="0 0 12 12" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth="2.2">
          <path d="M2.2 6.2 4.8 8.8 9.8 3.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </span>
  );

  const input = (
    <input
      ref={inputRef}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      className="peer sr-only"
      {...props}
    />
  );

  if (!label && !description) {
    return (
      <label
        className={`relative inline-flex shrink-0 items-center ${
          disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"
        } ${className}`}
      >
        {input}
        {visualBox}
      </label>
    );
  }

  const textBlock = (
    <span className="min-w-0 flex-1">
      {label && <span className="block text-xs font-medium text-[var(--hw-text)]">{label}</span>}
      {description && (
        <span className="block text-[11px] leading-snug text-[var(--hw-muted)]">{description}</span>
      )}
    </span>
  );

  return (
    <label
      className={`relative flex items-center gap-2.5 ${
        labelPosition === "left" ? "justify-between" : ""
      } ${disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"} ${className}`}
    >
      {labelPosition === "left" && textBlock}
      <span className="relative inline-flex shrink-0 items-center">
        {input}
        {visualBox}
      </span>
      {labelPosition === "right" && textBlock}
    </label>
  );
}
