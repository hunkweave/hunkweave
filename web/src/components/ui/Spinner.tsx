export type SpinnerSize = "xs" | "sm" | "md";

const SPINNER_SIZE: Record<SpinnerSize, string> = {
  xs: "h-3 w-3",
  sm: "h-3.5 w-3.5",
  md: "h-4 w-4",
};

export interface SpinnerProps {
  size?: SpinnerSize;
  className?: string;
}

/** Unified crisp arc spinner used across all buttons, badges, toolbars, and panels. */
export function Spinner({ size = "sm", className = "" }: SpinnerProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={`hw-spinner shrink-0 ${SPINNER_SIZE[size]} ${className}`}
    >
      <circle
        cx="8"
        cy="8"
        r="6"
        stroke="currentColor"
        strokeOpacity="0.22"
        strokeWidth="1.8"
      />
      <path
        d="M14 8a6 6 0 0 0-6-6"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

export interface LoadingStateProps {
  label: string;
  detail?: string;
  inline?: boolean;
  size?: SpinnerSize;
  className?: string;
}

/** Standardized `role="status"` loading state replacing pulsing dots and bare text strings. */
export function LoadingState({
  label,
  detail,
  inline = false,
  size = "sm",
  className = "",
}: LoadingStateProps) {
  if (inline) {
    return (
      <span
        role="status"
        className={`inline-flex items-center gap-1.5 text-xs text-[var(--hw-muted)] ${className}`}
      >
        <Spinner size={size} className="text-[var(--hw-accent-text)]" />
        <span>{label}</span>
        {detail && <span className="text-[11px] opacity-80">{detail}</span>}
      </span>
    );
  }

  return (
    <div
      role="status"
      className={`flex flex-col items-center justify-center gap-1.5 py-6 text-center text-xs text-[var(--hw-muted)] ${className}`}
    >
      <div className="inline-flex items-center gap-2 font-medium text-[var(--hw-text-secondary)]">
        <Spinner size={size} className="text-[var(--hw-accent-text)]" />
        <span>{label}</span>
      </div>
      {detail && <p className="max-w-sm text-[11px] text-[var(--hw-muted)]">{detail}</p>}
    </div>
  );
}

export interface HairlineProgressProps {
  className?: string;
}

/** Crisp 2px sliding progress strip replacing the retired gradient shimmer bar. */
export function HairlineProgress({ className = "" }: HairlineProgressProps) {
  return (
    <div
      aria-hidden="true"
      className={`pointer-events-none relative h-[2px] w-full overflow-hidden bg-[var(--hw-accent-soft)] ${className}`}
    >
      <div className="hw-hairline-progress absolute inset-y-0 left-0 w-1/3 rounded-full bg-[var(--hw-accent)]" />
    </div>
  );
}
