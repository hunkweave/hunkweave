import { useState } from "react";
import { splitPath } from "../../lib/diff";
import type { HydratedContextItem } from "../../types/api";
import { Badge, Button, Input, Spinner } from "../ui";
import { IconPlus, IconX } from "../ui/Icons";

export interface ContextPillsBarProps {
  pills: HydratedContextItem[];
  droppedPills: HydratedContextItem[];
  loading?: boolean;
  fetchingSymbol?: boolean;
  fetchError?: string | null;
  skippedSensitive?: number;
  budgetTokens?: number;
  usedTokens?: number;
  defaultExpanded?: boolean;
  onDropPill: (id: string) => void;
  onRestoreAll: () => void;
  onFetchSymbol?: (query: string) => Promise<void> | void;
}

/**
 * Wave-3-styled compact Context Pills strip for NR-016 Phase 1.
 * Shows every cross-file symbol hydrated into Explain / Ask prompts with source badge
 * (`IDE` vs `AST`), inline snippet inspection, drop/restore, and 2-hop `+ Fetch symbol`.
 */
export function ContextPillsBar({
  pills,
  droppedPills,
  loading = false,
  fetchingSymbol = false,
  fetchError = null,
  skippedSensitive = 0,
  budgetTokens = 1200,
  usedTokens = 0,
  defaultExpanded = true,
  onDropPill,
  onRestoreAll,
  onFetchSymbol,
}: ContextPillsBarProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [activePillId, setActivePillId] = useState<string | null>(null);
  const [fetchOpen, setFetchOpen] = useState(false);
  const [symbolQuery, setSymbolQuery] = useState("");

  if (!loading && pills.length === 0 && droppedPills.length === 0 && skippedSensitive === 0 && !onFetchSymbol) {
    return null;
  }

  const activePill = pills.find((p) => p.id === activePillId) ?? null;
  const extBarPct = Math.min(46, Math.round((usedTokens / Math.max(1, budgetTokens)) * 46));

  const submitFetch = () => {
    const trimmed = symbolQuery.trim();
    if (!trimmed || !onFetchSymbol || fetchingSymbol) return;
    void Promise.resolve(onFetchSymbol(trimmed)).then(() => {
      setSymbolQuery("");
      setFetchOpen(false);
    });
  };

  return (
    <div
      data-testid="context-pills-bar"
      className="overflow-hidden rounded-[7px] border border-[var(--hw-border)] bg-[var(--hw-card)]"
    >
      <div className="flex min-h-[28px] items-center justify-between gap-2 bg-[var(--hw-subtle)] px-2 py-1">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex min-w-0 items-center gap-1.5 text-[11px] font-semibold text-[var(--hw-text-secondary)] hover:text-[var(--hw-text)]"
        >
          <span>{expanded ? "▾" : "▸"}</span>
          <span>Context</span>
          <Badge tone="neutral" mono>
            {loading ? "Resolving…" : `${pills.length} ${pills.length === 1 ? "symbol" : "symbols"}`}
          </Badge>
          {loading && <Spinner size="xs" className="text-[var(--hw-accent-text)]" />}
        </button>
        <div className="flex shrink-0 items-center gap-1.5">
          {skippedSensitive > 0 && (
            <Badge tone="warning">
              {skippedSensitive} sensitive skipped
            </Badge>
          )}
          <span className="whitespace-nowrap font-mono text-[10px] text-[var(--hw-muted)]">
            ~{usedTokens} / {budgetTokens.toLocaleString()} tok
          </span>
        </div>
      </div>

      {expanded && (
        <div className="space-y-1.5 border-t border-[var(--hw-border)] px-2 py-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {pills.map((pill) => {
              const isSelected = activePill?.id === pill.id;
              const isIde = pill.source.toLowerCase() === "ide";
              const shortFile = splitPath(pill.file_path).name.replace(/\.[^.]+$/, "");
              return (
                <span
                  key={pill.id}
                  data-testid={`context-pill-${pill.name}`}
                  className={`inline-flex h-[23px] max-w-full items-center overflow-hidden rounded-[5px] border text-[11px] ${
                    isSelected
                      ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)]"
                      : "border-[var(--hw-border)] bg-[var(--hw-subtle)]"
                  }`}
                >
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    title={`Inspect ${pill.name} (${pill.file_path}:${pill.start_line}) · ~${pill.est_tokens} tok`}
                    onClick={() => {
                      setActivePillId((cur) => (cur === pill.id ? null : pill.id));
                      setFetchOpen(false);
                    }}
                    className="inline-flex h-full min-w-0 items-center gap-1 px-1.5"
                  >
                    <span className="font-mono text-[9.5px] font-bold uppercase text-[var(--hw-accent-text)]">
                      {pill.kind}
                    </span>
                    <span className="truncate font-mono text-[10.5px] font-semibold text-[var(--hw-text)]">
                      {pill.name}
                    </span>
                    <span className="whitespace-nowrap font-mono text-[10px] text-[var(--hw-muted)]">
                      {shortFile}
                    </span>
                    <span
                      className={`rounded-[3px] border px-1 font-mono text-[9px] font-semibold leading-[14px] ${
                        isIde
                          ? "border-[var(--hw-success-border)] bg-[var(--hw-success-bg)] text-[var(--hw-success-text)]"
                          : "border-[var(--hw-border-strong)] bg-[var(--hw-card)] text-[var(--hw-muted)]"
                      }`}
                    >
                      {isIde ? "IDE" : "AST"}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove ${pill.name}`}
                    title={`Exclude ${pill.name} from this AI call`}
                    onClick={() => {
                      if (activePillId === pill.id) setActivePillId(null);
                      onDropPill(pill.id);
                    }}
                    className="inline-flex h-full w-[19px] shrink-0 items-center justify-center border-l border-[var(--hw-border)] text-[var(--hw-muted)] hover:bg-[var(--hw-danger-bg)] hover:text-[var(--hw-danger-text)]"
                  >
                    <IconX className="h-2.5 w-2.5" />
                  </button>
                </span>
              );
            })}

            {onFetchSymbol && (
              <button
                type="button"
                onClick={() => {
                  setFetchOpen((v) => !v);
                  setActivePillId(null);
                }}
                className="inline-flex h-[23px] items-center gap-1 rounded-[5px] border border-dashed border-[var(--hw-border-strong)] px-2 text-[10.5px] font-medium text-[var(--hw-muted)] hover:border-[var(--hw-accent)] hover:bg-[var(--hw-accent-soft)] hover:text-[var(--hw-accent-text)]"
              >
                <IconPlus className="h-2.5 w-2.5" />
                <span>Fetch symbol</span>
              </button>
            )}
          </div>

          {activePill && (
            <div
              data-testid="context-pill-preview"
              className="overflow-hidden rounded-md border border-[var(--hw-border)] bg-[var(--hw-canvas)]"
            >
              <div className="flex items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-subtle)] px-2 py-1 text-[10.5px]">
                <span className="truncate font-mono text-[var(--hw-text-secondary)]">
                  {activePill.file_path}:{activePill.start_line} (
                  {activePill.source.toLowerCase() === "ide" ? "IDE LSP/PSI" : "tree-sitter AST"})
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  <span className="font-mono text-[10px] text-[var(--hw-muted)]">
                    ~{activePill.est_tokens} tok
                  </span>
                  <Button
                    variant="icon"
                    size="xs"
                    aria-label="Close preview"
                    onClick={() => setActivePillId(null)}
                  >
                    <IconX className="h-3 w-3" />
                  </Button>
                </div>
              </div>
              <pre className="max-h-32 overflow-auto px-2.5 py-2 font-mono text-[10.5px] leading-relaxed text-[var(--hw-text)]">
                {activePill.snippet}
              </pre>
            </div>
          )}

          {fetchOpen && onFetchSymbol && (
            <div className="space-y-1 rounded-md border border-[var(--hw-border)] bg-[var(--hw-canvas)] p-1.5">
              <div className="flex items-center gap-1.5">
                <Input
                  type="text"
                  mono
                  size="sm"
                  aria-label="Fetch external symbol"
                  value={symbolQuery}
                  onChange={(e) => setSymbolQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      submitFetch();
                    } else if (e.key === "Escape") {
                      setFetchOpen(false);
                    }
                  }}
                  placeholder="Symbol name (e.g. StateStore::get_cached_explain)"
                  className="flex-1"
                />
                <Button
                  variant="primary"
                  size="xs"
                  loading={fetchingSymbol}
                  disabled={!symbolQuery.trim()}
                  onClick={submitFetch}
                >
                  Fetch
                </Button>
                <Button variant="ghost" size="xs" onClick={() => setFetchOpen(false)}>
                  Cancel
                </Button>
              </div>
              {fetchError && (
                <p className="px-0.5 text-[10.5px] text-[var(--hw-danger-text)]">{fetchError}</p>
              )}
            </div>
          )}

          {droppedPills.length > 0 && (
            <div className="flex items-center gap-1.5 text-[10.5px] text-[var(--hw-muted)]">
              <span className="truncate">
                {droppedPills.length} excluded: {droppedPills.map((d) => d.name).join(", ")}
              </span>
              <button
                type="button"
                onClick={onRestoreAll}
                className="shrink-0 font-medium text-[var(--hw-accent-text)] underline"
              >
                Restore all
              </button>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-0.5 text-[10px] text-[var(--hw-muted)]">
            <span className="whitespace-nowrap">Budget</span>
            <div
              className="flex h-1 flex-1 gap-px overflow-hidden rounded-full bg-[var(--hw-subtle)]"
              title="Active file · Hydrated symbols (accent) · Module headroom"
            >
              <div className="w-[42%] bg-[var(--hw-border-strong)]" />
              <div
                style={{ width: `${extBarPct}%` }}
                className="bg-[var(--hw-accent)] transition-all duration-150"
              />
            </div>
            <span className="whitespace-nowrap font-mono">
              {pills.length > 0 ? "IDE+AST · ±80 lines" : "±150 lines"}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
