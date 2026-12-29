import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { IconCheck, IconChevronDown, IconSearch } from "./Icons";

export interface SelectOption {
  value: string;
  label: string;
  detail?: string;
  disabled?: boolean;
  group?: string;
}

export type SelectSize = "xs" | "sm" | "md";

export interface SelectProps {
  id?: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  size?: SelectSize;
  searchable?: boolean;
  searchPlaceholder?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  title?: string;
  className?: string;
  menuClassName?: string;
  "data-testid"?: string;
}

const SIZE_CLASSES: Record<SelectSize, string> = {
  xs: "h-6 px-2 text-[11px]",
  sm: "h-7 px-2 text-xs",
  md: "h-8 px-2.5 text-sm",
};

const EDGE_MARGIN_PX = 8;
const GAP_PX = 4;
const MAX_MENU_HEIGHT_PX = 280;

interface MenuPosition {
  left: number;
  top?: number;
  bottom?: number;
  minWidth: number;
  maxHeight: number;
  placement: "below" | "above";
}

/**
 * Accessible in-DOM combobox/listbox replacing native HTML `<select>`.
 * Renders inside the webview DOM (never spawning a Chromium native popup window),
 * eliminating JetBrains JCEF Linux/HiDPI pointer-offset drift (`NR-009`).
 */
