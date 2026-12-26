import { useEffect, useMemo, useRef, useState } from "react";
import { IconSearch } from "../ui/Icons";

export type CommandPaletteGroup =
  | "Actions"
  | "Diff Mode"
  | "Chapters"
  | "Files"
  | "Theme"
  | "Accent";

export interface CommandPaletteItem {
  id: string;
  group: CommandPaletteGroup;
  label: string;
  detail?: string;
  shortcut?: string;
  active?: boolean;
  onSelect: () => void;
}

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  items: CommandPaletteItem[];
}

const GROUP_ORDER: CommandPaletteGroup[] = [
  "Actions",
  "Diff Mode",
  "Chapters",
  "Files",
  "Theme",
  "Accent",
];

/** Global Cmd/Ctrl+K fuzzy command palette across actions, files, chapters, diff modes, themes, and accents. */
export function CommandPalette({ open, onClose, items }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    const id = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, [open]);

  const filtered = useMemo(() => {
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length === 0) return items;
    return items.filter((item) => {
      const hay = `${item.group} ${item.label} ${item.detail ?? ""}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }, [items, query]);

  const ordered = useMemo(() => {
    const out: CommandPaletteItem[] = [];
    for (const group of GROUP_ORDER) {
      for (const item of filtered) {
        if (item.group === group) out.push(item);
      }
    }
    return out;
  }, [filtered]);

  useEffect(() => {
    setActiveIndex((curr) => (ordered.length === 0 ? 0 : Math.min(curr, ordered.length - 1)));
  }, [ordered.length]);

  if (!open) return null;

  const runItem = (item: CommandPaletteItem) => {
    onClose();
    item.onSelect();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Command Palette"
      data-testid="command-palette"
      className="fixed inset-0 z-50 flex items-start justify-center bg-slate-950/45 px-4 pt-[12vh] backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          setActiveIndex((i) => (ordered.length === 0 ? 0 : (i + 1) % ordered.length));
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          setActiveIndex((i) =>
            ordered.length === 0 ? 0 : (i - 1 + ordered.length) % ordered.length
          );
        } else if (e.key === "Enter") {
          const item = ordered[activeIndex];
          if (item) {
            e.preventDefault();
            runItem(item);
          }
        }
      }}
    >
      <div className="flex max-h-[65vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-[var(--hw-border-strong)] bg-[var(--hw-card)] text-[var(--hw-text)] shadow-2xl">
        <div className="flex items-center gap-2 border-b border-[var(--hw-border)] px-3.5 py-2.5">
          <IconSearch className="h-4 w-4 shrink-0 text-slate-400" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            placeholder="Search files, chapters, diff modes, themes, actions…"
            aria-label="Command palette search"
            className="w-full bg-transparent text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none"
          />
          <kbd className="shrink-0 rounded border border-[var(--hw-border)] bg-[var(--hw-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
            Esc
          </kbd>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto py-1.5">
          {ordered.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-slate-500">
              No matching commands or files.
            </div>
          ) : (
            ordered.map((item, idx) => {
              const showHeader = idx === 0 || ordered[idx - 1].group !== item.group;
              const isSelected = idx === activeIndex;
              return (
                <div key={item.id}>
                  {showHeader && (
                    <div className="px-3.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                      {item.group}
                    </div>
                  )}
                  <button
                    type="button"
                    data-active={isSelected ? "true" : "false"}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => runItem(item)}
                    className={`flex w-full items-center justify-between gap-3 px-3.5 py-1.5 text-left text-xs transition ${
                      isSelected
                        ? "bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
                        : "text-slate-800 hover:bg-[var(--hw-subtle)]"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-medium">{item.label}</span>
                      {item.detail && (
                        <span className="truncate font-mono text-[10.5px] opacity-70">
                          {item.detail}
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {item.active && (
                        <span className="rounded-full bg-[var(--hw-accent)] px-1.5 py-0.5 text-[9.5px] font-semibold text-[var(--hw-accent-btn-text)]">
                          Active
                        </span>
                      )}
                      {item.shortcut && (
                        <kbd className="rounded border border-[var(--hw-border)] bg-[var(--hw-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
                          {item.shortcut}
                        </kbd>
                      )}
                    </div>
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
