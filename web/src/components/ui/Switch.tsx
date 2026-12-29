import type { ReactNode } from "react";

export interface SwitchProps {
  id?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: ReactNode;
  description?: ReactNode;
  ariaLabel?: string;
  className?: string;
}

/** Accessible pill toggle switch (`role="switch"`) using `--hw-accent` tokens. */
export function Switch({
  id,
  checked,
  onChange,
  disabled = false,
  label,
  description,
  ariaLabel,
  className = "",
}: SwitchProps) {
  const control = (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      data-checked={checked ? "true" : "false"}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-[18px] w-[32px] shrink-0 items-center rounded-full border p-[1px] transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--hw-accent)] disabled:cursor-not-allowed disabled:opacity-45 ${
        checked
          ? "border-[var(--hw-accent)] bg-[var(--hw-accent)]"
          : "border-[var(--hw-border-strong)] bg-[var(--hw-subtle)]"
      }`}
    >
      <span
        aria-hidden="true"
        className={`hw-switch-knob h-3.5 w-3.5 rounded-full shadow-2xs ${
          checked ? "bg-[var(--hw-accent-btn-text)]" : "bg-[var(--hw-card)]"
        }`}
      />
    </button>
  );

  if (!label && !description) {
    return <span className={`inline-flex items-center ${className}`}>{control}</span>;
  }

  return (
    <div
      className={`flex items-center justify-between gap-2.5 ${
        disabled ? "opacity-55" : ""
      } ${className}`}
    >
      <div className="min-w-0 flex-1">
        {label && <div className="text-xs font-medium text-[var(--hw-text)]">{label}</div>}
        {description && (
          <div className="text-[11px] leading-snug text-[var(--hw-muted)]">{description}</div>
        )}
      </div>
      {control}
    </div>
  );
}