export function Select({
  id,
  value,
  options,
  onChange,
  placeholder = "Select…",
  disabled = false,
  size = "sm",
  searchable,
  searchPlaceholder = "Filter options…",
  ariaLabel,
  ariaLabelledBy,
  title,
  className = "",
  menuClassName = "",
  "data-testid": testId,
}: SelectProps) {
  const listboxId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const [menuPos, setMenuPos] = useState<MenuPosition | null>(null);

  const showSearch = searchable ?? options.length >= 10;

  const selectedOption = useMemo(
    () => options.find((o) => o.value === value) ?? null,
    [options, value]
  );

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        opt.value.toLowerCase().includes(q) ||
        (opt.detail?.toLowerCase().includes(q) ?? false)
    );
  }, [options, query]);

  const firstEnabledIndex = useCallback(
    (list: SelectOption[], start = 0, dir: 1 | -1 = 1) => {
      if (list.length === 0) return -1;
      for (let i = 0; i < list.length; i++) {
        const idx = (start + i * dir + list.length) % list.length;
        if (!list[idx]?.disabled) return idx;
      }
      return -1;
    },
    []
  );

  const closeMenu = useCallback((returnFocus = false) => {
    setOpen(false);
    setQuery("");
    setMenuPos(null);
    if (returnFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const openMenu = useCallback(() => {
    if (disabled) return;
    const dialogParent = triggerRef.current?.closest("dialog");
    setPortalTarget(dialogParent ?? document.body);
    setQuery("");
    const currentIdx = options.findIndex((o) => o.value === value && !o.disabled);
    setHighlightedIndex(currentIdx >= 0 ? currentIdx : firstEnabledIndex(options, 0, 1));
    setOpen(true);
  }, [disabled, firstEnabledIndex, options, value]);

  const commitOption = useCallback(
    (opt: SelectOption | undefined) => {
      if (!opt || opt.disabled) return;
      onChange(opt.value);
      closeMenu(true);
    },
    [closeMenu, onChange]
  );

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const measuredWidth = menuRef.current?.offsetWidth ?? 0;
    const measuredHeight = menuRef.current?.scrollHeight ?? 200;

    const minWidth = Math.min(Math.max(rect.width, 160), vw - EDGE_MARGIN_PX * 2);
    const effectiveWidth = Math.max(minWidth, Math.min(measuredWidth, vw - EDGE_MARGIN_PX * 2));
    const left = Math.max(
      EDGE_MARGIN_PX,
      Math.min(rect.left, vw - effectiveWidth - EDGE_MARGIN_PX)
    );

    const spaceBelow = vh - rect.bottom - GAP_PX - EDGE_MARGIN_PX;
    const spaceAbove = rect.top - GAP_PX - EDGE_MARGIN_PX;
    const wantAbove =
      spaceBelow < Math.min(MAX_MENU_HEIGHT_PX, measuredHeight) && spaceAbove > spaceBelow;

    if (wantAbove) {
      setMenuPos({
        left,
        bottom: Math.max(EDGE_MARGIN_PX, vh - rect.top + GAP_PX),
        minWidth,
        maxHeight: Math.max(120, Math.min(MAX_MENU_HEIGHT_PX, spaceAbove)),
        placement: "above",
      });
    } else {
      setMenuPos({
        left,
        top: Math.max(EDGE_MARGIN_PX, rect.bottom + GAP_PX),
        minWidth,
        maxHeight: Math.max(120, Math.min(MAX_MENU_HEIGHT_PX, spaceBelow)),
        placement: "below",
      });
    }
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, filteredOptions.length, updatePosition]);

  useEffect(() => {
    if (!open) return;
    if (showSearch) {
      searchRef.current?.focus();
    }
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      closeMenu(false);
    };
    const onScroll = (e: Event) => {
      const target = e.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      updatePosition();
    };
    const onResize = () => updatePosition();

    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [closeMenu, open, showSearch, updatePosition]);

  useEffect(() => {
    if (!open || highlightedIndex < 0) return;
    const node = optionRefs.current[highlightedIndex];
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [highlightedIndex, open]);

  useEffect(() => {
    if (!open) return;
    if (highlightedIndex >= filteredOptions.length || filteredOptions[highlightedIndex]?.disabled) {
      setHighlightedIndex(firstEnabledIndex(filteredOptions, 0, 1));
    }
  }, [filteredOptions, firstEnabledIndex, highlightedIndex, open]);

  const handleMenuKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      const next =
        highlightedIndex < 0
          ? firstEnabledIndex(filteredOptions, 0, 1)
          : firstEnabledIndex(filteredOptions, highlightedIndex + 1, 1);
      setHighlightedIndex(next);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      const next =
        highlightedIndex < 0
          ? firstEnabledIndex(filteredOptions, filteredOptions.length - 1, -1)
          : firstEnabledIndex(filteredOptions, highlightedIndex - 1, -1);
      setHighlightedIndex(next);
    } else if (e.key === "Home") {
      e.preventDefault();
      setHighlightedIndex(firstEnabledIndex(filteredOptions, 0, 1));
    } else if (e.key === "End") {
      e.preventDefault();
      setHighlightedIndex(firstEnabledIndex(filteredOptions, filteredOptions.length - 1, -1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      commitOption(filteredOptions[highlightedIndex]);
    } else if (e.key === " " && !(e.target instanceof HTMLInputElement)) {
      e.preventDefault();
      e.stopPropagation();
      commitOption(filteredOptions[highlightedIndex]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
    } else if (e.key === "Tab") {
      closeMenu(false);
    }
  };

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (open) {
      handleMenuKeyDown(e);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openMenu();
    }
  };

  const displayLabel = selectedOption ? selectedOption.label : placeholder;
  const activeDescendantId =
    open && highlightedIndex >= 0 && filteredOptions[highlightedIndex]
      ? `${listboxId}-opt-${highlightedIndex}`
      : undefined;

  const menu =
    open && portalTarget
      ? createPortal(
          <div
            ref={menuRef}
            data-hw-select-menu=""
            data-placement={menuPos?.placement ?? "below"}
            onKeyDown={handleMenuKeyDown}
            style={{
              position: "fixed",
              zIndex: 80,
              left: `${menuPos?.left ?? 0}px`,
              top: menuPos?.top !== undefined ? `${menuPos.top}px` : undefined,
              bottom: menuPos?.bottom !== undefined ? `${menuPos.bottom}px` : undefined,
              minWidth: `${menuPos?.minWidth ?? 160}px`,
              maxWidth: "min(28rem, calc(100vw - 16px))",
              boxShadow: "var(--hw-popover-shadow)",
              visibility: menuPos ? "visible" : "hidden",
            }}
            className={`overflow-hidden rounded-lg border border-[var(--hw-border-strong)] bg-[var(--hw-card)] text-[var(--hw-text)] ${menuClassName}`}
          >
            {showSearch && (
              <div className="flex items-center gap-1.5 border-b border-[var(--hw-border)] bg-[var(--hw-subtle)] px-2 py-1.5">
                <IconSearch className="h-3.5 w-3.5 shrink-0 text-[var(--hw-muted)]" />
                <input
                  ref={searchRef}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={searchPlaceholder}
                  aria-label={searchPlaceholder}
                  className="w-full min-w-0 bg-transparent text-xs text-[var(--hw-text)] placeholder:text-[var(--hw-muted)] focus:outline-none"
                />
              </div>
            )}
            <div
              id={listboxId}
              role="listbox"
              aria-label={ariaLabel}
              style={{ maxHeight: `${menuPos?.maxHeight ?? MAX_MENU_HEIGHT_PX}px` }}
              className="overflow-y-auto py-1"
            >
              {filteredOptions.length === 0 ? (
                <div className="px-3 py-2 text-xs text-[var(--hw-muted)]">No matching options</div>
              ) : (
                filteredOptions.map((opt, idx) => {
                  const selected = opt.value === value;
                  const highlighted = idx === highlightedIndex;
                  const prevGroup = idx > 0 ? filteredOptions[idx - 1]?.group : undefined;
                  const showGroupHeader = opt.group && opt.group !== prevGroup;
                  return (
                    <div key={`${opt.value}-${idx}`}>
                      {showGroupHeader && (
                        <div className="px-2.5 pb-0.5 pt-2 text-[10px] font-semibold uppercase tracking-wide text-[var(--hw-muted)]">
                          {opt.group}
                        </div>
                      )}
                      <button
                        ref={(el) => {
                          optionRefs.current[idx] = el;
                        }}
                        id={`${listboxId}-opt-${idx}`}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        aria-disabled={opt.disabled || undefined}
                        disabled={opt.disabled}
                        data-value={opt.value}
                        onPointerEnter={() => {
                          if (!opt.disabled) setHighlightedIndex(idx);
                        }}
                        onClick={() => commitOption(opt)}
                        className={`flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs transition disabled:cursor-not-allowed disabled:opacity-45 ${
                          highlighted
                            ? "bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
                            : selected
                            ? "bg-[var(--hw-subtle)] text-[var(--hw-text)]"
                            : "text-[var(--hw-text)] hover:bg-[var(--hw-subtle)]"
                        }`}
                      >
                        <span className="min-w-0 flex-1">
                          <span className={`block truncate ${selected ? "font-semibold" : "font-normal"}`}>
                            {opt.label}
                          </span>
                          {opt.detail && (
                            <span className="block truncate text-[10.5px] text-[var(--hw-muted)]">
                              {opt.detail}
                            </span>
                          )}
                        </span>
                        {selected && (
                          <IconCheck className="h-3.5 w-3.5 shrink-0 text-[var(--hw-accent-text)]" />
                        )}
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>,
          portalTarget
        )
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        data-testid={testId}
        data-value={value}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={activeDescendantId}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        title={title}
        disabled={disabled}
        onClick={() => (open ? closeMenu(false) : openMenu())}
        onKeyDown={handleTriggerKeyDown}
        className={`inline-flex min-w-0 items-center justify-between gap-1.5 rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-input-bg)] text-left text-[var(--hw-text)] transition hover:border-[var(--hw-accent)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--hw-accent)] disabled:cursor-not-allowed disabled:opacity-45 ${
          SIZE_CLASSES[size]
        } ${open ? "border-[var(--hw-accent)]" : ""} ${className}`}
      >
        <span
          className={`min-w-0 flex-1 truncate ${
            selectedOption ? "text-[var(--hw-text)]" : "text-[var(--hw-muted)]"
          }`}
        >
          {displayLabel}
        </span>
        <IconChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-[var(--hw-muted)] transition-transform ${
            open ? "rotate-180 text-[var(--hw-accent-text)]" : ""
          }`}
        />
      </button>
      {menu}
    </>
  );
}
