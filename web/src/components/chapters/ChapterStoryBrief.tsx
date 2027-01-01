import { useMemo, useState } from "react";
import { hunkRefLabel } from "../../lib/diff";
import { renderInline } from "../../lib/markdown";
import type {
  Chapter,
  ExternalCallerGroup,
  FileEntry,
  HunkEntry,
  ReviewNoteDraft,
  SpecTraceItem,
} from "../../types/api";
import { Checkbox } from "../ui";
import {
  IconAlertTriangle,
  IconChevronDown,
  IconChevronRight,
  IconChevronUp,
  IconComment,
} from "../ui/Icons";

const MAX_VISIBLE_REFS_PER_FILE = 6;

export function isTestFilePath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/");
  return (
    /(^|\/)(src\/test|src\/androidTest|tests?|__tests__|specs?)\//i.test(norm) ||
    /(^|\/)(test_[^/]+|[^/]+(\.(test|spec)|_(test|spec)|Tests?|Spec|IT)\.[^/.]+)$/i.test(norm)
  );
}

function splitFilePath(filePath: string): { dirPath: string; basename: string } {
  const norm = filePath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  if (idx === -1) {
    return { dirPath: "", basename: norm };
  }
  return { dirPath: norm.slice(0, idx + 1), basename: norm.slice(idx + 1) };
}

interface CallerFileRef {
  repo_id: string;
  file_path: string;
  line: number;
  snippet: string;
  symbol: string;
  defined_in: string;
  symbolRepoId: string;
}

interface CallerFileGroup {
  key: string;
  repoId: string;
  filePath: string;
  basename: string;
  dirPath: string;
  isTest: boolean;
  symbols: string[];
  refs: CallerFileRef[];
}

interface CallerFileCardProps {
  fileGroup: CallerFileGroup;
  chapterId: string;
  showSymbolTag: boolean;
  expanded: boolean;
  onToggleExpand: (key: string) => void;
  onCreateNote: (draft: ReviewNoteDraft) => Promise<void>;
  onOpenExternalCaller?: (repoId: string, filePath: string, line: number) => void;
}

