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
}

export function RecentReviews({ items, onResume, onClose }: RecentReviewsProps) {
  if (items.length === 0) return null;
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
      <ul className="max-h-[calc(100vh-12rem)] divide-y divide-slate-100 overflow-y-auto">
        {items.map((item) => {
          const title = item.repos
            .map((r) => `${r.name} · ${r.pr_url ? prLabel(r.pr_url) : scopeText(r.scope)}`)
            .join(" + ");
          return (
            <li key={item.id} className="space-y-1.5 px-3 py-2.5 transition hover:bg-slate-50">
              <div className="flex items-start justify-between gap-2">
                <span className="min-w-0 flex-1 truncate text-xs font-medium text-slate-800" title={title}>
                  {title}
                </span>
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
                    <button
                      type="button"
                      onClick={() => onClose(item.id)}
                      className="text-[11px] text-slate-500 hover:text-rose-700"
                    >
                      Close
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onResume(item.id)}
                    className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                  >
                    Resume
                  </button>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
