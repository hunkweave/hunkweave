import { useState } from "react";
import type { PrPreview, RepoSummary } from "../../types/start";
import type { StartApi } from "../../lib/startApi";

const isNumber = (s: string) => /^#?\d+$/.test(s.trim());
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface PullRequestsProps {
  api: StartApi;
  prs: PrPreview[];
  repos: RepoSummary[];
  onAdd: (pr: PrPreview) => void;
  onRemove: (url: string) => void;
}

export function PullRequests({ api, prs, repos, onAdd, onRemove }: PullRequestsProps) {
  const [text, setText] = useState("");
  const [repoPath, setRepoPath] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const numberRef = isNumber(text);
  const canLookUp = text.trim() !== "" && !busy && (!numberRef || repoPath !== "");

  const lookUp = async () => {
    const asked = text;
    setBusy(true);
    setError(null);
    try {
      onAdd(await api.lookupPr(asked.trim(), numberRef ? repoPath : null));
      setText((now) => (now === asked ? "" : now));
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Pull requests" className="space-y-2">
      <h2 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Pull request</h2>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (canLookUp) void lookUp();
        }}
      >
        <input
          aria-label="Pull request"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="https://github.com/owner/repo/pull/12 or #12"
          className="min-w-[20rem] flex-1 rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs text-slate-900 placeholder:text-slate-400"
        />
        {numberRef && (
          <select
            aria-label="Repository for the PR number"
            value={repoPath}
            onChange={(e) => setRepoPath(e.target.value)}
            className="rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900"
          >
            <option value="">in repository…</option>
            {repos.map((r) => (
              <option key={r.path} value={r.path}>
                {r.name}
              </option>
            ))}
          </select>
        )}
        <button
          type="submit"
          disabled={!canLookUp}
          className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-40"
        >
          {busy ? "Looking up…" : "Look up"}
        </button>
        {error && (
          <span role="alert" className="w-full text-xs text-rose-700">
            {error}
          </span>
        )}
      </form>
      {prs.length > 0 && (
        <ul className="space-y-1.5">
          {prs.map((pr) => (
            <li
              key={pr.url}
              data-testid="pr-card"
              className="flex items-start justify-between gap-2 rounded border border-slate-200 bg-white px-2.5 py-1.5 text-xs shadow-2xs"
            >
              <span className="min-w-0">
                <span className="font-mono text-slate-500">
                  {pr.repo_name} #{pr.number}
                </span>{" "}
                <span className="font-medium text-slate-900">{pr.title}</span>
                <span className="block text-slate-600">
                  by {pr.author || "unknown"} · {pr.head_ref} → {pr.base_ref} ·{" "}
                  {pr.files === 0 ? (
                    "nothing to review"
                  ) : (
                    <>
                      {pr.files} file{pr.files === 1 ? "" : "s"} <span className="text-emerald-700">+{pr.added}</span>{" "}
                      <span className="text-rose-700">−{pr.removed}</span>
                    </>
                  )}
                </span>
              </span>
              <button
                type="button"
                aria-label={`Remove pull request ${pr.number}`}
                onClick={() => onRemove(pr.url)}
                className="px-1 text-slate-400 hover:text-rose-700"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
