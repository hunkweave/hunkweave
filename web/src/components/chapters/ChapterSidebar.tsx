import { useMemo, useState } from "react";
import type { Chapter, RiskLevel } from "../../types/api";
import { FALLBACK_CHAPTER_ID, type ChapterFileGroup } from "../../lib/diff";
import { buildFileTree, type FileTreeNode } from "../../lib/fileTree";
import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconFile,
  IconFolder,
  IconFolderOpen,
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
}: ChapterSidebarProps) {
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set());
  const fileTree = useMemo(
    () =>
      buildFileTree(
        activeFiles,
        (g) => g.file.repo_id,
        (g) => g.file.rel_path,
        multiRepo
      ),
    [activeFiles, multiRepo]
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
              {folderDone ? "✓" : `${folderReviewed}/${folderTotal}`}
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
            className={`w-3 shrink-0 text-center text-[10px] ${
              fileDone ? "text-emerald-600" : "text-slate-400"
            }`}
          >
            {fileDone ? "✓" : "○"}
          </span>
          <IconFile className="h-3 w-3 shrink-0 text-slate-400" />
          <span className="min-w-0 flex-1 truncate font-mono">{node.name}</span>
          {noteCount > 0 && (
            <span className="shrink-0 rounded border border-amber-200 bg-amber-50 px-1 text-[10px] text-amber-800">
              {noteCount} ✎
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
      className="flex h-full min-h-0 flex-col overflow-y-auto border-r border-slate-200 bg-white py-2"
    >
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
        {chapters.map((ch) => {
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
                className={`group w-full rounded-md px-2 py-1.5 text-left transition ${
                  active ? "bg-sky-50 ring-1 ring-sky-200" : "hover:bg-slate-100"
                }`}
              >
                <div className="flex items-start gap-2">
                  <span
                    className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ${
                      done
                        ? "bg-emerald-600 text-white"
                        : active
                        ? "bg-sky-600 text-white"
                        : "bg-slate-200 text-slate-700"
                    }`}
                  >
                    {done ? "✓" : ch.id === FALLBACK_CHAPTER_ID ? "•" : ch.order}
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
