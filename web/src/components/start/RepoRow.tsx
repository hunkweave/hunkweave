import { useState } from "react";
import type { DiffSize, OpenPr, RepoDetail, RepoSummary, ScopeChoice, UncommittedPart } from "../../types/start";
import { IconGitPullRequest } from "../ui/Icons";

export interface RowState {
  selected: boolean;
  loading: boolean;
  error: string | null;
  detail: RepoDetail | null;
  scope: ScopeChoice | null;
  sizeKey: string | null;
  size: DiffSize | null;
  sizing: boolean;
  sizeError: string | null;
}

export const emptyRow = (): RowState => ({
  selected: false,
  loading: false,
  error: null,
  detail: null,
  scope: null,
  sizeKey: null,
  size: null,
  sizing: false,
  sizeError: null,
});

export const scopeKey = (scope: ScopeChoice) => JSON.stringify(scope);

/** Ticked and inspected, but its size is not yet counted for the current scope. */
export const isPending = (row: RowState | undefined) =>
  Boolean(row?.selected && row.scope && (row.sizing || row.sizeKey !== scopeKey(row.scope)));

/** Ticked and counted for its current scope with at least one changed file. */
export const isIncludable = (row: RowState | undefined) =>
  Boolean(row?.selected && row.scope && row.size && row.size.files > 0 && !isPending(row));

const PART_LABEL: Record<UncommittedPart, string> = {
  all: "All uncommitted",
  staged: "Staged only",
  unstaged: "Unstaged only",
};

function defaultFor(kind: ScopeChoice["kind"], detail: RepoDetail | null): ScopeChoice {
  switch (kind) {
    case "uncommitted":
      return { kind, part: "all", untracked: true };
    case "branch":
      return { kind, base: detail?.base_branch ?? "main", include_uncommitted: false };
    case "recent":
      return { kind, oldest: detail?.recent_commits[0]?.sha ?? "", include_uncommitted: false };
    case "custom":
      return { kind, range: "HEAD~1..HEAD" };
  }
}

const control = "rounded border border-slate-300 bg-white px-1.5 py-0.5 text-xs text-slate-900";

