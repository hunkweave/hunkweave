import { useEffect, useRef, useState } from "react";
import type { RecentReviewItem, ScopeChoice } from "../../types/start";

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
  const skipFirstSearch = useRef(true);

  useEffect(() => {
    if (skipFirstSearch.current) {
      skipFirstSearch.current = false;
      return;
    }
    const timer = window.setTimeout(() => onSearch(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [onSearch, query]);

  return (
    <section
      aria-label="Recent reviews"
      className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-2xs"
    >
      <div className="flex items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/80 px-3 py-2">
        <h2 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          Recent reviews
        </h2>
        <span className="rounded-full bg-slate-200/70 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-700">
          {items.length}
        </span>
      </div>
      <div className="border-b border-slate-100 px-3 py-2">
        <input
          type="search"
          aria-label="Search recent reviews"
          placeholder="Search title, repository, or review ID"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800 outline-none focus:border-sky-500 focus:ring-1 focus:ring-sky-500"
        />
      </div>
      <ul className="max-h-[calc(100vh-12rem)] divide-y divide-slate-100 overflow-y-auto">
        {items.map((item) => {
          const scope = item.repos
            .map((r) => `${r.name} · ${r.pr_url ? prLabel(r.pr_url) : scopeText(r.scope)}`)
            .join(" + ");
          return (
            <li key={item.id} className="space-y-1.5 px-3 py-2.5 transition hover:bg-slate-50">
              <div className="flex items-start justify-between gap-2">
                {editingId === item.id ? (
                  <form
                    className="flex min-w-0 flex-1 gap-1"
                    onSubmit={(event) => {
                      event.preventDefault();
                      onRename(item.id, editTitle);
                      setEditingId(null);
                    }}
                  >
                    <input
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
                      className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1 text-xs"
                    />
                    <button
                      type="submit"
                      disabled={!editTitle.trim()}
                      className="text-[11px] text-sky-700 disabled:opacity-40"
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      className="text-[11px] text-slate-500"
                    >
                      Cancel
                    </button>
                  </form>
                ) : (
                  <div className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-slate-800" title={item.title}>
                      {item.title}
                    </span>
                    <span className="block truncate text-[11px] text-slate-500" title={scope}>
                      {scope}
                    </span>
                  </div>
                )}
                {item.open && (
                  <span className="shrink-0 rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-800">
                    open
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500">
                  <span className="font-mono">
                    {item.total != null
                      ? `${item.reviewed ?? 0}/${item.total} reviewed`
                      : "not opened yet"}
                  </span>
                  {Boolean(item.open_notes) && (
                    <span className="text-amber-700">
                      {item.open_notes} open note{item.open_notes === 1 ? "" : "s"}
                    </span>
                  )}
                  <span>{ago(item.last_opened_at)}</span>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {item.open && (
                    <>
                      <button
                        type="button"
                        disabled={!canForkWithContext}
                        onClick={() => onForkWithContext(item.id)}
                        title={
                          canForkWithContext
                            ? "Create a new version from this review's current snapshot"
                            : "Add editor context before creating a version"
                        }
                        className="text-[11px] text-sky-700 hover:text-sky-900 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        + Context version
                      </button>
                      <button
                        type="button"
                        onClick={() => onClose(item.id)}
                        className="text-[11px] text-slate-500 hover:text-rose-700"
                      >
                        Close
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => onResume(item.id)}
                    className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                  >
                    Resume
                  </button>
                  {!editingId && (
                    confirmDeleteId === item.id ? (
                      <>
                        <button
                          type="button"
                          aria-label={`Confirm delete ${item.title}`}
                          onClick={() => {
                            setConfirmDeleteId(null);
                            onDelete(item.id);
                          }}
                          className="rounded border border-rose-300 bg-rose-50 px-1.5 py-0.5 text-[11px] font-medium text-rose-800 hover:bg-rose-100"
                        >
                          Confirm delete
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="text-[11px] text-slate-500 hover:text-slate-700"
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          aria-label={`Rename ${item.title}`}
                          onClick={() => {
                            setConfirmDeleteId(null);
                            setEditTitle(item.title);
                            setEditingId(item.id);
                          }}
                          className="text-[11px] text-slate-500 hover:text-sky-700"
                        >
                          Rename
                        </button>
                        <button
                          type="button"
                          aria-label={`Delete ${item.title}`}
                          onClick={() => setConfirmDeleteId(item.id)}
                          className="text-[11px] text-slate-500 hover:text-rose-700"
                        >
                          Delete
                        </button>
                      </>
                    )
                  )}
                </div>
              </div>
            </li>
          );
        })}
        {items.length === 0 && (
          <li className="px-3 py-4 text-center text-xs text-slate-500">
            {query.trim() ? "No reviews match your search." : "No recent reviews."}
          </li>
        )}
      </ul>
    </section>
  );
}
