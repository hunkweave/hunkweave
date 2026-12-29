import { useMemo } from "react";
import { splitPath } from "../../lib/diff";
import { Badge, Button, EmptyState, InlineAlert, Input, LoadingState, SegmentedControl } from "../ui";
import { IconCrosshair, IconExternalLink, IconX } from "../ui/Icons";
import type { FileEntry, HunkEntry, SymbolCallSites } from "../../types/api";
import type { IdeReferencesResponse, IdeSourceTarget } from "../../types/ideIntel";

export type UsagesPlacement = "inline" | "right" | "bottom";
export type UsagesFilter = "all" | "in_diff" | "outside";
export type UsageKind = "Def" | "Call" | "Test" | "Ref";

export const AUTO_DOCK_THRESHOLD = 10;

export interface UsageMatchItem {
  id: string;
  repoId: string | null;
  filePath: string;
  absPath: string;
  line: number;
  column: number;
  snippet: string;
  previewLines: Array<{ line: number; text: string }>;
  inDiff: boolean;
  kind: UsageKind;
  hunkId: string | null;
}

export function classifyUsageKind(filePath: string, snippet: string, symbol: string): UsageKind {
  if (/(\/tests\/|_test\.|\.test\.|\.spec\.|\/spec\/)/i.test(filePath)) return "Test";
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (
    escaped &&
    new RegExp(`\\b(fn|struct|enum|trait|class|interface|type|function|def|const|let)\\s+${escaped}\\b`).test(snippet)
  ) {
    return "Def";
  }
  if (escaped && new RegExp(`\\b${escaped}\\s*\\(`).test(snippet)) return "Call";
  return "Ref";
}

function buildHunkContext(hunk: HunkEntry, targetLine: number): Array<{ line: number; text: string }> {
  const numbered: Array<{ line: number; text: string }> = [];
  let ln = hunk.new_start;
  for (const raw of hunk.lines) {
    if (raw.startsWith("-") || raw.startsWith("\\")) continue;
    numbered.push({ line: ln, text: raw.startsWith("+") || raw.startsWith(" ") ? raw.slice(1) : raw });
    ln += 1;
  }
  const idx = numbered.findIndex((r) => r.line === targetLine);
  if (idx < 0) return numbered.slice(0, 5);
  return numbered.slice(Math.max(0, idx - 2), Math.min(numbered.length, idx + 3));
}

function findMatchingHunk(files: FileEntry[], relPath: string, line: number): { file: FileEntry; hunk: HunkEntry } | null {
  for (const file of files) {
    if (file.rel_path !== relPath) continue;
    for (const hunk of file.hunks) {
      const end = hunk.new_start + Math.max(hunk.new_count - 1, 0);
      if (line >= hunk.new_start && line <= end) return { file, hunk };
    }
    if (file.hunks[0]) return { file, hunk: file.hunks[0] };
  }
  return null;
}

export function buildUsageItemsFromIde(
  res: IdeReferencesResponse,
  ledgerFiles: FileEntry[],
  fallbackRepoId: string | null = null
): UsageMatchItem[] {
  const symbol = res.symbol;
  return res.references.map((ref, idx) => {
    const filePath = ref.repoRelPath || ref.absPath;
    const match = ref.repoRelPath ? findMatchingHunk(ledgerFiles, ref.repoRelPath, ref.line) : null;
    const inDiff = Boolean(match);
    const previewLines = match
      ? buildHunkContext(match.hunk, ref.line)
      : [{ line: ref.line, text: ref.snippet }];
    return {
      id: `ide:${filePath}:${ref.line}:${ref.column}:${idx}`,
      repoId: match?.file.repo_id ?? fallbackRepoId,
      filePath,
      absPath: ref.absPath,
      line: ref.line,
      column: ref.column,
      snippet: ref.snippet,
      previewLines,
      inDiff,
      kind: classifyUsageKind(filePath, ref.snippet, symbol),
      hunkId: match?.hunk.id ?? null,
    };
  });
}

export function buildUsageItemsFromBlast(
  res: SymbolCallSites,
  ledgerFiles: FileEntry[],
  fallbackRepoId: string | null = null
): UsageMatchItem[] {
  const symbol = res.symbol;
  return res.callers.map((caller, idx) => {
    const match = findMatchingHunk(ledgerFiles, caller.rel_path, caller.line);
    const previewLines = match
      ? buildHunkContext(match.hunk, caller.line)
      : [{ line: caller.line, text: caller.snippet }];
    return {
      id: `ast:${caller.rel_path}:${caller.line}:${idx}`,
      repoId: match?.file.repo_id ?? fallbackRepoId,
      filePath: caller.rel_path,
      absPath: caller.rel_path,
      line: caller.line,
      column: 1,
      snippet: caller.snippet,
      previewLines,
      inDiff: caller.in_diff || Boolean(match),
      kind: classifyUsageKind(caller.rel_path, caller.snippet, symbol),
      hunkId: match?.hunk.id ?? null,
    };
  });
}

