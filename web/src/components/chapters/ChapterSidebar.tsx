import { useMemo, useState, type RefObject } from "react";
import type { Chapter, RiskLevel } from "../../types/api";
import { FALLBACK_CHAPTER_ID, type ChapterFileGroup } from "../../lib/diff";
import { buildFileTree, type FileTreeNode } from "../../lib/fileTree";
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconCircle,
  IconDotFill,
  IconEdit,
  IconFile,
  IconFolder,
  IconFolderOpen,
  IconSearch,
  IconX,
} from "../ui/Icons";

export interface ChapterSidebarProps {
  chapters: Chapter[];
  activeChapterId: string | null;
  activeFileKey: string | null;
  activeFiles: ChapterFileGroup[];
  reviewedHashes: Set<string>;
  hunkContentHashes: Map<string, string>;
  notesByFileKey: Map<string, number>;
  multiRepo: boolean;
  onSelectChapter: (chapterId: string) => void;
  onSelectFile: (firstHunkId: string) => void;
  onCollapse?: () => void;
  searchInputRef?: RefObject<HTMLInputElement | null>;
}

const RISK_DOT: Record<RiskLevel, string> = {
  high: "bg-rose-500",
  medium: "bg-amber-500",
  low: "bg-emerald-500",
};

const KIND_LABEL: Record<string, string> = {
  mechanical: "folded",
  unassigned: "unassigned",
  sensitive: "local only",
};

function countReviewed(
  hunkIds: string[],
  reviewedHashes: Set<string>,
  hunkContentHashes: Map<string, string>
): number {
  let n = 0;
  for (const id of hunkIds) {
    const hash = hunkContentHashes.get(id);
    if (hash && reviewedHashes.has(hash)) n += 1;
  }
  return n;
}

