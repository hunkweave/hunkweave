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
    <section aria-label="Recent reviews">
      <h2 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Recent reviews</h2>
      <ul className="mt-1.5 space-y-1">
        {items.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center gap-2 rounded border border-transparent px-2 py-1.5 hover:border-slate-200 hover:bg-white">
            <span className="min-w-0 flex-1 truncate text-xs text-slate-800">
              {item.repos
                .map((r) => `${r.name} · ${r.pr_url ? prLabel(r.pr_url) : scopeText(r.scope)}`)
                .join("  +  ")}
            </span>
            <span className="font-mono text-[11px] text-slate-500">
              {item.total != null ? `${item.reviewed ?? 0}/${item.total} reviewed` : "not opened yet"}
            </span>
            {Boolean(item.open_notes) && (
              <span className="text-[11px] text-amber-700">
                {item.open_notes} open note{item.open_notes === 1 ? "" : "s"}
              </span>
            )}
            <span className="text-[11px] text-slate-500">{ago(item.last_opened_at)}</span>
            {item.open && <span className="rounded border border-sky-200 bg-sky-50 px-1.5 text-[10px] text-sky-800">open</span>}
            <button
              type="button"
              onClick={() => onResume(item.id)}
              className="rounded border border-slate-300 bg-white px-2 py-0.5 text-xs text-slate-700 hover:bg-slate-100"
            >
              Resume
            </button>
            {item.open && (
              <button
                type="button"
                onClick={() => onClose(item.id)}
                className="text-xs text-slate-500 hover:text-rose-700"
              >
                Close
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