function renderHighlightedLine(text: string, symbol: string) {
  if (!symbol || symbol.trim().length === 0) return text;
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = text.split(new RegExp(`(\\b${escaped}\\b)`, "g"));
  return parts.map((part, i) =>
    part === symbol ? (
      <mark
        key={i}
        className="rounded px-0.5 font-semibold"
        style={{
          background: "var(--hw-warning-bg)",
          color: "var(--hw-warning-text)",
        }}
      >
        {part}
      </mark>
    ) : (
      <span key={i}>{part}</span>
    )
  );
}

export interface UsagesPanelProps {
  symbol: string;
  source: "ide" | "ast";
  placement: UsagesPlacement;
  loading: boolean;
  error: string | null;
  truncated?: boolean;
  matches: UsageMatchItem[];
  filter: UsagesFilter;
  search: string;
  selectedId: string | null;
  onFilterChange: (next: UsagesFilter) => void;
  onSearchChange: (next: string) => void;
  onSelectMatch: (id: string) => void;
  onPlacementChange?: (next: UsagesPlacement) => void;
  onJumpToDiff?: (hunkId: string) => void;
  onOpenTarget?: (target: IdeSourceTarget) => void;
  onClose: () => void;
}

/**
 * Unified Hybrid Usages panel supporting Inline Peek, Right AI Dock tab, and Bottom Drawer
 * while preserving active selection, filter, and search across placement switches (`NR-006`).
 */
