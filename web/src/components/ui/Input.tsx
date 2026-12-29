import {
  forwardRef,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes,
} from "react";

export type FieldSize = "xs" | "sm" | "md";

const INPUT_SIZE_CLASSES: Record<FieldSize, string> = {
  xs: "h-6 px-2 text-[11px]",
  sm: "h-7 px-2 text-xs",
  md: "h-8 px-2.5 text-sm",
};

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  size?: FieldSize;
  mono?: boolean;
  startIcon?: ReactNode;
  endSlot?: ReactNode;
  unstyled?: boolean;
  wrapperClassName?: string;
}

/** Shared Hunkweave text/search input primitive styled with `--hw-input-bg` and hairline borders. */
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    size = "sm",
    mono = false,
    startIcon,
    endSlot,
    unstyled = false,
    className = "",
    wrapperClassName = "",
    ...props
  },
  ref
) {
  if (unstyled) {
    return (
      <input
        ref={ref}
        className={`bg-transparent text-[var(--hw-text)] placeholder:text-[var(--hw-muted)] focus:outline-none ${
          mono ? "font-mono tabular-nums" : ""
        } ${className}`}
        {...props}
      />
    );
  }

  const baseCls = `min-w-0 rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-input-bg)] text-[var(--hw-text)] placeholder:text-[var(--hw-muted)] transition focus:border-[var(--hw-accent)] focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-[var(--hw-accent)] disabled:cursor-not-allowed disabled:opacity-45 ${
    INPUT_SIZE_CLASSES[size]
  } ${mono ? "font-mono tabular-nums" : ""}`;

  if (startIcon || endSlot) {
    return (
      <div
        className={`inline-flex min-w-0 items-center gap-1.5 rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-input-bg)] px-2 text-[var(--hw-text)] transition focus-within:border-[var(--hw-accent)] focus-within:outline-2 focus-within:outline-offset-0 focus-within:outline-[var(--hw-accent)] ${
          size === "xs" ? "h-6" : size === "md" ? "h-8" : "h-7"
        } ${wrapperClassName}`}
      >
        {startIcon && <span className="shrink-0 text-[var(--hw-muted)]">{startIcon}</span>}
        <input
          ref={ref}
          className={`min-w-0 flex-1 bg-transparent placeholder:text-[var(--hw-muted)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-45 ${
            size === "xs" ? "text-[11px]" : size === "md" ? "text-sm" : "text-xs"
          } ${mono ? "font-mono tabular-nums" : ""} ${className}`}
          {...props}
        />
        {endSlot && <span className="shrink-0">{endSlot}</span>}
      </div>
    );
  }

  return <input ref={ref} className={`${baseCls} ${className}`} {...props} />;
});

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  mono?: boolean;
}

/** Shared Hunkweave textarea primitive matching `Input` surface and focus styling. */
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { mono = false, className = "", ...props },
  ref
) {
  return (
    <textarea
      ref={ref}
      className={`min-w-0 rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-input-bg)] px-2.5 py-1.5 text-xs text-[var(--hw-text)] placeholder:text-[var(--hw-muted)] transition focus:border-[var(--hw-accent)] focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-[var(--hw-accent)] disabled:cursor-not-allowed disabled:opacity-45 ${
        mono ? "font-mono tabular-nums" : ""
      } ${className}`}
      {...props}
    />
  );
});
