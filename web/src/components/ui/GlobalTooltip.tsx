import { useEffect, useLayoutEffect, useRef, useState } from "react";

interface TooltipState {
  text: string;
  shortcut: string | null;
  anchorRect: {
    left: number;
    right: number;
    top: number;
    bottom: number;
    width: number;
  };
}

const HOVER_DELAY_MS = 180;
const EDGE_MARGIN_PX = 8;
const GAP_PX = 6;

function restoreStashedTitle(el: HTMLElement | null) {
  if (!el) return;
  const stashed = el.getAttribute("data-hw-title");
  if (stashed !== null) {
    if (!el.hasAttribute("title")) {
      el.setAttribute("title", stashed);
    }
    el.removeAttribute("data-hw-title");
  }
}

/**
 * Delegated custom tooltip overlay that renders styled tooltips for all `[title]` elements.
 * Needed because embedded JetBrains JCEF and VS Code Webview panes suppress native OS `title` popups.
 */
export function GlobalTooltip() {
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number; placement: "below" | "above" } | null>(
    null
  );
  const activeElRef = useRef<HTMLElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const tooltipElRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const hideTooltip = () => {
      clearTimer();
      restoreStashedTitle(activeElRef.current);
      activeElRef.current = null;
      setTooltip(null);
      setCoords(null);
    };

    const showForElement = (el: HTMLElement, immediate: boolean) => {
      if (el.closest("dialog[open]")) {
        hideTooltip();
        return;
      }
      if (activeElRef.current && activeElRef.current !== el) {
        restoreStashedTitle(activeElRef.current);
      }

      const rawTitle = el.getAttribute("title") ?? el.getAttribute("data-hw-title");
      if (!rawTitle || !rawTitle.trim()) {
        hideTooltip();
        return;
      }

      if (el.hasAttribute("title")) {
        el.setAttribute("data-hw-title", rawTitle);
        el.removeAttribute("title");
      }

      activeElRef.current = el;
      clearTimer();

      const commitShow = () => {
        if (activeElRef.current !== el || !el.isConnected) return;
        const text = el.getAttribute("data-hw-title") ?? el.getAttribute("title") ?? rawTitle;
        if (!text.trim()) return;
        const shortcut = el.getAttribute("data-hw-shortcut");
        const rect = el.getBoundingClientRect();
        setTooltip({
          text,
          shortcut: shortcut && shortcut.trim() ? shortcut.trim() : null,
          anchorRect: {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            width: rect.width,
          },
        });
      };

      if (immediate) {
        commitShow();
      } else {
        timerRef.current = window.setTimeout(commitShow, HOVER_DELAY_MS);
      }
    };

    const onMouseOver = (e: MouseEvent) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      const el = target.closest<HTMLElement>("[title], [data-hw-title]");
      if (!el) {
        hideTooltip();
        return;
      }
      if (activeElRef.current === el) return;
      showForElement(el, false);
    };

    const onMouseOut = (e: MouseEvent) => {
      const current = activeElRef.current;
      if (!current) return;
      const related = e.relatedTarget;
      if (related instanceof Node && current.contains(related)) return;
      if (related instanceof Element) {
        const nextEl = related.closest<HTMLElement>("[title], [data-hw-title]");
        if (nextEl === current) return;
      }
      hideTooltip();
    };

    const onFocusIn = (e: FocusEvent) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      const el = target.closest<HTMLElement>("[title], [data-hw-title]");
      if (!el) return;
      showForElement(el, true);
    };

    const onFocusOut = (e: FocusEvent) => {
      const current = activeElRef.current;
      if (!current) return;
      const related = e.relatedTarget;
      if (related instanceof Node && current.contains(related)) return;
      hideTooltip();
    };

    const onDismiss = () => {
      hideTooltip();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        hideTooltip();
      }
    };

    document.addEventListener("mouseover", onMouseOver, true);
    document.addEventListener("mouseout", onMouseOut, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    document.addEventListener("mousedown", onDismiss, true);
    document.addEventListener("scroll", onDismiss, true);
    document.addEventListener("keydown", onKeyDown, true);

    return () => {
      clearTimer();
      restoreStashedTitle(activeElRef.current);
      activeElRef.current = null;
      document.removeEventListener("mouseover", onMouseOver, true);
      document.removeEventListener("mouseout", onMouseOut, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", onFocusOut, true);
      document.removeEventListener("mousedown", onDismiss, true);
      document.removeEventListener("scroll", onDismiss, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tooltip) {
      setCoords(null);
      return;
    }
    const { anchorRect } = tooltip;
    const tipRect = tooltipElRef.current?.getBoundingClientRect();
    const tipWidth = tipRect && tipRect.width > 0 ? tipRect.width : 160;
    const tipHeight = tipRect && tipRect.height > 0 ? tipRect.height : 28;
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;

    const centeredLeft = anchorRect.left + anchorRect.width / 2 - tipWidth / 2;
    const clampedLeft = Math.max(
      EDGE_MARGIN_PX,
      Math.min(centeredLeft, vw - tipWidth - EDGE_MARGIN_PX)
    );

    const canFitBelow = anchorRect.bottom + GAP_PX + tipHeight + EDGE_MARGIN_PX <= vh;
    if (canFitBelow) {
      setCoords({
        left: clampedLeft,
        top: anchorRect.bottom + GAP_PX,
        placement: "below",
      });
    } else {
      setCoords({
        left: clampedLeft,
        top: Math.max(EDGE_MARGIN_PX, anchorRect.top - GAP_PX - tipHeight),
        placement: "above",
      });
    }
  }, [tooltip]);

  if (!tooltip) return null;

  return (
    <div
      ref={tooltipElRef}
      role="tooltip"
      data-placement={coords?.placement ?? "below"}
      style={{
        left: `${coords?.left ?? Math.max(EDGE_MARGIN_PX, tooltip.anchorRect.left)}px`,
        top: `${coords?.top ?? tooltip.anchorRect.bottom + GAP_PX}px`,
        visibility: coords ? "visible" : "hidden",
        boxShadow: "var(--hw-popover-shadow)",
      }}
      className="pointer-events-none fixed z-[9999] inline-flex max-w-xs items-center gap-1.5 break-words rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-2 py-1 text-[11px] font-medium leading-snug text-[var(--hw-text)]"
    >
      <span>{tooltip.text}</span>
      {tooltip.shortcut && (
        <kbd className="shrink-0 rounded border border-[var(--hw-border)] bg-[var(--hw-subtle)] px-1 py-0.5 font-mono text-[10px] leading-none text-[var(--hw-muted)]">
          {tooltip.shortcut}
        </kbd>
      )}
    </div>
  );
}
