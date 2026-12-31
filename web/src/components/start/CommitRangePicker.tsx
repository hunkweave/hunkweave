import { useEffect, useMemo, useRef, useState } from "react";
import type { CommitPage, CommitSummary } from "../../types/start";
import { Badge, Button, Checkbox, Dialog, Input, SegmentedControl, Spinner } from "../ui";
import { IconSearch, IconX } from "../ui/Icons";

type RangeOperator = ".." | "...";

const PAGE_SIZE = 25;

function relativeTime(unixSecs: number): string {
  if (!unixSecs) return "";
  const secs = Math.max(0, Date.now() / 1000 - unixSecs);
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.round(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.round(secs / 3600)}h ago`;
  if (secs < 86400 * 30) return `${Math.round(secs / 86400)}d ago`;
  if (secs < 86400 * 365) return `${Math.round(secs / (86400 * 30))}mo ago`;
  return `${Math.round(secs / (86400 * 365))}y ago`;
}

function parseRange(range: string): { from: string; op: RangeOperator; to: string } | null {
  const match = /^([^\s.]+)(\.{2,3})([^\s.]+)$/.exec(range.trim());
  if (!match) return null;
  const op: RangeOperator = match[2] === "..." ? "..." : "..";
  return { from: match[1], op, to: match[3] };
}

function stripCaret(ref: string): string {
  return ref.endsWith("^") ? ref.slice(0, -1) : ref;
}

function commitMatchesRef(commit: CommitSummary, rawRef: string): boolean {
  const ref = stripCaret(rawRef);
  if (!ref) return false;
  if (commit.sha === ref || commit.short_sha === ref) return true;
  if (ref.length >= 4 && commit.sha.startsWith(ref)) return true;
  if (commit.refs?.some((r) => r === ref || r === `HEAD -> ${ref}`)) return true;
  return false;
}

function findLatestTag(commits: CommitSummary[]): string | null {
  for (const c of commits) {
    for (const ref of c.refs ?? []) {
      if (ref.startsWith("HEAD") || ref.includes("/")) continue;
      if (/^v?\d/.test(ref)) return ref;
    }
  }
  return null;
}

export interface CommitRangePickerProps {
  repoName?: string;
  range: string;
  includeUncommitted: boolean;
  initialCommits: CommitSummary[];
  onListCommits?: (opts: { query?: string; offset?: number; limit?: number }) => Promise<CommitPage>;
  onChange: (next: { range: string; include_uncommitted: boolean }) => void;
}

export function CommitRangePicker({
  repoName,
  range,
  includeUncommitted,
  initialCommits,
  onListCommits,
  onChange,
}: CommitRangePickerProps) {
  const [open, setOpen] = useState(false);
  const [draftRange, setDraftRange] = useState(range);
  const [draftIncludeUncommitted, setDraftIncludeUncommitted] = useState(includeUncommitted);
  const [operator, setOperator] = useState<RangeOperator>(() => parseRange(range)?.op ?? "..");
  const [includeOldest, setIncludeOldest] = useState(true);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [commits, setCommits] = useState<CommitSummary[]>(initialCommits);
  const [hasMore, setHasMore] = useState(Boolean(onListCommits && initialCommits.length >= PAGE_SIZE));
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [anchorSha, setAnchorSha] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const openPicker = () => {
    setDraftRange(range);
    setDraftIncludeUncommitted(includeUncommitted);
    setOperator(parseRange(range)?.op ?? "..");
    setAnchorSha(null);
    setQuery("");
    setDebouncedQuery("");
    setError(null);
    setOpen(true);
  };

  const closePicker = () => {
    setAnchorSha(null);
    setOpen(false);
  };

  const applyDraft = () => {
    const trimmed = draftRange.trim();
    if (!trimmed) return;
    onChange({ range: trimmed, include_uncommitted: draftIncludeUncommitted });
    setAnchorSha(null);
    setOpen(false);
  };

  // Debounce search query.
  useEffect(() => {
    const id = window.setTimeout(() => setDebouncedQuery(query.trim()), 200);
    return () => window.clearTimeout(id);
  }, [query]);

  // Keep local fallback synced with initialCommits when dynamic loader is absent.
  useEffect(() => {
    if (!onListCommits) {
      setCommits(initialCommits);
      setHasMore(false);
    }
  }, [initialCommits, onListCommits]);

  // Load commits when dialog opens or debounced search changes.
  useEffect(() => {
    if (!open || !onListCommits) return;
    const reqId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    onListCommits({
      query: debouncedQuery || undefined,
      offset: 0,
      limit: PAGE_SIZE,
    })
      .then((page) => {
        if (requestIdRef.current !== reqId) return;
        setCommits(page.commits);
        setHasMore(page.has_more);
      })
      .catch((err: unknown) => {
        if (requestIdRef.current !== reqId) return;
        setError(err instanceof Error ? err.message : "Failed to load commits");
        setCommits(initialCommits);
        setHasMore(false);
      })
      .finally(() => {
        if (requestIdRef.current === reqId) setLoading(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, debouncedQuery, onListCommits]);

  const loadMore = () => {
    if (!onListCommits || loadingMore || !hasMore) return;
    const reqId = ++requestIdRef.current;
    setLoadingMore(true);
    setError(null);
    onListCommits({
      query: debouncedQuery || undefined,
      offset: commits.length,
      limit: PAGE_SIZE,
    })
      .then((page) => {
        if (requestIdRef.current !== reqId) return;
        setCommits((prev) => {
          const seen = new Set(prev.map((c) => c.sha));
          const extra = page.commits.filter((c) => !seen.has(c.sha));
          return [...prev, ...extra];
        });
        setHasMore(page.has_more);
      })
      .catch((err: unknown) => {
        if (requestIdRef.current !== reqId) return;
        setError(err instanceof Error ? err.message : "Failed to load more commits");
      })
      .finally(() => {
        if (requestIdRef.current === reqId) setLoadingMore(false);
      });
  };

  const visibleCommits = useMemo(() => {
    if (onListCommits) return commits;
    const q = debouncedQuery.toLowerCase();
    if (!q) return commits;
    return commits.filter(
      (c) =>
        c.subject.toLowerCase().includes(q) ||
        c.author.toLowerCase().includes(q) ||
        c.sha.toLowerCase().startsWith(q) ||
        c.short_sha.toLowerCase().startsWith(q)
    );
  }, [commits, debouncedQuery, onListCommits]);

  const latestTag = useMemo(
    () => findLatestTag(visibleCommits.length > 0 ? visibleCommits : initialCommits),
    [visibleCommits, initialCommits]
  );

  // Determine highlighted indices from draftRange for 2-way sync inside the dialog.
  const selectionIndices = useMemo(() => {
    const parsed = parseRange(draftRange);
    if (!parsed) return { fromIdx: -1, toIdx: -1, minIdx: -1, maxIdx: -1 };
    const fromIdx = visibleCommits.findIndex((c) => commitMatchesRef(c, parsed.from));
    const toIdx =
      parsed.to === "HEAD"
        ? 0
        : visibleCommits.findIndex((c) => commitMatchesRef(c, parsed.to));
    if (fromIdx === -1 && toIdx === -1) return { fromIdx: -1, toIdx: -1, minIdx: -1, maxIdx: -1 };
    if (fromIdx !== -1 && toIdx !== -1) {
      return {
        fromIdx,
        toIdx,
        minIdx: Math.min(fromIdx, toIdx),
        maxIdx: Math.max(fromIdx, toIdx),
      };
    }
    const only = fromIdx !== -1 ? fromIdx : toIdx;
    return { fromIdx, toIdx, minIdx: only, maxIdx: only };
  }, [draftRange, visibleCommits]);

  const buildRange = (olderRef: string, newerRef: string, op: RangeOperator, inclusive: boolean) =>
    `${olderRef}${inclusive ? "^" : ""}${op}${newerRef}`;

  const handleCommitClick = (commit: CommitSummary) => {
    if (!anchorSha) {
      setAnchorSha(commit.sha);
      setDraftRange(
        includeOldest
          ? buildRange(commit.short_sha, commit.short_sha, operator, true)
          : buildRange(commit.short_sha, "HEAD", operator, false)
      );
      return;
    }

    const anchorIdx = visibleCommits.findIndex((c) => c.sha === anchorSha);
    const clickedIdx = visibleCommits.findIndex((c) => c.sha === commit.sha);
    if (anchorIdx === -1 || clickedIdx === -1 || anchorIdx === clickedIdx) {
      setAnchorSha(commit.sha);
      setDraftRange(
        includeOldest
          ? buildRange(commit.short_sha, commit.short_sha, operator, true)
          : buildRange(commit.short_sha, "HEAD", operator, false)
      );
      return;
    }

    // visibleCommits is newest-first: larger index is older commit.
    const older = clickedIdx > anchorIdx ? commit : visibleCommits[anchorIdx];
    const newer = clickedIdx > anchorIdx ? visibleCommits[anchorIdx] : commit;
    setAnchorSha(null);
    setDraftRange(buildRange(older.short_sha, newer.short_sha, operator, includeOldest));
  };

  const applyOperator = (nextOp: RangeOperator) => {
    setOperator(nextOp);
    const parsed = parseRange(draftRange);
    if (parsed) {
      setDraftRange(`${parsed.from}${nextOp}${parsed.to}`);
    }
  };

  const applyIncludeOldest = (nextInclusive: boolean) => {
    setIncludeOldest(nextInclusive);
    const parsed = parseRange(draftRange);
    if (parsed) {
      const baseFrom = stripCaret(parsed.from);
      if (baseFrom === "HEAD" || baseFrom.includes("~")) return;
      setDraftRange(`${baseFrom}${nextInclusive ? "^" : ""}${parsed.op}${parsed.to}`);
    }
  };

  const applyLastN = (n: number) => {
    setAnchorSha(null);
    setDraftRange(`HEAD~${n}${operator}HEAD`);
  };

  const anchorShort = anchorSha
    ? visibleCommits.find((c) => c.sha === anchorSha)?.short_sha ?? anchorSha.slice(0, 7)
    : null;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <Input
        size="xs"
        mono
        aria-label="Commit range"
        value={range}
        onChange={(e) => {
          onChange({ range: e.target.value, include_uncommitted: includeUncommitted });
        }}
        className="w-48"
        placeholder="v1.2..HEAD"
      />
      <Button variant="secondary" size="xs" onClick={openPicker}>
        Pick commits…
      </Button>
      <Checkbox
        label="Also include uncommitted changes"
        checked={includeUncommitted}
        onChange={(e) => onChange({ range, include_uncommitted: e.target.checked })}
      />

      <Dialog
        open={open}
        label="Pick commit range"
        onClose={closePicker}
        className="!w-[44rem] !max-w-[92vw] overflow-hidden p-0"
      >
        <div
          data-testid="commit-range-picker"
          className="flex max-h-[82vh] flex-col overflow-hidden bg-[var(--hw-card)] text-xs text-[var(--hw-text)]"
        >
          {/* Header */}
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hw-border)] px-4 py-3">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="text-sm font-semibold text-[var(--hw-text)]">Pick commit range</h2>
              {repoName && (
                <Badge tone="neutral" size="xs" mono className="max-w-[14rem] truncate">
                  {repoName}
                </Badge>
              )}
            </div>
            <Button
              variant="ghost"
              size="xs"
              aria-label="Close commit picker"
              onClick={closePicker}
              className="!h-6 !w-6 !p-0"
            >
              <IconX className="h-3.5 w-3.5" />
            </Button>
          </div>

          {/* Toolbar */}
          <div className="shrink-0 space-y-2 border-b border-[var(--hw-border)] bg-[var(--hw-subtle)]/50 px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                size="xs"
                type="search"
                aria-label="Filter commits"
                placeholder="Filter by message, author, or SHA…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                startIcon={<IconSearch className="h-3 w-3" />}
                wrapperClassName="min-w-0 flex-1"
                endSlot={
                  query ? (
                    <button
                      type="button"
                      aria-label="Clear commit filter"
                      onClick={() => setQuery("")}
                      className="inline-flex h-4 w-4 items-center justify-center rounded text-[var(--hw-muted)] hover:text-[var(--hw-text)]"
                    >
                      <IconX className="h-3 w-3" />
                    </button>
                  ) : undefined
                }
              />
              <SegmentedControl<RangeOperator>
                size="xs"
                ariaLabel="Range operator"
                value={operator}
                onChange={applyOperator}
                options={[
                  { value: "..", label: "..", title: "Two-dot direct diff between commits" },
                  { value: "...", label: "...", title: "Three-dot diff from merge base" },
                ]}
              />
              <Checkbox
                label="Include oldest (^)"
                checked={includeOldest}
                onChange={(e) => applyIncludeOldest(e.target.checked)}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1">
                <span className="mr-0.5 text-[11px] text-[var(--hw-muted)]">Presets:</span>
                <Button variant="ghost" size="xs" onClick={() => applyLastN(1)}>
                  Last 1
                </Button>
                <Button variant="ghost" size="xs" onClick={() => applyLastN(5)}>
                  Last 5
                </Button>
                {latestTag && (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setAnchorSha(null);
                      setDraftRange(`${latestTag}${operator}HEAD`);
                    }}
                  >
                    Since {latestTag}
                  </Button>
                )}
              </div>
              <span className="text-[11px] text-[var(--hw-text-secondary)]">
                {anchorShort
                  ? `Selected ${anchorShort} — click a second commit, or Apply for just this commit`
                  : "Click a commit to start, then a second to form a range"}
              </span>
            </div>
          </div>

          {error && (
            <p className="shrink-0 border-b border-[var(--hw-border)] bg-[var(--hw-danger-bg)] px-4 py-1.5 text-[11px] text-[var(--hw-danger-text)]">
              {error}
            </p>
          )}

          {/* Scrollable commit list (vertical only, zero horizontal overflow) */}
          <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden bg-[var(--hw-canvas)]">
            {loading ? (
              <div className="flex items-center justify-center gap-2 py-10 text-xs text-[var(--hw-text-secondary)]">
                <Spinner size="xs" />
                <span>Loading commits…</span>
              </div>
            ) : visibleCommits.length === 0 ? (
              <div className="py-10 text-center text-xs text-[var(--hw-muted)]">
                No matching commits found.
              </div>
            ) : (
              <ul role="listbox" aria-label="Commits" className="divide-y divide-[var(--hw-border)]">
                {visibleCommits.map((commit, idx) => {
                  const isAnchor = anchorSha === commit.sha;
                  const isFrom = idx === selectionIndices.fromIdx;
                  const isTo = idx === selectionIndices.toIdx;
                  const isEndpoint = isFrom || isTo;
                  const inRange =
                    selectionIndices.minIdx !== -1 &&
                    idx >= selectionIndices.minIdx &&
                    idx <= selectionIndices.maxIdx;
                  const endpointLabel =
                    isFrom && isTo ? "Only" : isFrom ? "From" : isTo ? "To" : null;
                  return (
                    <li key={commit.sha} className="min-w-0">
                      <button
                        type="button"
                        role="option"
                        aria-selected={isEndpoint || isAnchor}
                        onClick={() => handleCommitClick(commit)}
                        className={`flex w-full min-w-0 items-center gap-2.5 px-4 py-2 text-left transition ${
                          isAnchor || isEndpoint
                            ? "bg-[var(--hw-accent-soft)] text-[var(--hw-text)]"
                            : inRange
                            ? "bg-[var(--hw-subtle)] text-[var(--hw-text)]"
                            : "text-[var(--hw-text-secondary)] hover:bg-[var(--hw-subtle)] hover:text-[var(--hw-text)]"
                        }`}
                      >
                        <span className="w-16 shrink-0 font-mono text-[11px] font-medium text-[var(--hw-accent-text)]">
                          {commit.short_sha}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-xs text-[var(--hw-text)]">
                          {commit.subject}
                        </span>
                        {endpointLabel && (
                          <Badge tone="accent" size="xs">
                            {endpointLabel}
                          </Badge>
                        )}
                        {(commit.refs ?? []).slice(0, 2).map((ref) => (
                          <Badge
                            key={ref}
                            tone="neutral"
                            size="xs"
                            mono
                            className="max-w-[8rem] truncate"
                          >
                            {ref}
                          </Badge>
                        ))}
                        <span className="hidden max-w-[7rem] shrink-0 truncate text-[11px] text-[var(--hw-muted)] sm:inline">
                          {commit.author}
                        </span>
                        <span className="w-12 shrink-0 text-right font-mono text-[10px] tabular-nums text-[var(--hw-muted)]">
                          {relativeTime(commit.unix_time)}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}

            {hasMore && !loading && (
              <div className="flex justify-center border-t border-[var(--hw-border)] py-2.5">
                <Button variant="secondary" size="xs" loading={loadingMore} onClick={loadMore}>
                  Load more commits
                </Button>
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[var(--hw-border)] bg-[var(--hw-chrome)] px-4 py-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <span className="flex items-center gap-1.5 text-[11px] text-[var(--hw-text-secondary)]">
                <span>Range</span>
                <code
                  data-testid="commit-picker-range-preview"
                  className="max-w-[16rem] truncate rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--hw-text)]"
                >
                  {draftRange || "—"}
                </code>
              </span>
              <Checkbox
                label="Also include uncommitted changes"
                checked={draftIncludeUncommitted}
                onChange={(e) => setDraftIncludeUncommitted(e.target.checked)}
              />
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button variant="secondary" size="sm" onClick={closePicker}>
                Cancel
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!draftRange.trim()}
                onClick={applyDraft}
              >
                Apply range
              </Button>
            </div>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