function ScopePicker({
  scope,
  detail,
  onChange,
}: {
  scope: ScopeChoice;
  detail: RepoDetail | null;
  onChange: (scope: ScopeChoice) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-700">
      <select
        aria-label="Scope"
        value={scope.kind}
        onChange={(e) => onChange(defaultFor(e.target.value as ScopeChoice["kind"], detail))}
        className={control}
      >
        <option value="uncommitted">Uncommitted</option>
        <option value="branch">This branch vs base</option>
        <option value="recent">Recent commits</option>
        <option value="custom">Custom range</option>
      </select>

      {scope.kind === "uncommitted" && (
        <>
          <select
            aria-label="Uncommitted part"
            value={scope.part}
            onChange={(e) => onChange({ ...scope, part: e.target.value as UncommittedPart })}
            className={control}
          >
            {(Object.keys(PART_LABEL) as UncommittedPart[]).map((part) => (
              <option key={part} value={part}>
                {PART_LABEL[part]}
              </option>
            ))}
          </select>
          {scope.part !== "staged" && (
            <label className="inline-flex items-center gap-1">
              <input
                type="checkbox"
                checked={scope.untracked}
                onChange={(e) => onChange({ ...scope, untracked: e.target.checked })}
              />
              Include new untracked files
            </label>
          )}
        </>
      )}

      {scope.kind === "branch" && (
        <>
          <span>vs</span>
          <select
            aria-label="Base branch"
            value={scope.base}
            onChange={(e) => onChange({ ...scope, base: e.target.value })}
            className={control}
          >
            {Array.from(new Set([scope.base, ...(detail?.branches ?? [])])).map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>
        </>
      )}

      {scope.kind === "recent" && (
        <select
          aria-label="Oldest commit to include"
          value={scope.oldest}
          onChange={(e) => onChange({ ...scope, oldest: e.target.value })}
          className={`${control} max-w-[22rem]`}
        >
          {(detail?.recent_commits ?? []).map((c, idx) => (
            <option key={c.sha} value={c.sha}>
              {`${idx + 1} commit${idx === 0 ? "" : "s"} · ${c.short_sha} ${c.subject}`}
            </option>
          ))}
        </select>
      )}

      {(scope.kind === "branch" || scope.kind === "recent") && (
        <label className="inline-flex items-center gap-1">
          <input
            type="checkbox"
            checked={scope.include_uncommitted}
            onChange={(e) => onChange({ ...scope, include_uncommitted: e.target.checked })}
          />
          Also include uncommitted changes
        </label>
      )}

      {scope.kind === "custom" && (
        <input
          aria-label="Custom range"
          value={scope.range}
          onChange={(e) => onChange({ ...scope, range: e.target.value })}
          className={`${control} w-48 font-mono`}
          placeholder="v1.2..HEAD"
        />
      )}
    </div>
  );
}

export interface RepoRowProps {
  repo: RepoSummary;
  row: RowState | undefined;
  onToggle: (selected: boolean) => void;
  onScope: (scope: ScopeChoice) => void;
  onForget: () => void;
  onShowPrs?: () => Promise<OpenPr[]>;
  onPickPr?: (url: string) => void;
  disabled?: boolean;
  /** Open-PR URLs whose lookup is running. */
  pickingPrs?: string[];
}

export function RepoRow({ repo, row, onToggle, onScope, onForget, onShowPrs, onPickPr, disabled, pickingPrs }: RepoRowProps) {
  const selected = Boolean(row?.selected);
  const size = row?.size;
  const [openPrs, setOpenPrs] = useState<OpenPr[] | null>(null);
  const [prError, setPrError] = useState<string | null>(null);
  const [prLoading, setPrLoading] = useState(false);
  const showPrs = async () => {
    if (!onShowPrs) return;
    setPrLoading(true);
    setPrError(null);
    try {
      setOpenPrs(await onShowPrs());
    } catch (err) {
      setPrError(err instanceof Error ? err.message : String(err));
    } finally {
      setPrLoading(false);
    }
  };
  return (
    <li className="rounded-md border border-slate-200 bg-white px-3 py-2 shadow-2xs">
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="checkbox"
          aria-label={`Review ${repo.name}`}
          checked={selected}
          disabled={disabled || (repo.missing && !selected)}
          onChange={(e) => onToggle(e.target.checked)}
        />
        <span className="font-mono text-xs font-semibold text-slate-900">{repo.name}</span>
        <span className="truncate font-mono text-[11px] text-slate-500" title={repo.path}>
          {repo.path}
        </span>
        {repo.branch && <span className="font-mono text-[11px] text-slate-600">{repo.branch}</span>}
        {(repo.missing || repo.error) && (
          <span className="text-[11px] text-rose-700">{repo.error ?? "folder is no longer a git repository"}</span>
        )}
        <span className="ml-auto flex items-center gap-2">
          {selected && (
            <span className="font-mono text-[11px] tabular-nums text-slate-700" data-testid={`counts-${repo.name}`}>
              {row?.loading || isPending(row)
                ? "counting…"
                : row?.error || row?.sizeError
                ? `${row?.error ?? row?.sizeError} — untick to continue`
                : size ? (
                  size.files === 0 ? (
                    "nothing to review"
                  ) : (
                    <span title={`${size.files} changed files, ${size.added} additions, ${size.removed} deletions`}>
                      <span className="text-slate-600">{size.files} files</span>{" "}
                      <span className="font-medium text-emerald-700">+{size.added}</span>{" "}
                      <span className="font-medium text-rose-700">−{size.removed}</span>
                    </span>
                  )
                ) : (
                  ""
                )}
            </span>
          )}
          {onShowPrs && (
            <button
              type="button"
              onClick={() => void showPrs()}
              disabled={prLoading}
              aria-label="Show open PRs"
              title={prLoading ? "Loading open pull requests…" : "Show open pull requests"}
              className={`inline-flex h-6 w-6 items-center justify-center rounded border text-xs transition disabled:opacity-50 ${
                openPrs
                  ? "border-sky-300 bg-sky-50 text-sky-700 hover:bg-sky-100"
                  : "border-slate-200 bg-slate-50 text-slate-600 hover:border-slate-300 hover:bg-slate-100 hover:text-sky-700"
              }`}
            >
              <IconGitPullRequest className={`h-3.5 w-3.5 ${prLoading ? "animate-pulse" : ""}`} />
            </button>
          )}
          <button
            type="button"
            aria-label={`Forget ${repo.name}`}
            title={`Remove ${repo.name} from list`}
            onClick={onForget}
            className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:bg-rose-50 hover:text-rose-700"
          >
            ×
          </button>
        </span>
      </div>
      {selected && row?.scope && (
        <div className="mt-1.5 pl-6">
          <ScopePicker scope={row.scope} detail={row.detail} onChange={onScope} />
        </div>
      )}
      {onShowPrs && (prError || openPrs !== null) && (
        <div className="mt-1.5 border-t border-slate-100 pt-1.5 pl-6 text-xs">
          {prError && (
            <span role="alert" className="text-rose-700">
              {prError}
            </span>
          )}
          {openPrs && openPrs.length === 0 && <span className="text-slate-500">No open pull requests</span>}
          {openPrs && openPrs.length > 0 && (
            <ul className="space-y-0.5">
              {openPrs.map((pr) => (
                <li key={pr.url}>
                  <button
                    type="button"
                    onClick={() => onPickPr?.(pr.url)}
                    disabled={pickingPrs?.includes(pr.url)}
                    className="text-left text-slate-700 hover:text-sky-700 disabled:opacity-50"
                  >
                    #{pr.number} {pr.title} — {pr.author || "unknown"}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}
