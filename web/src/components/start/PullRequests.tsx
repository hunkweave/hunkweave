import { useState } from "react";
import type { PrPreview, RepoSummary } from "../../types/start";
import type { StartApi } from "../../lib/startApi";
import { Button, InlineAlert, Input, Select } from "../ui";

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
      <h2 className="text-[11px] font-semibold uppercase tracking-wide text-[var(--hw-muted)]">Pull request</h2>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (canLookUp) void lookUp();
        }}
      >
        <Input
          aria-label="Pull request"
          mono
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="https://github.com/owner/repo/pull/12 or #12"
          className="flex-1"
        />
        {numberRef && (
          <Select
            ariaLabel="Repository for the PR number"
            value={repoPath}
            placeholder="in repository…"
            onChange={setRepoPath}
            options={[
              { value: "", label: "in repository…" },
              ...repos.map((r) => ({ value: r.path, label: r.name })),
            ]}
          />
        )}
        <Button
          type="submit"
          variant="secondary"
          size="sm"
          loading={busy}
          disabled={!canLookUp}
        >
          {busy ? "Looking up…" : "Look up"}
        </Button>
        {error && (
          <InlineAlert tone="danger" className="w-full">
            {error}
          </InlineAlert>
        )}
      </form>
      {prs.length > 0 && (
        <ul className="space-y-1.5">
          {prs.map((pr) => (
            <li
              key={pr.url}
              data-testid="pr-card"
              className="flex items-start justify-between gap-2 rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-2.5 py-1.5 text-xs"
            >
              <span className="min-w-0">
                <span className="font-mono text-[var(--hw-muted)]">
                  {pr.repo_name} #{pr.number}
                </span>{" "}
                <span className="font-medium text-[var(--hw-text)]">{pr.title}</span>
                <span className="block text-[var(--hw-text-secondary)]">
                  by {pr.author || "unknown"} · {pr.head_ref} → {pr.base_ref} ·{" "}
                  {pr.files === 0 ? (
                    "nothing to review"
                  ) : (
                    <>
                      {pr.files} file{pr.files === 1 ? "" : "s"} <span className="text-[var(--hw-success-text)]">+{pr.added}</span>{" "}
                      <span className="text-[var(--hw-danger-text)]">−{pr.removed}</span>
                    </>
                  )}
                </span>
              </span>
              <button
                type="button"
                aria-label={`Remove pull request ${pr.number}`}
                onClick={() => onRemove(pr.url)}
                className="px-1 text-[var(--hw-muted)] hover:text-[var(--hw-danger-text)]"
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
