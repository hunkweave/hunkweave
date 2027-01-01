import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { RecentReviewItem, ScopeChoice } from "../../types/start";
import { Input } from "../ui";
import {
  IconArrowUpRight,
  IconEdit,
  IconMoreHorizontal,
  IconPlus,
  IconSearch,
  IconTrash,
  IconX,
} from "../ui/Icons";

function scopeText(scope: ScopeChoice): string {
  switch (scope.kind) {
    case "uncommitted":
      return `${{ all: "uncommitted", staged: "staged", unstaged: "unstaged" }[scope.part]}${
        scope.part !== "staged" && !scope.untracked ? " (tracked only)" : ""
      }`;
    case "branch":
      return `vs ${scope.base}${scope.include_uncommitted ? " + uncommitted" : ""}`;
    case "recent":
      return "recent commits";
    case "custom":
      return scope.range;
  }
}

const prLabel = (url: string) => url.replace(/\/+$/, "").split("/").slice(-2).join("/");

function ago(unix: number): string {
  const secs = Math.max(0, Date.now() / 1000 - unix);
  if (secs < 3600) return `${Math.max(1, Math.round(secs / 60))} min ago`;
  if (secs < 86400) return `${Math.round(secs / 3600)} h ago`;
  return `${Math.round(secs / 86400)} d ago`;
}

export interface RecentReviewsProps {
  items: RecentReviewItem[];
  onResume: (id: string) => void;
  onClose: (id: string) => void;
  canForkWithContext: boolean;
  onForkWithContext: (id: string) => void;
  onSearch: (query: string) => void;
  onRename: (id: string, title: string) => void;
  onDelete: (id: string) => void;
}

