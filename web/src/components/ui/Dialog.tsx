import { useEffect, useRef, type ReactNode } from "react";

export interface DialogProps {
  open: boolean;
  label: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
}

/** Native modal `<dialog>`: the browser supplies focus containment, Esc and focus return. */
export function Dialog({ open, label, onClose, children, className }: DialogProps) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const pressedOutside = useRef(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      if (typeof el.showModal === "function") el.showModal();
      else el.setAttribute("open", "");
    } else if (!open && el.open) {
      if (typeof el.close === "function") el.close();
      else el.removeAttribute("open");
    }
  }, [open]);

  if (!open) return null;

  const isOutside = (e: React.PointerEvent<HTMLDialogElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  return (
    <dialog
      ref={ref}
      aria-label={label}
      className={`ds-dialog ${className ?? ""}`}
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onPointerDown={(e) => {
        pressedOutside.current = isOutside(e);
      }}
      onPointerUp={(e) => {
        if (pressedOutside.current && isOutside(e)) onClose();
        pressedOutside.current = false;
      }}
    >
      {children}
    </dialog>
  );
}