export function ChapterSidebar({
  chapters,
  activeChapterId,
  activeFileKey,
  activeFiles,
  reviewedHashes,
  hunkContentHashes,
  notesByFileKey,
  multiRepo,
  onSelectChapter,
  onSelectFile,
  onCollapse,
  searchInputRef,
}: ChapterSidebarProps) {
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set());
  const [filterQuery, setFilterQuery] = useState("");
  const normalizedQuery = filterQuery.trim().toLowerCase();

  const filteredActiveFiles = useMemo(() => {
    if (!normalizedQuery) return activeFiles;
    return activeFiles.filter(
      (g) =>
        g.file.rel_path.toLowerCase().includes(normalizedQuery) ||
        g.file.repo_id.toLowerCase().includes(normalizedQuery)
    );
  }, [activeFiles, normalizedQuery]);

  const visibleChapters = useMemo(() => {
    if (!normalizedQuery) return chapters;
    return chapters.filter(
      (ch) =>
        ch.id === activeChapterId ||
        ch.title.toLowerCase().includes(normalizedQuery) ||
        ch.summary.toLowerCase().includes(normalizedQuery)
    );
  }, [chapters, activeChapterId, normalizedQuery]);

  const fileTree = useMemo(
    () =>
      buildFileTree(
        filteredActiveFiles,
        (g) => g.file.repo_id,
        (g) => g.file.rel_path,
        multiRepo
      ),
    [filteredActiveFiles, multiRepo]
  );

  const toggleFolder = (folderKey: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folderKey)) next.delete(folderKey);
      else next.add(folderKey);
      return next;
    });
  };

  const renderTreeNode = (
    chapterId: string,
    node: FileTreeNode<ChapterFileGroup>,
    depth: number
  ) => {
    const padLeft = 4 + depth * 12;
    if (node.kind === "folder") {
      const folderKey = `${chapterId}:${node.id}`;
      const expanded = !collapsedFolders.has(folderKey);
      let folderTotal = 0;
      let folderReviewed = 0;
      for (const group of node.files) {
        folderTotal += group.hunks.length;
        folderReviewed += group.hunks.filter((h) => reviewedHashes.has(h.content_hash)).length;
      }
      const folderDone = folderTotal > 0 && folderReviewed === folderTotal;

      return (
        <li key={node.id}>
          <button
            type="button"
            onClick={() => toggleFolder(folderKey)}
            aria-expanded={expanded}
            style={{ paddingLeft: `${padLeft}px` }}
            title={node.dirPath ? `${node.repoId}/${node.dirPath}` : node.repoId}
            className="flex w-full items-center gap-1 rounded px-1 py-0.5 text-left text-xs text-slate-700 hover:bg-slate-100"
          >
            <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center text-slate-400">
              {expanded ? (
                <IconChevronDown className="h-3 w-3" />
              ) : (
                <IconChevronRight className="h-3 w-3" />
              )}
            </span>
            {expanded ? (
              <IconFolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-600" />
            ) : (
              <IconFolder className="h-3.5 w-3.5 shrink-0 text-amber-600" />
            )}
            <span className="min-w-0 flex-1 truncate font-mono font-medium">{node.name}</span>
            <span
              className={`shrink-0 font-mono text-[10px] ${
                folderDone ? "text-emerald-600" : "text-slate-400"
              }`}
            >
              {folderDone ? <IconCheck className="h-3 w-3" /> : `${folderReviewed}/${folderTotal}`}
            </span>
          </button>
          {expanded && (
            <ul className="space-y-px">
              {node.children.map((child) => renderTreeNode(chapterId, child, depth + 1))}
            </ul>
          )}
        </li>
      );
    }

    const { key, file, hunks } = node.item;
    const fileReviewed = hunks.filter((h) => reviewedHashes.has(h.content_hash)).length;
    const fileDone = fileReviewed === hunks.length;
    const noteCount = notesByFileKey.get(key) ?? 0;
    const current = key === activeFileKey;

    return (
      <li key={key}>
        <button
          type="button"
          style={{ paddingLeft: `${padLeft + 14}px` }}
          title={`${multiRepo ? `${file.repo_id}: ` : ""}${file.rel_path}`}
          onClick={() => onSelectFile(hunks[0].id)}
          className={`flex w-full items-center gap-1.5 rounded px-1.5 py-0.5 text-left text-xs ${
            current ? "bg-sky-100/80 font-medium text-sky-900" : "text-slate-700 hover:bg-slate-100"
          }`}
        >
          <span
            className={`inline-flex w-3 shrink-0 items-center justify-center ${
              fileDone ? "text-emerald-600" : current ? "text-[var(--hw-accent-text)]" : "text-slate-400"
            }`}
          >
            {fileDone ? (
              <IconCheck className="h-3 w-3" />
            ) : current ? (
              <IconDotFill className="h-2.5 w-2.5" />
            ) : (
              <IconCircle className="h-2.5 w-2.5" />
            )}
          </span>
          <IconFile className="h-3 w-3 shrink-0 text-slate-400" />
          <span className="min-w-0 flex-1 truncate font-mono">{node.name}</span>
          {noteCount > 0 && (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded border border-amber-200 bg-amber-50 px-1 text-[10px] text-amber-800">
              {noteCount}
              <IconEdit className="h-2.5 w-2.5" />
            </span>
          )}
          <span className="shrink-0 font-mono text-[10px] text-slate-500">
            {fileReviewed}/{hunks.length}
          </span>
        </button>
      </li>
    );
  };

  return (
    <nav
      aria-label="Chapters"
      className="flex h-full min-h-0 flex-col overflow-y-auto border-r border-[var(--hw-border)] bg-[var(--hw-sidebar)] py-2"
    >
      <div className="px-2.5 pb-2">
        <div className="relative flex items-center">
          <IconSearch className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-slate-400" />
          <input
            ref={searchInputRef}
            type="search"
            aria-label="Filter chapters and files"
            placeholder="Filter chapters & files…"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            className="w-full rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] py-1 pl-7 pr-6 text-xs text-[var(--hw-text)] placeholder:text-slate-400 focus:border-[var(--hw-accent)] focus:outline-none"
          />
          {filterQuery && (
            <button
              type="button"
              aria-label="Clear sidebar filter"
              onClick={() => setFilterQuery("")}
              className="absolute right-1.5 inline-flex h-4 w-4 items-center justify-center rounded text-slate-400 hover:text-slate-700"
            >
              <IconX className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>
      <div className="flex items-center justify-between px-3 pb-1.5">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          Chapters ({chapters.length})
        </span>
        {onCollapse && (
          <button
            type="button"
            onClick={onCollapse}
            aria-label="Collapse sidebar"
            title="Collapse sidebar (b)"
            className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-500 hover:bg-slate-100 hover:text-slate-800"
          >
            <IconChevronLeft className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      <ol className="space-y-0.5 px-2">
        {visibleChapters.map((ch) => {
          const active = ch.id === activeChapterId;
          const total = ch.hunk_ids.length;
          const reviewed = countReviewed(ch.hunk_ids, reviewedHashes, hunkContentHashes);
          const done = total > 0 && reviewed === total;
          const isStory = ch.kind === "feature";
          const pct = total > 0 ? Math.round((reviewed / total) * 100) : 0;

          return (
            <li key={ch.id}>
              <button
                type="button"
                data-testid={`chapter-nav-${ch.id}`}
                aria-current={active ? "true" : undefined}
                onClick={() => onSelectChapter(ch.id)}
                className={`group w-full rounded-lg border px-2 py-1.5 text-left transition ${
                  active
                    ? "border-[var(--hw-accent)] bg-[var(--hw-card)] shadow-2xs"
                    : "border-transparent hover:bg-[var(--hw-subtle)]"
                }`}
              >
                <div className="flex items-start gap-2">
                  <span
                    className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ${
                      done
                        ? "bg-emerald-600 text-white"
                        : active
                        ? "bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)]"
                        : "bg-slate-200 text-slate-700"
                    }`}
                  >
                    {done ? (
                      <IconCheck className="h-3 w-3" />
                    ) : ch.id === FALLBACK_CHAPTER_ID ? (
                      <IconDotFill className="h-2.5 w-2.5" />
                    ) : (
                      ch.order
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span
                      className={`block text-[13px] leading-snug ${
                        active ? "font-semibold text-slate-900" : "text-slate-800"
                      }`}
                    >
                      {ch.title}
                    </span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500">
                      {isStory && ch.id !== FALLBACK_CHAPTER_ID && (
                        <span className="inline-flex items-center gap-1">
                          <span className={`inline-block h-1.5 w-1.5 rounded-full ${RISK_DOT[ch.risk]}`} />
                          {ch.risk} risk
                        </span>
                      )}
                      {!isStory && (
                        <span className="rounded border border-slate-200 bg-slate-100 px-1 text-[10px] uppercase text-slate-600">
                          {KIND_LABEL[ch.kind] ?? ch.kind}
                        </span>
                      )}
                      <span className="font-mono">
                        {reviewed}/{total}
                      </span>
                      {Boolean(ch.drift_alerts?.length) && (
                        <span
                          title={`${ch.drift_alerts!.length} convention drift alert(s)`}
                          className="inline-flex items-center gap-0.5 rounded border border-amber-200 bg-amber-50 px-1 py-0 text-[10px] font-medium text-amber-800"
                        >
                          <IconAlertTriangle className="h-2.5 w-2.5" />
                          <span>{ch.drift_alerts!.length}</span>
                        </span>
                      )}
                    </span>
                  </span>
                </div>
                <div className="ml-7 mt-1 h-0.5 overflow-hidden rounded bg-slate-200">
                  <div className="h-full bg-emerald-500 transition-all" style={{ width: `${pct}%` }} />
                </div>
              </button>

              {active && fileTree.length > 0 && (
                <ul className="mb-1 ml-3 mt-1 space-y-px border-l border-slate-200 pl-1.5">
                  {fileTree.map((node) => renderTreeNode(ch.id, node, 0))}
                </ul>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
