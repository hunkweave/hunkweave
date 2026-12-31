import { useState } from "react";
import type { CommitPage, DiffSize, OpenPr, RepoDetail, RepoSummary, ScopeChoice, UncommittedPart } from "../../types/start";
import { Checkbox, Select, Spinner } from "../ui";
import { IconGitPullRequest } from "../ui/Icons";
import { CommitRangePicker } from "./CommitRangePicker";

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
    case "custom":
      return { kind: "custom", range: "HEAD~1..HEAD", include_uncommitted: false };
  }
}

function ScopePicker({
  repoName,
  scope,
  detail,
  onListCommits,
  onChange,
}: {
  repoName: string;
  scope: ScopeChoice;
  detail: RepoDetail | null;
  onListCommits?: (opts: { query?: string; offset?: number; limit?: number }) => Promise<CommitPage>;
  onChange: (scope: ScopeChoice) => void;
}) {
  const selectValue = scope.kind === "recent" ? "custom" : scope.kind;
  const commitRange =
    scope.kind === "custom"
      ? scope.range
      : scope.kind === "recent"
      ? scope.oldest
        ? `${scope.oldest.slice(0, 12)}^..HEAD`
        : "HEAD~1..HEAD"
      : "HEAD~1..HEAD";
  const includeUncommitted =
    scope.kind === "branch" || scope.kind === "recent"
      ? scope.include_uncommitted
      : scope.kind === "custom"
      ? Boolean(scope.include_uncommitted)
      : false;

  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--hw-text-secondary)]">
      <Select
        size="xs"
        ariaLabel="Scope"
        value={selectValue}
        onChange={(next) => onChange(defaultFor(next as ScopeChoice["kind"], detail))}
        options={[
          { value: "uncommitted", label: "Uncommitted" },
          { value: "branch", label: "This branch vs base" },
          { value: "custom", label: "Commit range" },
        ]}
      />

      {scope.kind === "uncommitted" && (
        <>
          <Select
            size="xs"
            ariaLabel="Uncommitted part"
            value={scope.part}
            onChange={(next) => onChange({ ...scope, part: next as UncommittedPart })}
            options={(Object.keys(PART_LABEL) as UncommittedPart[]).map((part) => ({
              value: part,
              label: PART_LABEL[part],
            }))}
          />
          {scope.part !== "staged" && (
            <Checkbox
              label="Include new untracked files"
              checked={scope.untracked}
              onChange={(e) => onChange({ ...scope, untracked: e.target.checked })}
            />
          )}
        </>
      )}

      {scope.kind === "branch" && (
        <>
          <span>vs</span>
          <Select
            size="xs"
            ariaLabel="Base branch"
            value={scope.base}
            searchable={(detail?.branches?.length ?? 0) >= 8}
            onChange={(next) => onChange({ ...scope, base: next })}
            options={Array.from(new Set([scope.base, ...(detail?.branches ?? [])])).map((b) => ({
              value: b,
              label: b,
            }))}
          />
          <Checkbox
            label="Also include uncommitted changes"
            checked={scope.include_uncommitted}
            onChange={(e) => onChange({ ...scope, include_uncommitted: e.target.checked })}
          />
        </>
      )}

      {(scope.kind === "custom" || scope.kind === "recent") && (
        <CommitRangePicker
          repoName={repoName}
          range={commitRange}
          includeUncommitted={includeUncommitted}
          initialCommits={detail?.recent_commits ?? []}
          onListCommits={onListCommits}
          onChange={({ range, include_uncommitted }) =>
            onChange({ kind: "custom", range, include_uncommitted })
          }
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
  onListCommits?: (opts: { query?: string; offset?: number; limit?: number }) => Promise<CommitPage>;
  disabled?: boolean;
  /** Open-PR URLs whose lookup is running. */
  pickingPrs?: string[];
}

export function RepoRow({ repo, row, onToggle, onScope, onForget, onShowPrs, onPickPr, onListCommits, disabled, pickingPrs }: RepoRowProps) {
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
    <li className="rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <Checkbox
          aria-label={`Review ${repo.name}`}
          checked={selected}
          disabled={disabled || (repo.missing && !selected)}
          onChange={(e) => onToggle(e.target.checked)}
        />
        <span className="font-mono text-xs font-semibold text-[var(--hw-text)]">{repo.name}</span>
        <span className="truncate font-mono text-[11px] text-[var(--hw-muted)]" title={repo.path}>
          {repo.path}
        </span>
        {repo.branch && <span className="font-mono text-[11px] text-[var(--hw-text-secondary)]">{repo.branch}</span>}
        {(repo.missing || repo.error) && (
          <span className="text-[11px] text-[var(--hw-danger-text)]">{repo.error ?? "folder is no longer a git repository"}</span>
        )}
        <span className="ml-auto flex items-center gap-2">
          {selected && (
            <span className="font-mono text-[11px] tabular-nums text-[var(--hw-text-secondary)]" data-testid={`counts-${repo.name}`}>
              {row?.loading || isPending(row)
                ? "counting…"
                : row?.error || row?.sizeError
                ? `${row?.error ?? row?.sizeError} — untick to continue`
                : size ? (
                  size.files === 0 ? (
                    "nothing to review"
                  ) : (
                    <span title={`${size.files} changed files, ${size.added} additions, ${size.removed} deletions`}>
                      <span className="text-[var(--hw-text-secondary)]">{size.files} files</span>{" "}
                      <span className="font-medium text-[var(--hw-success-text)]">+{size.added}</span>{" "}
                      <span className="font-medium text-[var(--hw-danger-text)]">−{size.removed}</span>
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
                  ? "border-[var(--hw-info-border)] bg-[var(--hw-info-bg)] text-[var(--hw-info-text)]"
                  : "border-[var(--hw-border)] bg-[var(--hw-subtle)] text-[var(--hw-text-secondary)] hover:border-[var(--hw-border-strong)] hover:text-[var(--hw-accent-text)]"
              }`}
            >
              {prLoading ? <Spinner size="xs" /> : <IconGitPullRequest className="h-3.5 w-3.5" />}
            </button>
          )}
          <button
            type="button"
            aria-label={`Forget ${repo.name}`}
            title={`Remove ${repo.name} from list`}
            onClick={onForget}
            className="inline-flex h-6 w-6 items-center justify-center rounded text-[var(--hw-muted)] hover:bg-[var(--hw-danger-bg)] hover:text-[var(--hw-danger-text)]"
          >
            ×
          </button>
        </span>
      </div>
      {selected && row?.scope && (
        <div className="mt-1.5 pl-6">
          <ScopePicker
            repoName={repo.name}
            scope={row.scope}
            detail={row.detail}
            onListCommits={onListCommits}
            onChange={onScope}
          />
        </div>
      )}
      {onShowPrs && (prError || openPrs !== null) && (
        <div className="mt-1.5 border-t border-[var(--hw-border)] pt-1.5 pl-6 text-xs">
          {prError && (
            <span role="alert" className="text-[var(--hw-danger-text)]">
              {prError}
            </span>
          )}
          {openPrs && openPrs.length === 0 && <span className="text-[var(--hw-muted)]">No open pull requests</span>}
          {openPrs && openPrs.length > 0 && (
            <ul className="space-y-0.5">
              {openPrs.map((pr) => (
                <li key={pr.url}>
                  <button
                    type="button"
                    onClick={() => onPickPr?.(pr.url)}
                    disabled={pickingPrs?.includes(pr.url)}
                    className="text-left text-[var(--hw-text-secondary)] hover:text-[var(--hw-accent-text)] disabled:opacity-50"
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
