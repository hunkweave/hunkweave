import type { ReactNode } from "react";

export type AlertTone = "info" | "warning" | "danger" | "success";

export interface InlineAlertProps {
  tone?: AlertTone;
  title?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}

const ALERT_TONE: Record<AlertTone, string> = {
  info: "border-[var(--hw-info-border)] bg-[var(--hw-info-bg)] text-[var(--hw-info-text)]",
  warning: "border-[var(--hw-warning-border)] bg-[var(--hw-warning-bg)] text-[var(--hw-warning-text)]",
  danger: "border-[var(--hw-danger-border)] bg-[var(--hw-danger-bg)] text-[var(--hw-danger-text)]",
  success: "border-[var(--hw-success-border)] bg-[var(--hw-success-bg)] text-[var(--hw-success-text)]",
};

/** Uniform 1px hairline alert banner — zero colored left-border stripes. */
export function InlineAlert({
  tone = "info",
  title,
  action,
  children,
  className = "",
}: InlineAlertProps) {
  const role = tone === "danger" || tone === "warning" ? "alert" : "status";
  return (
    <div
      role={role}
      className={`flex flex-wrap items-start justify-between gap-2 rounded-lg border px-3 py-2 text-xs leading-relaxed ${ALERT_TONE[tone]} ${className}`}
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        {title && <div className="font-semibold">{title}</div>}
        <div>{children}</div>
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

export interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}

/** Consistent dashed-hairline empty state surface. */
export function EmptyState({
  icon,
  title,
  description,
  action,
  className = "",
}: EmptyStateProps) {
  return (
    <div
      className={`flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-4 py-6 text-center ${className}`}
    >
      {icon && <div className="text-[var(--hw-muted)]">{icon}</div>}
      <div className="text-xs font-semibold text-[var(--hw-text)]">{title}</div>
      {description && (
        <p className="max-w-sm text-[11.5px] leading-relaxed text-[var(--hw-muted)]">
          {description}
        </p>
      )}
      {action && <div className="mt-1.5">{action}</div>}
    </div>
  );
}

export interface PanelHeaderProps {
  icon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

/** Shared modal/drawer header chrome using `--hw-chrome` and `--hw-border`. */
export function PanelHeader({
  icon,
  title,
  subtitle,
  actions,
  className = "",
}: PanelHeaderProps) {
  return (
    <div
      className={`flex items-center justify-between gap-3 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-4 py-2.5 ${className}`}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        {icon && <span className="shrink-0 text-[var(--hw-accent-text)]">{icon}</span>}
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold text-[var(--hw-text)]">{title}</h2>
          {subtitle && (
            <p className="truncate text-[11px] text-[var(--hw-muted)]">{subtitle}</p>
          )}
        </div>
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
    </div>
  );
}