function CallerFileCard({
  fileGroup,
  chapterId,
  showSymbolTag,
  expanded,
  onToggleExpand,
  onCreateNote,
  onOpenExternalCaller,
}: CallerFileCardProps) {
  const visibleRefs = expanded
    ? fileGroup.refs
    : fileGroup.refs.slice(0, MAX_VISIBLE_REFS_PER_FILE);
  const remainingCount = fileGroup.refs.length - visibleRefs.length;

  return (
    <div className="overflow-hidden rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)]">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-subtle)]/50 px-2.5 py-1.5">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="shrink-0 font-mono text-[11.5px] font-semibold text-[var(--hw-accent-text)]">
            {fileGroup.basename}
          </span>
          {fileGroup.dirPath && (
            <span
              className="min-w-0 truncate font-mono text-[10.5px] text-[var(--hw-muted)]"
              title={fileGroup.filePath}
            >
              {fileGroup.dirPath}
            </span>
          )}
        </div>
        <span
          className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] ${
            fileGroup.isTest
              ? "border-[var(--hw-border)] bg-[var(--hw-subtle)] text-[var(--hw-text-secondary)]"
              : "border-[var(--hw-warning-border)] bg-[var(--hw-warning-bg)] text-[var(--hw-warning-text)]"
          }`}
        >
          {fileGroup.isTest ? "test" : "prod"} · {fileGroup.refs.length}{" "}
          {fileGroup.refs.length === 1 ? "ref" : "refs"}
        </span>
      </div>
      <ul className="divide-y divide-[var(--hw-border)]/60">
        {visibleRefs.map((ref) => (
          <li
            key={`${ref.repo_id}:${ref.file_path}:${ref.line}:${ref.symbol}:${ref.snippet}`}
            className="flex items-center gap-2 px-2.5 py-1 font-mono text-[11px] hover:bg-[var(--hw-subtle)]/40"
          >
            <span className="w-10 shrink-0 text-right font-semibold tabular-nums text-[var(--hw-accent-text)]">
              :{ref.line}
            </span>
            <span className="min-w-0 flex-1 truncate text-[var(--hw-text)]" title={ref.snippet}>
              {ref.snippet}
            </span>
            {showSymbolTag && (
              <span className="hidden shrink-0 rounded bg-[var(--hw-subtle)] px-1 py-0.5 text-[10px] text-[var(--hw-text-secondary)] sm:inline-block">
                {ref.symbol}
              </span>
            )}
            <div className="flex shrink-0 items-center gap-1">
              {onOpenExternalCaller && (
                <button
                  type="button"
                  title="Open in IDE"
                  onClick={() => onOpenExternalCaller(ref.repo_id, ref.file_path, ref.line)}
                  className="rounded border border-[var(--hw-border-strong)] bg-[var(--hw-subtle)] px-1.5 py-0.5 font-sans text-[10px] font-medium text-[var(--hw-text)] hover:bg-[var(--hw-card)]"
                >
                  Open
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  void onCreateNote({
                    chapter_id: chapterId,
                    hunk_id: null,
                    content_hash: null,
                    repo_id: ref.symbolRepoId,
                    file_path: ref.defined_in,
                    line_start: null,
                    body: `[Blast radius] Verify external caller \`${ref.file_path}:${ref.line}\` for modified \`${ref.symbol}\`: \`${ref.snippet}\``,
                    severity: fileGroup.isTest ? "suggestion" : "warning",
                  })
                }
                className="inline-flex items-center gap-1 rounded border border-[var(--hw-border-strong)] bg-[var(--hw-subtle)] px-1.5 py-0.5 font-sans text-[10px] font-medium text-[var(--hw-text)] hover:bg-[var(--hw-card)]"
              >
                <IconComment className="h-2.5 w-2.5" />
                <span>Note</span>
              </button>
            </div>
          </li>
        ))}
      </ul>
      {fileGroup.refs.length > MAX_VISIBLE_REFS_PER_FILE && (
        <button
          type="button"
          onClick={() => onToggleExpand(fileGroup.key)}
          className="w-full border-t border-[var(--hw-border)]/60 bg-[var(--hw-subtle)]/30 px-2.5 py-1 text-left text-[10.5px] font-medium text-[var(--hw-accent-text)] hover:bg-[var(--hw-subtle)]/70"
        >
          {expanded
            ? "Show fewer lines"
            : `+ ${remainingCount} more ${remainingCount === 1 ? "line" : "lines"} in ${fileGroup.basename}`}
        </button>
      )}
    </div>
  );
}

interface ExternalCallersCardProps {
  chapterId: string;
  externalCallers: ExternalCallerGroup[];
  onCreateNote: (draft: ReviewNoteDraft) => Promise<void>;
  onOpenExternalCaller?: (repoId: string, filePath: string, line: number) => void;
}

