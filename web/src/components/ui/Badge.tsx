import type { ReactNode } from "react";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";
export type BadgeSize = "xs" | "sm";

export interface BadgeProps {
  tone?: BadgeTone;
  size?: BadgeSize;
  mono?: boolean;
  dot?: boolean;
  children: ReactNode;
  className?: string;
  title?: string;
}

const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral:
    "border-[var(--hw-border)] bg-[var(--hw-subtle)] text-[var(--hw-text-secondary)]",
  accent:
    "border-[var(--hw-accent)]/35 bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]",
  success:
    "border-[var(--hw-success-border)] bg-[var(--hw-success-bg)] text-[var(--hw-success-text)]",
  warning:
    "border-[var(--hw-warning-border)] bg-[var(--hw-warning-bg)] text-[var(--hw-warning-text)]",
  danger:
    "border-[var(--hw-danger-border)] bg-[var(--hw-danger-bg)] text-[var(--hw-danger-text)]",
  info:
    "border-[var(--hw-info-border)] bg-[var(--hw-info-bg)] text-[var(--hw-info-text)]",
};

const DOT_CLASSES: Record<BadgeTone, string> = {
  neutral: "bg-[var(--hw-muted)]",
  accent: "bg-[var(--hw-accent)]",
  success: "bg-emerald-500",
  warning: "bg-amber-500",
  danger: "bg-rose-500",
  info: "bg-sky-500",
};

const SIZE_CLASSES: Record<BadgeSize, string> = {
  xs: "px-1.5 py-0.5 text-[10px] leading-none",
  sm: "px-2 py-0.5 text-[11px] leading-tight",
};

/** Restrained semantic status/metadata pill using `--hw-*` tokens. */
export function Badge({
  tone = "neutral",
  size = "xs",
  mono = false,
  dot = false,
  children,
  className = "",
  title,
}: BadgeProps) {
  return (
    <span
      title={title}
      className={`inline-flex shrink-0 items-center gap-1 rounded border font-medium whitespace-nowrap ${
        TONE_CLASSES[tone]
      } ${SIZE_CLASSES[size]} ${mono ? "font-mono tabular-nums" : ""} ${className}`}
    >
      {dot && <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${DOT_CLASSES[tone]}`} />}
      {children}
    </span>
  );
}
