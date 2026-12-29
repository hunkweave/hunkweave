import type { ReactNode } from "react";

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  ariaLabel?: string;
  title?: string;
  shortcut?: string;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  size?: "xs" | "sm";
  disabled?: boolean;
  className?: string;
}

/** Shared segmented switcher supporting text labels or icon-only segments with tooltips. */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  size = "sm",
  disabled = false,
  className = "",
}: SegmentedControlProps<T>) {
  const heightCls = size === "xs" ? "h-6" : "h-7";
  const itemCls = size === "xs" ? "h-5 px-2 text-[11px]" : "h-6 px-2.5 text-xs";

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={`inline-flex ${heightCls} items-center rounded-md border border-[var(--hw-border)] bg-[var(--hw-subtle)] p-0.5 ${className}`}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        const optDisabled = disabled || Boolean(opt.disabled);
        return (
          <button
            key={opt.value}
            type="button"
            disabled={optDisabled}
            aria-pressed={active}
            aria-label={opt.ariaLabel}
            title={opt.title}
            data-hw-shortcut={opt.shortcut}
            onClick={() => onChange(opt.value)}
            className={`inline-flex items-center justify-center gap-1 whitespace-nowrap rounded font-medium transition focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--hw-accent)] disabled:cursor-not-allowed disabled:opacity-45 ${itemCls} ${
              active
                ? "bg-[var(--hw-card)] text-[var(--hw-text)] shadow-2xs"
                : "text-[var(--hw-text-secondary)] hover:text-[var(--hw-text)]"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export interface TabItem<T extends string> {
  value: T;
  label: ReactNode;
  badge?: ReactNode;
  disabled?: boolean;
}

export interface TabsProps<T extends string> {
  items: TabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  className?: string;
}

/** Shared hairline bottom-border tab bar. */
export function Tabs<T extends string>({
  items,
  value,
  onChange,
  ariaLabel,
  className = "",
}: TabsProps<T>) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`flex items-center gap-1 overflow-x-auto border-b border-[var(--hw-border)] ${className}`}
    >
      {items.map((item) => {
        const active = item.value === value;
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            disabled={item.disabled}
            aria-selected={active}
            onClick={() => onChange(item.value)}
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-xs font-medium transition focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--hw-accent)] disabled:cursor-not-allowed disabled:opacity-45 ${
              active
                ? "border-[var(--hw-accent)] text-[var(--hw-accent-text)]"
                : "border-transparent text-[var(--hw-muted)] hover:text-[var(--hw-text)]"
            }`}
          >
            <span>{item.label}</span>
            {item.badge}
          </button>
        );
      })}
    </div>
  );
}