export function UsagesPanel({
  symbol,
  source,
  placement,
  loading,
  error,
  truncated = false,
  matches,
  filter,
  search,
  selectedId,
  onFilterChange,
  onSearchChange,
  onSelectMatch,
  onPlacementChange,
  onJumpToDiff,
  onOpenTarget,
  onClose,
}: UsagesPanelProps) {
  const inDiffCount = useMemo(() => matches.filter((m) => m.inDiff).length, [matches]);
  const outsideCount = matches.length - inDiffCount;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return matches.filter((m) => {
      if (filter === "in_diff" && !m.inDiff) return false;
      if (filter === "outside" && m.inDiff) return false;
      if (q && !`${m.filePath}:${m.line} ${m.kind} ${m.snippet}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [filter, matches, search]);

  const groups = useMemo(() => {
    const map = new Map<string, { filePath: string; items: UsageMatchItem[] }>();
    for (const item of filtered) {
      const existing = map.get(item.filePath);
      if (existing) existing.items.push(item);
      else map.set(item.filePath, { filePath: item.filePath, items: [item] });
    }
    return [...map.values()];
  }, [filtered]);

  const selected = filtered.find((m) => m.id === selectedId) ?? filtered[0] ?? null;
  const isRight = placement === "right";
  const maxListHeight = placement === "inline" ? "max-h-52" : placement === "bottom" ? "max-h-56" : "max-h-60";

  return (
    <div
      role="region"
      data-testid="blast-radius-panel"
      aria-label="Usages"
      className={`flex min-w-0 flex-col overflow-hidden bg-[var(--hw-card)] text-xs ${
        placement === "inline"
          ? "rounded-lg border border-[var(--hw-border-strong)]"
          : placement === "bottom"
          ? "border-t border-[var(--hw-border-strong)]"
          : "h-full min-h-0"
      }`}
      style={placement === "inline" ? { boxShadow: "var(--hw-popover-shadow)" } : undefined}
    >
      {/* Slim Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <IconCrosshair className="h-3.5 w-3.5 shrink-0 text-[var(--hw-accent-text)]" />
          <span className="truncate font-mono text-[11px] font-semibold text-[var(--hw-text)]">
            {symbol || "Usages"}
          </span>
          <Badge tone="neutral" mono>
            {matches.length}
          </Badge>
          <Badge tone={source === "ide" ? "accent" : "neutral"}>
            {source === "ide" ? "IDE semantic" : "AST"}
          </Badge>
          {truncated && (
            <span className="text-[10px] text-[var(--hw-muted)]">(truncated)</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onPlacementChange && placement !== "inline" && (
            <Button
              variant="secondary"
              size="xs"
              title="Snap back inline beneath symbol"
              onClick={() => onPlacementChange("inline")}
            >
              Inline
            </Button>
          )}
          {onPlacementChange && placement !== "right" && (
            <Button
              variant="icon"
              size="xs"
              aria-label="Dock usages right"
              title="Pop out to Right AI Dock"
              onClick={() => onPlacementChange("right")}
            >
              <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M15 4v16" />
              </svg>
            </Button>
          )}
          {onPlacementChange && placement !== "bottom" && (
            <Button
              variant="icon"
              size="xs"
              aria-label="Dock usages bottom"
              title="Pop out to Bottom Drawer"
              onClick={() => onPlacementChange("bottom")}
            >
              <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M3 15h18" />
              </svg>
            </Button>
          )}
          <Button
            variant="icon"
            size="xs"
            aria-label="Close blast radius"
            title="Close usages"
            shortcut="Esc"
            onClick={onClose}
          >
            <IconX className="h-3 w-3" />
          </Button>
        </div>
      </div>

      {/* Filter & Search Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-subtle)] px-2.5 py-1.5">
        <SegmentedControl<UsagesFilter>
          size="xs"
          ariaLabel="Filter usages by scope"
          value={filter}
          onChange={onFilterChange}
          options={[
            { value: "all", label: `All (${matches.length})` },
            { value: "in_diff", label: `In Diff (${inDiffCount})` },
            { value: "outside", label: `Outside (${outsideCount})` },
          ]}
        />
        <Input
          type="search"
          size="xs"
          aria-label="Filter usages"
          placeholder="Filter file or kind…"
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          className="min-w-[120px] max-w-[200px] flex-1"
        />
      </div>

      {/* Body */}
      {loading ? (
        <LoadingState label="Scanning repository references…" className="py-6" />
      ) : error ? (
        <div className="p-2.5">
          <InlineAlert tone="danger">{error}</InlineAlert>
        </div>
      ) : filtered.length === 0 ? (
        <div className="p-2.5">
          <EmptyState
            title={matches.length === 0 ? "No references found" : "No matching usages"}
            description={
              matches.length === 0
                ? "No references were returned in project scope."
                : "Try clearing the search query or switching to All."
            }
          />
        </div>
      ) : (
        <div
          className={
            isRight
              ? "flex min-h-0 flex-1 flex-col"
              : "grid min-h-0 grid-cols-1 md:grid-cols-[280px_minmax(0,1fr)]"
          }
        >
          {/* Grouped Match List */}
          <div
            className={`overflow-y-auto ${
              isRight
                ? "max-h-64 border-b border-[var(--hw-border)]"
                : `${maxListHeight} border-b border-[var(--hw-border)] md:border-b-0 md:border-r`
            }`}
          >
            {groups.map((group) => {
              const parts = splitPath(group.filePath);
              return (
                <div key={group.filePath}>
                  <div className="flex items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-2.5 py-1 text-[11px]">
                    <span className="min-w-0 truncate font-mono">
                      <strong className="font-semibold text-[var(--hw-text)]">{parts.name}</strong>
                      {parts.dir && (
                        <span className="ml-1 text-[var(--hw-muted)]">{parts.dir}</span>
                      )}
                    </span>
                    <span className="shrink-0 font-mono tabular-nums text-[var(--hw-muted)]">
                      {group.items.length}
                    </span>
                  </div>
                  {group.items.map((item) => {
                    const active = selected?.id === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => onSelectMatch(item.id)}
                        className={`flex w-full items-center justify-between gap-2 border-b border-[var(--hw-border)] px-2.5 py-1.5 text-left transition ${
                          active
                            ? "bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
                            : "bg-[var(--hw-card)] text-[var(--hw-text)] hover:bg-[var(--hw-subtle)]"
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="shrink-0 font-mono text-[11px] tabular-nums">
                            {item.filePath}:{item.line}
                          </span>
                          <Badge tone="neutral">{item.kind}</Badge>
                        </span>
                        {item.inDiff && <Badge tone="success">In Diff</Badge>}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>

          {/* Multi-Line Context Preview */}
          <div
            className={`min-w-0 flex-1 overflow-auto bg-[var(--hw-canvas)] p-2.5 ${
              isRight ? "min-h-[140px]" : maxListHeight
            }`}
          >
            {selected && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 truncate font-mono text-[11px] text-[var(--hw-muted)]">
                    <strong className="text-[var(--hw-text)]">
                      {selected.filePath}:{selected.line}
                    </strong>
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {selected.inDiff && selected.hunkId && onJumpToDiff && (
                      <Button
                        variant="secondary"
                        size="xs"
                        onClick={() => onJumpToDiff(selected.hunkId!)}
                      >
                        Jump to diff
                      </Button>
                    )}
                    {onOpenTarget && (
                      <Button
                        variant="secondary"
                        size="xs"
                        leadingIcon={<IconExternalLink className="h-3 w-3" />}
                        onClick={() =>
                          onOpenTarget({
                            repoRelPath: selected.filePath === selected.absPath ? null : selected.filePath,
                            absPath: selected.absPath,
                            line: selected.line,
                            column: selected.column,
                          })
                        }
                      >
                        Open in IDE
                      </Button>
                    )}
                  </div>
                </div>

                <div className="overflow-x-auto rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] font-mono text-[11px] leading-5">
                  {selected.previewLines.map((row) => {
                    const isHit = row.line === selected.line;
                    return (
                      <div
                        key={row.line}
                        className={`flex whitespace-pre px-2 ${
                          isHit ? "bg-[var(--hw-subtle)]" : ""
                        }`}
                      >
                        <span className="w-8 shrink-0 select-none pr-2 text-right tabular-nums text-[var(--hw-muted)]">
                          {row.line}
                        </span>
                        <span className="text-[var(--hw-text)]">
                          {renderHighlightedLine(row.text, symbol)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