function ExternalCallersCard({
  chapterId,
  externalCallers,
  onCreateNote,
  onOpenExternalCaller,
}: ExternalCallersCardProps) {
  const [testOnlyExpanded, setTestOnlyExpanded] = useState(false);
  const [showTestFilesInProd, setShowTestFilesInProd] = useState(false);
  const [expandedFileKeys, setExpandedFileKeys] = useState<Set<string>>(() => new Set());

  const { prodFiles, testFiles, testRefCount, modifiedSymbols } = useMemo(() => {
    const fileMap = new Map<
      string,
      CallerFileGroup & { seenRefKeys: Set<string>; symbolSet: Set<string> }
    >();
    const symbolSet = new Set<string>();

    for (const group of externalCallers) {
      symbolSet.add(group.symbol);
      for (const caller of group.callers) {
        const key = `${caller.repo_id}:${caller.file_path}`;
        let entry = fileMap.get(key);
        if (!entry) {
          const { dirPath, basename } = splitFilePath(caller.file_path);
          entry = {
            key,
            repoId: caller.repo_id,
            filePath: caller.file_path,
            basename,
            dirPath,
            isTest: isTestFilePath(caller.file_path),
            symbols: [],
            refs: [],
            seenRefKeys: new Set<string>(),
            symbolSet: new Set<string>(),
          };
          fileMap.set(key, entry);
        }

        const refKey = `${caller.line}:${group.symbol}:${caller.snippet}`;
        if (!entry.seenRefKeys.has(refKey)) {
          entry.seenRefKeys.add(refKey);
          entry.refs.push({
            repo_id: caller.repo_id,
            file_path: caller.file_path,
            line: caller.line,
            snippet: caller.snippet,
            symbol: group.symbol,
            defined_in: group.defined_in,
            symbolRepoId: group.repo_id,
          });
        }
        entry.symbolSet.add(group.symbol);
      }
    }

    const prod: CallerFileGroup[] = [];
    const test: CallerFileGroup[] = [];
    let testRefs = 0;

    for (const entry of fileMap.values()) {
      entry.refs.sort((a, b) => a.line - b.line);
      const finalized: CallerFileGroup = {
        key: entry.key,
        repoId: entry.repoId,
        filePath: entry.filePath,
        basename: entry.basename,
        dirPath: entry.dirPath,
        isTest: entry.isTest,
        symbols: Array.from(entry.symbolSet),
        refs: entry.refs,
      };
      if (finalized.isTest) {
        test.push(finalized);
        testRefs += finalized.refs.length;
      } else {
        prod.push(finalized);
      }
    }

    return {
      prodFiles: prod,
      testFiles: test,
      testRefCount: testRefs,
      modifiedSymbols: Array.from(symbolSet),
    };
  }, [externalCallers]);

  if (prodFiles.length === 0 && testFiles.length === 0) {
    return null;
  }

  const showSymbolTag = modifiedSymbols.length > 1;
  const toggleFileExpand = (key: string) => {
    setExpandedFileKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  if (prodFiles.length === 0) {
    return (
      <div
        data-testid="blast-radius-card"
        data-tone="neutral"
        className="mt-3 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-subtle)]/70 p-2.5"
      >
        <button
          type="button"
          aria-expanded={testOnlyExpanded}
          onClick={() => setTestOnlyExpanded((v) => !v)}
          className="flex w-full items-center justify-between gap-2 text-left"
        >
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            {testOnlyExpanded ? (
              <IconChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--hw-muted)]" />
            ) : (
              <IconChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--hw-muted)]" />
            )}
            <span className="text-[11px] font-semibold uppercase tracking-wide text-[var(--hw-text-secondary)]">
              External references outside diff
            </span>
            <span className="rounded-full bg-[var(--hw-card)] px-2 py-0.5 font-mono text-[10px] text-[var(--hw-text-secondary)] ring-1 ring-[var(--hw-border)]">
              {testFiles.length} test {testFiles.length === 1 ? "file" : "files"} · {testRefCount}{" "}
              {testRefCount === 1 ? "ref" : "refs"}
            </span>
          </span>
          <span className="shrink-0 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--hw-muted)]">
            0 prod callers
          </span>
        </button>

        {testOnlyExpanded && (
          <>
            <p className="mt-2 text-[11.5px] text-[var(--hw-text-secondary)]">
              Modified {modifiedSymbols.length === 1 ? "symbol" : "symbols"}{" "}
              {modifiedSymbols.map((sym, idx) => (
                <span key={sym}>
                  <code className="rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-1 font-mono text-[11px] font-semibold text-[var(--hw-text)]">
                    {sym}
                  </code>
                  {idx < modifiedSymbols.length - 1 ? ", " : " "}
                </span>
              ))}
              referenced only in test files outside this diff.
            </p>
            <div className="mt-2 space-y-2">
              {testFiles.map((fileGroup) => (
                <CallerFileCard
                  key={fileGroup.key}
                  fileGroup={fileGroup}
                  chapterId={chapterId}
                  showSymbolTag={showSymbolTag}
                  expanded={expandedFileKeys.has(fileGroup.key)}
                  onToggleExpand={toggleFileExpand}
                  onCreateNote={onCreateNote}
                  onOpenExternalCaller={onOpenExternalCaller}
                />
              ))}
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div
      data-testid="blast-radius-card"
      data-tone="warning"
      className="mt-3 space-y-2 rounded-lg border border-[var(--hw-warning-border)] bg-[var(--hw-warning-bg)] p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <IconAlertTriangle className="h-3.5 w-3.5 text-[var(--hw-warning-text)]" />
          <span className="text-[11px] font-semibold uppercase tracking-wide text-[var(--hw-warning-text)]">
            External callers outside this diff · {prodFiles.length} prod{" "}
            {prodFiles.length === 1 ? "file" : "files"}
          </span>
          {modifiedSymbols.map((sym) => (
            <code
              key={sym}
              className="rounded border border-[var(--hw-warning-border)] bg-[var(--hw-card)] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--hw-text)]"
            >
              {sym}
            </code>
          ))}
        </div>
        <span className="rounded border border-[var(--hw-warning-border)] bg-[var(--hw-card)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--hw-warning-text)]">
          SQLite index
        </span>
      </div>

      <div className="space-y-2">
        {prodFiles.map((fileGroup) => (
          <CallerFileCard
            key={fileGroup.key}
            fileGroup={fileGroup}
            chapterId={chapterId}
            showSymbolTag={showSymbolTag}
            expanded={expandedFileKeys.has(fileGroup.key)}
            onToggleExpand={toggleFileExpand}
            onCreateNote={onCreateNote}
            onOpenExternalCaller={onOpenExternalCaller}
          />
        ))}
      </div>

      {testFiles.length > 0 && (
        <div className="space-y-2 pt-0.5">
          <button
            type="button"
            aria-expanded={showTestFilesInProd}
            onClick={() => setShowTestFilesInProd((v) => !v)}
            className="inline-flex items-center gap-1 rounded border border-[var(--hw-warning-border)] bg-[var(--hw-card)] px-2 py-1 text-[11px] font-medium text-[var(--hw-text-secondary)] hover:text-[var(--hw-text)]"
          >
            {showTestFilesInProd ? (
              <IconChevronDown className="h-3.5 w-3.5 text-[var(--hw-muted)]" />
            ) : (
              <IconChevronRight className="h-3.5 w-3.5 text-[var(--hw-muted)]" />
            )}
            <span>
              {testFiles.length} test {testFiles.length === 1 ? "file" : "files"} ({testRefCount}{" "}
              {testRefCount === 1 ? "ref" : "refs"})
            </span>
          </button>
          {showTestFilesInProd && (
            <div className="space-y-2">
              {testFiles.map((fileGroup) => (
                <CallerFileCard
                  key={fileGroup.key}
                  fileGroup={fileGroup}
                  chapterId={chapterId}
                  showSymbolTag={showSymbolTag}
                  expanded={expandedFileKeys.has(fileGroup.key)}
                  onToggleExpand={toggleFileExpand}
                  onCreateNote={onCreateNote}
                  onOpenExternalCaller={onOpenExternalCaller}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const SPEC_STATUS: Record<string, string> = {
  covered: "border-emerald-200 bg-emerald-50 text-emerald-800",
  partial: "border-amber-200 bg-amber-50 text-amber-800",
  missing: "border-rose-200 bg-rose-50 text-rose-800",
};

export interface StoryBriefToggleButtonProps {
  open: boolean;
  onToggle: () => void;
  className?: string;
}

/** Shared editorial toggle button for expanding/collapsing a chapter's story brief. */
export function StoryBriefToggleButton({
  open,
  onToggle,
  className = "",
}: StoryBriefToggleButtonProps) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className={`inline-flex h-7 items-center gap-1 rounded-md border border-[var(--hw-border)] bg-[var(--hw-accent-soft)] px-2 text-[11px] font-medium text-[var(--hw-accent-text)] transition hover:opacity-85 ${className}`}
      title={open ? "Collapse story brief" : "Expand story brief"}
    >
      <span>Story brief</span>
      {open ? (
        <IconChevronUp className="h-3.5 w-3.5" />
      ) : (
        <IconChevronDown className="h-3.5 w-3.5" />
      )}
    </button>
  );
}

export interface ChapterStoryBriefProps {
  chapter: Chapter;
  isFallback: boolean;
  overview: string;
  specItems: SpecTraceItem[];
  hunksById: Map<string, { hunk: HunkEntry; file: FileEntry }>;
  verifiedChecks: Set<string>;
  checksOpen: boolean;
  onToggleChecksOpen: () => void;
  onToggleVerifiedCheck: (id: string) => void;
  onSelectHunk: (hunkId: string, scroll?: boolean) => void;
  onCreateNote: (draft: ReviewNoteDraft) => Promise<void>;
  externalCallers?: ExternalCallerGroup[];
  onOpenExternalCaller?: (repoId: string, filePath: string, line: number) => void;
}

/**
 * Shared chapter brief content rendered identically in both Main and Focus review modes:
 * summary, spec badges, key decisions, convention drift alerts, and Verify This checklist.
 */
export function ChapterStoryBrief({
  chapter,
  isFallback,
  overview,
  specItems,
  hunksById,
  verifiedChecks,
  checksOpen,
  onToggleChecksOpen,
  onToggleVerifiedCheck,
  onSelectHunk,
  onCreateNote,
  externalCallers = [],
  onOpenExternalCaller,
}: ChapterStoryBriefProps) {
  return (
    <>
      {isFallback && overview && (
        <p className="mt-2 text-sm leading-relaxed text-slate-700">{renderInline(overview)}</p>
      )}
      {chapter.summary && (
        <p className="mt-2 text-sm leading-relaxed text-slate-700">{renderInline(chapter.summary)}</p>
      )}

      {specItems.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Spec</span>
          {specItems.map((spec) => (
            <span
              key={spec.requirement}
              className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-xs ${
                SPEC_STATUS[spec.status] ?? "border-[var(--hw-border)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
              }`}
            >
              {spec.requirement}
              <span className="text-[10px] uppercase opacity-80">{spec.status}</span>
            </span>
          ))}
        </div>
      )}

      {chapter.key_decisions.length > 0 && (
        <div className="mt-3">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            Key decisions to check
          </div>
          <div className="mt-1.5 grid gap-2 md:grid-cols-2 2xl:grid-cols-3">
            {chapter.key_decisions.map((card, idx) => (
              <div
                key={`${card.title}-${idx}`}
                className="rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-2.5"
              >
                <div className="text-xs font-semibold text-[var(--hw-text)]">{renderInline(card.title)}</div>
                <p className="mt-1 text-xs leading-relaxed text-[var(--hw-text-secondary)]">{renderInline(card.rationale)}</p>
                {card.hunk_ids.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {card.hunk_ids.map((hunkId) => {
                      const match = hunksById.get(hunkId);
                      if (!match) return null;
                      return (
                        <button
                          key={hunkId}
                          type="button"
                          title={match.file.rel_path}
                          onClick={() => onSelectHunk(hunkId, true)}
                          className="rounded border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--hw-accent-text)] hover:border-[var(--hw-accent)] hover:bg-[var(--hw-accent-soft)]"
                        >
                          {hunkRefLabel(match.file, match.hunk)}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {Boolean(chapter.drift_alerts?.length) && (
        <div className="mt-3 space-y-1.5">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-amber-800">
            <IconAlertTriangle className="h-3.5 w-3.5" />
            <span>Convention Drift Alerts ({chapter.drift_alerts!.length})</span>
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            {chapter.drift_alerts!.map((alert, idx) => (
              <div
                key={`${alert.title}-${idx}`}
                className="rounded-lg border border-[var(--hw-warning-border)] bg-[var(--hw-warning-bg)] p-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-amber-950">{alert.title}</span>
                  {alert.rule_source && (
                    <span className="rounded border border-amber-300 bg-white px-1.5 py-0.5 font-mono text-[10px] text-amber-800">
                      {alert.rule_source}
                    </span>
                  )}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-amber-900">{alert.detail}</p>
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-1">
                    {alert.hunk_ids.map((hunkId) => {
                      const match = hunksById.get(hunkId);
                      if (!match) return null;
                      return (
                        <button
                          key={hunkId}
                          type="button"
                          onClick={() => onSelectHunk(hunkId, true)}
                          className="rounded border border-amber-300 bg-white px-1.5 py-0.5 font-mono text-[10px] text-amber-900 hover:bg-amber-100"
                        >
                          {hunkRefLabel(match.file, match.hunk)}
                        </button>
                      );
                    })}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const firstMatch = alert.hunk_ids
                        .map((id) => hunksById.get(id))
                        .find(Boolean);
                      void onCreateNote({
                        chapter_id: chapter.id,
                        hunk_id: firstMatch?.hunk.id ?? null,
                        content_hash: firstMatch?.hunk.content_hash ?? null,
                        repo_id: firstMatch?.file.repo_id ?? null,
                        file_path: firstMatch?.file.rel_path ?? null,
                        line_start: firstMatch?.hunk.new_start ?? null,
                        body: `[Drift: ${alert.rule_source || "conventions"}] ${alert.title} — ${alert.detail}`,
                        severity: "warning",
                      });
                    }}
                    className="inline-flex items-center gap-1 rounded border border-amber-300 bg-white px-2 py-0.5 text-[10px] font-medium text-amber-900 hover:bg-amber-100"
                  >
                    <IconComment className="h-3 w-3" />
                    <span>Flag as Note</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {externalCallers.length > 0 && (
        <ExternalCallersCard
          key={chapter.id}
          chapterId={chapter.id}
          externalCallers={externalCallers}
          onCreateNote={onCreateNote}
          onOpenExternalCaller={onOpenExternalCaller}
        />
      )}

      {Boolean(chapter.verification_questions?.length) && (
        <div className="mt-3 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-subtle)]/70 p-2.5">
          <button
            type="button"
            aria-expanded={checksOpen}
            onClick={onToggleChecksOpen}
            className="flex w-full items-center justify-between gap-2 text-left"
          >
            <span className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
              <span>Verify This</span>
              <span className="rounded-full bg-[var(--hw-card)] px-2 py-0.5 font-mono text-[10px] text-[var(--hw-accent-text)] ring-1 ring-[var(--hw-border)]">
                {chapter.verification_questions!.filter((q) => verifiedChecks.has(q.id)).length}/
                {chapter.verification_questions!.length} verified
              </span>
            </span>
            {checksOpen ? (
              <IconChevronUp className="h-3.5 w-3.5 text-slate-500" />
            ) : (
              <IconChevronDown className="h-3.5 w-3.5 text-slate-500" />
            )}
          </button>
          {checksOpen && (
            <ul className="mt-2 space-y-1.5">
              {chapter.verification_questions!.map((q) => {
                const checked = verifiedChecks.has(q.id);
                return (
                  <li
                    key={q.id}
                    className={`flex flex-wrap items-start justify-between gap-2 rounded-md border p-2 transition ${
                      checked
                        ? "border-emerald-200 bg-emerald-50/50"
                        : "border-[var(--hw-border)] bg-[var(--hw-card)]"
                    }`}
                  >
                    <Checkbox
                      checked={checked}
                      onChange={() => onToggleVerifiedCheck(q.id)}
                      label={
                        <span className={checked ? "text-[var(--hw-muted)] line-through" : "text-[var(--hw-text)]"}>
                          {q.question}
                        </span>
                      }
                      className="min-w-0 flex-1 items-start"
                    />
                    <div className="flex shrink-0 items-center gap-1.5">
                      {q.risk_area && (
                        <span className="rounded bg-[var(--hw-subtle)] px-1.5 py-0.5 text-[10px] font-medium uppercase text-slate-600">
                          {q.risk_area}
                        </span>
                      )}
                      {q.hunk_ids.slice(0, 2).map((hunkId) => {
                        const match = hunksById.get(hunkId);
                        if (!match) return null;
                        return (
                          <button
                            key={hunkId}
                            type="button"
                            onClick={() => onSelectHunk(hunkId, true)}
                            className="rounded border border-[var(--hw-border)] bg-[var(--hw-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--hw-accent-text)] hover:border-[var(--hw-accent)]"
                          >
                            {hunkRefLabel(match.file, match.hunk)}
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        onClick={() => {
                          const firstMatch = q.hunk_ids
                            .map((id) => hunksById.get(id))
                            .find(Boolean);
                          void onCreateNote({
                            chapter_id: chapter.id,
                            hunk_id: firstMatch?.hunk.id ?? null,
                            content_hash: firstMatch?.hunk.content_hash ?? null,
                            repo_id: firstMatch?.file.repo_id ?? null,
                            file_path: firstMatch?.file.rel_path ?? null,
                            line_start: firstMatch?.hunk.new_start ?? null,
                            body: `[Check] ${q.question}`,
                            severity: "suggestion",
                          });
                        }}
                        className="inline-flex items-center gap-1 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-1.5 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-[var(--hw-subtle)]"
                      >
                        <IconComment className="h-3 w-3" />
                        <span>Flag</span>
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </>
  );
}
