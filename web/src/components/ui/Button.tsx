import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { Spinner } from "./Spinner";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "icon";
export type ButtonSize = "xs" | "sm" | "md";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  active?: boolean;
  shortcut?: string;
  leadingIcon?: ReactNode;
  trailingIcon?: ReactNode;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "border border-transparent bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)]",
  secondary:
    "border border-[var(--hw-border-strong)] bg-[var(--hw-card)] text-[var(--hw-text)] hover:bg-[var(--hw-subtle)]",
  ghost:
    "border border-transparent bg-transparent text-[var(--hw-text-secondary)] hover:bg-[var(--hw-subtle)] hover:text-[var(--hw-text)]",
  danger:
    "border border-[var(--hw-danger-border)] bg-[var(--hw-danger-bg)] text-[var(--hw-danger-text)] hover:brightness-95",
  icon:
    "border border-[var(--hw-border)] bg-[var(--hw-card)] text-[var(--hw-text-secondary)] hover:bg-[var(--hw-subtle)] hover:text-[var(--hw-text)]",
};

const ACTIVE_ICON_CLASSES =
  "!border-[var(--hw-accent)] !bg-[var(--hw-accent-soft)] !text-[var(--hw-accent-text)]";

const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "h-6 gap-1 px-2 text-[11px]",
  sm: "h-7 gap-1.5 px-2.5 text-xs",
  md: "h-8 gap-1.5 px-3 text-xs",
};

const ICON_SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "h-6 w-6 p-0",
  sm: "h-7 w-7 p-0",
  md: "h-8 w-8 p-0",
};

/** Shared Hunkweave button primitive enforcing consistent sizing, states, and tooltip shortcut metadata. */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = "secondary",
    size = "sm",
    loading = false,
    active = false,
    shortcut,
    leadingIcon,
    trailingIcon,
    type = "button",
    disabled,
    className = "",
    children,
    ...props
  },
  ref
) {
  const isIconOnly = variant === "icon";
  const spinnerSize = size === "xs" ? "xs" : "sm";
  const isDisabled = Boolean(disabled || loading);

  return (
    <button
      ref={ref}
      type={type}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      data-hw-shortcut={shortcut}
      className={`inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-md font-medium transition focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--hw-accent)] disabled:cursor-not-allowed disabled:opacity-45 ${
        VARIANT_CLASSES[variant]
      } ${isIconOnly ? ICON_SIZE_CLASSES[size] : SIZE_CLASSES[size]} ${
        active ? ACTIVE_ICON_CLASSES : ""
      } ${className}`}
      {...props}
    >
      {loading ? <Spinner size={spinnerSize} /> : leadingIcon}
      {!isIconOnly || !loading ? children : null}
      {!isIconOnly && trailingIcon}
    </button>
  );
});