export function RecentReviews({
  items,
  onResume,
  onClose,
  canForkWithContext,
  onForkWithContext,
  onSearch,
  onRename,
  onDelete,
}: RecentReviewsProps) {
  const [query, setQuery] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [openMenu, setOpenMenu] = useState<{
    itemId: string;
    left: number;
    top?: number;
    bottom?: number;
  } | null>(null);
  const openMenuId = openMenu?.itemId ?? null;
  const activeMenuItem = openMenu ? items.find((i) => i.id === openMenu.itemId) ?? null : null;
  const skipFirstSearch = useRef(true);
  const listRef = useRef<HTMLUListElement | null>(null);

  const toggleItemMenu = (item: RecentReviewItem, button: HTMLButtonElement) => {
    if (openMenu?.itemId === item.id) {
      setOpenMenu(null);
      return;
    }
    const rect = button.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const menuWidth = 176;
    const estHeight = item.open ? 152 : 88;
    const left = Math.max(8, Math.min(rect.right - menuWidth, vw - menuWidth - 8));
    if (vh - rect.bottom < estHeight + 12 && rect.top > estHeight + 12) {
      setOpenMenu({ itemId: item.id, left, bottom: Math.max(8, vh - rect.top + 4) });
    } else {
      setOpenMenu({ itemId: item.id, left, top: Math.max(8, rect.bottom + 4) });
    }
  };

  useEffect(() => {
    if (skipFirstSearch.current) {
      skipFirstSearch.current = false;
      return;
    }
    const timer = window.setTimeout(() => onSearch(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [onSearch, query]);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-review-menu-root]") || target?.closest("[data-review-menu-portal]")) {
        return;
      }
      setOpenMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpenMenu(null);
      }
    };
    const onScroll = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest?.("[data-review-menu-portal]")) return;
      setOpenMenu(null);
    };
    const onResize = () => setOpenMenu(null);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [openMenu]);

  return (
    <section
      aria-label="Recent reviews"
      className="overflow-hidden rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] shadow-2xs"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-3 py-2">
        <h2 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          Recent reviews
        </h2>
        <span className="rounded-full bg-[var(--hw-subtle)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-700">
          {items.length}
        </span>
      </div>
      <div className="border-b border-[var(--hw-border)] px-3 py-2">
        <Input
          type="search"
          aria-label="Search recent reviews"
          placeholder="Search title, repository, or review ID"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          startIcon={<IconSearch className="h-3.5 w-3.5" />}
          wrapperClassName="w-full"
        />
      </div>
      <ul ref={listRef} className="max-h-[calc(100vh-12rem)] space-y-2 overflow-y-auto bg-[var(--hw-canvas)] p-2.5">
        {items.map((item) => {
          const scope = item.repos
            .map((r) => `${r.name} · ${r.pr_url ? prLabel(r.pr_url) : scopeText(r.scope)}`)
            .join(" + ");
          const pct =
            item.total != null && item.total > 0
              ? Math.min(100, Math.round(((item.reviewed ?? 0) / item.total) * 100))
              : null;
          const menuOpen = openMenuId === item.id;
          return (
            <li
              key={item.id}
              className="relative rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] px-3 py-2 shadow-2xs transition hover:border-[var(--hw-border-strong)] hover:bg-[var(--hw-subtle)]/40"
            >
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 sm:flex-nowrap">
                {editingId === item.id ? (
                  <form
                    className="flex min-w-0 flex-1 items-center gap-1.5"
                    onSubmit={(event) => {
                      event.preventDefault();
                      onRename(item.id, editTitle);
                      setEditingId(null);
                    }}
                  >
                    <Input
                      autoFocus
                      maxLength={120}
                      aria-label={`Title for ${item.id}`}
                      value={editTitle}
                      onChange={(event) => setEditTitle(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          setEditingId(null);
                        }
                      }}
                      className="flex-1"
                    />
                    <button
                      type="submit"
                      disabled={!editTitle.trim()}
                      className="rounded-md bg-[var(--hw-accent)] px-2 py-1 text-[11px] font-medium text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-40"
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      className="rounded-md border border-[var(--hw-border)] px-2 py-1 text-[11px] text-slate-600 hover:bg-[var(--hw-subtle)]"
                    >
                      Cancel
                    </button>
                  </form>
                ) : (
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className="truncate text-xs font-semibold text-slate-900"
                        title={item.title}
                      >
                        {item.title}
                      </span>
                      {item.open && (
                        <span className="shrink-0 rounded-full border border-[var(--hw-border)] bg-[var(--hw-accent-soft)] px-1.5 py-0 text-[9px] font-bold uppercase text-[var(--hw-accent-text)]">
                          open
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[10.5px] text-slate-500">
                      <span className="truncate" title={scope}>
                        {scope}
                      </span>
                      <span className="shrink-0 text-slate-400">· {ago(item.last_opened_at)}</span>
                    </div>
                  </div>
                )}

                {editingId !== item.id && (
                  <div className="flex shrink-0 items-center gap-2.5">
                    <div className="flex items-center gap-1.5">
                      {pct !== null && (
                        <div className="h-1.5 w-14 overflow-hidden rounded-full bg-[var(--hw-subtle)]">
                          <div
                            className="h-full rounded-full bg-emerald-500 transition-all"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      )}
                      <span className="whitespace-nowrap font-mono text-[10px] text-slate-600">
                        {item.total != null
                          ? `${item.reviewed ?? 0}/${item.total} reviewed`
                          : "not opened yet"}
                      </span>
                    </div>
                    {Boolean(item.open_notes) && (
                      <span className="whitespace-nowrap rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                        {item.open_notes} note{item.open_notes === 1 ? "" : "s"}
                      </span>
                    )}
                  </div>
                )}

                {confirmDeleteId !== item.id && (
                  <div className="flex shrink-0 items-center gap-1.5" data-review-menu-root>
                    <button
                      type="button"
                      onClick={() => onResume(item.id)}
                      className="inline-flex h-7 items-center gap-1 rounded-md bg-[var(--hw-accent)] px-2.5 text-[11px] font-semibold text-[var(--hw-accent-btn-text)] shadow-2xs transition hover:bg-[var(--hw-accent-hover)]"
                    >
                      <span>Resume</span>
                      <IconArrowUpRight className="h-3 w-3" />
                    </button>

                    {!editingId && (
                      <div className="relative">
                        <button
                          type="button"
                          aria-label={`More actions for ${item.title}`}
                          aria-haspopup="menu"
                          aria-expanded={menuOpen}
                          title="More actions"
                          onClick={(e) => toggleItemMenu(item, e.currentTarget)}
                          className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-600 transition hover:bg-[var(--hw-subtle)] hover:text-slate-900"
                        >
                          <IconMoreHorizontal className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {confirmDeleteId === item.id && (
                <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5">
                  <span className="text-[11px] font-medium text-rose-800">Delete this review?</span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(null)}
                      className="rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 py-0.5 text-[11px] text-slate-600 hover:bg-[var(--hw-subtle)]"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      aria-label={`Confirm delete ${item.title}`}
                      onClick={() => {
                        setConfirmDeleteId(null);
                        onDelete(item.id);
                      }}
                      className="rounded border border-rose-300 bg-rose-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-rose-700"
                    >
                      Confirm delete
                    </button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
        {items.length === 0 && (
          <li className="rounded-lg border border-dashed border-[var(--hw-border)] bg-[var(--hw-card)] px-3 py-6 text-center text-xs text-slate-500">
            {query.trim() ? "No reviews match your search." : "No recent reviews."}
          </li>
        )}
      </ul>
      {openMenu &&
        activeMenuItem &&
        createPortal(
          <div
            role="menu"
            data-review-menu-portal=""
            aria-label={`Actions for ${activeMenuItem.title}`}
            style={{
              position: "fixed",
              zIndex: 80,
              left: openMenu.left,
              top: openMenu.top,
              bottom: openMenu.bottom,
            }}
            className="w-44 overflow-hidden rounded-lg border border-[var(--hw-border-strong)] bg-[var(--hw-card)] py-1 shadow-lg"
          >
            {activeMenuItem.open && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!canForkWithContext}
                  onClick={() => {
                    setOpenMenu(null);
                    onForkWithContext(activeMenuItem.id);
                  }}
                  title={
                    canForkWithContext
                      ? "Create a new version from this review's current snapshot"
                      : "Add editor context before creating a version"
                  }
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] text-[var(--hw-accent-text)] transition hover:bg-[var(--hw-accent-soft)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <IconPlus className="h-3.5 w-3.5 shrink-0" />
                  <span>+ Context version</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOpenMenu(null);
                    onClose(activeMenuItem.id);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] text-slate-700 transition hover:bg-[var(--hw-subtle)]"
                >
                  <IconX className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                  <span>Close</span>
                </button>
                <div className="my-1 border-t border-[var(--hw-border)]" />
              </>
            )}
            <button
              type="button"
              role="menuitem"
              aria-label={`Rename ${activeMenuItem.title}`}
              onClick={() => {
                setOpenMenu(null);
                setConfirmDeleteId(null);
                setEditTitle(activeMenuItem.title);
                setEditingId(activeMenuItem.id);
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] text-slate-700 transition hover:bg-[var(--hw-subtle)]"
            >
              <IconEdit className="h-3.5 w-3.5 shrink-0 text-slate-500" />
              <span>Rename</span>
            </button>
            <button
              type="button"
              role="menuitem"
              aria-label={`Delete ${activeMenuItem.title}`}
              onClick={() => {
                setOpenMenu(null);
                setConfirmDeleteId(activeMenuItem.id);
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] text-rose-700 transition hover:bg-rose-50"
            >
              <IconTrash className="h-3.5 w-3.5 shrink-0" />
              <span>Delete</span>
            </button>
          </div>,
          document.body
        )}
    </section>
  );
}
