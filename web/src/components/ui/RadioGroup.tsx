import type { ReactNode } from "react";

export interface RadioOption<T extends string> {
  value: T;
  label: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
}

export interface RadioGroupProps<T extends string> {
  options: RadioOption<T>[];
  value: T;
  onChange: (value: T) => void;
  variant?: "cards" | "inline";
  ariaLabel?: string;
  ariaLabelledBy?: string;
  className?: string;
}

/** Accessible `role="radiogroup"` supporting card and inline layouts with arrow-key navigation. */
export function RadioGroup<T extends string>({
  options,
  value,
  onChange,
  variant = "cards",
  ariaLabel,
  ariaLabelledBy,
  className = "",
}: RadioGroupProps<T>) {
  const handleKeyDown = (e: React.KeyboardEvent, idx: number) => {
    const dir =
      e.key === "ArrowRight" || e.key === "ArrowDown"
        ? 1
        : e.key === "ArrowLeft" || e.key === "ArrowUp"
        ? -1
        : 0;
    if (!dir) return;
    e.preventDefault();
    for (let step = 1; step <= options.length; step++) {
      const nextIdx = (idx + dir * step + options.length) % options.length;
      const opt = options[nextIdx];
      if (opt && !opt.disabled) {
        onChange(opt.value);
        break;
      }
    }
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      data-value={value}
      className={
        variant === "cards"
          ? `grid grid-cols-1 gap-2 sm:grid-cols-3 ${className}`
          : `flex flex-wrap items-center gap-2 ${className}`
      }
    >
      {options.map((opt, idx) => {
        const checked = opt.value === value;
        if (variant === "inline") {
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={checked}
              disabled={opt.disabled}
              data-value={opt.value}
              onClick={() => onChange(opt.value)}
              onKeyDown={(e) => handleKeyDown(e, idx)}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-2.5 py-1 text-xs font-medium text-[var(--hw-text)] transition hover:bg-[var(--hw-subtle)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--hw-accent)] disabled:cursor-not-allowed disabled:opacity-45"
            >
              <span
                aria-hidden="true"
                className={`inline-flex h-3.5 w-3.5 items-center justify-center rounded-full border ${
                  checked
                    ? "border-[var(--hw-accent)]"
                    : "border-[var(--hw-border-strong)]"
                }`}
              >
                {checked && <span className="h-2 w-2 rounded-full bg-[var(--hw-accent)]" />}
              </span>
              {opt.icon}
              <span>{opt.label}</span>
            </button>
          );
        }

        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={checked}
            disabled={opt.disabled}
            data-value={opt.value}
            onClick={() => onChange(opt.value)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={`rounded-lg border p-2.5 text-left transition focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--hw-accent)] disabled:cursor-not-allowed disabled:opacity-45 ${
              checked
                ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)] ring-1 ring-[var(--hw-accent)]"
                : "border-[var(--hw-border)] bg-[var(--hw-card)] text-[var(--hw-text)] hover:bg-[var(--hw-subtle)]"
            }`}
          >
            <div className="flex items-center gap-1.5 text-xs font-semibold">
              {opt.icon}
              <span>{opt.label}</span>
            </div>
            {opt.description && (
              <div className="mt-0.5 text-[11px] opacity-80">{opt.description}</div>
            )}
          </button>
        );
      })}
    </div>
  );
}
