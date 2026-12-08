import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type {
  Chapter,
  FileContextResponse,
  FileEntry,
  HunkEntry,
  RepoInfo,
  ReviewNote,
  ReviewNoteDraft,
  RiskLevel,
  SpecTraceItem,
} from "../../types/api";
import {
  FALLBACK_CHAPTER_ID,
  buildEditorUri,
  buildFileMinimapModel,
  fileKey,
  findNextUnreviewedFocusFile,
  findPrevUnreviewedFocusFile,
  hunkEndLine,
  hunkRefLabel,
  isFocusFileReviewed,
  isMetaHunk,
  splitPath,
  type ChapterFileGroup,
  type FocusFileItem,
  type MinimapStyle,
} from "../../lib/diff";
import { isIdeHost, openInIdeDiff, openInIdeEditor } from "../../lib/ideBridge";
import { renderInline } from "../../lib/markdown";
import { ChangeNavigatorBar } from "../diff/ChangeNavigatorBar";
import { FileMinimap } from "../diff/FileMinimap";
import { FileRibbonDiffView } from "../diff/FileRibbonDiffView";
import { HunkViewer, type DiffViewMode } from "../diff/HunkViewer";
import { MarkdownFilePreview, isMarkdownPath } from "../diff/MarkdownFilePreview";
import type { ExplainSelectionContext } from "../explain/ExplainDrawer";
import { FocusCompleteCard, FocusHeaderBar, FocusNavFooter } from "./FocusReviewBar";
import {
  IconCheck,
  IconCollapseAll,
  IconComment,
  IconCopy,
  IconExpandAll,
  IconExternalLink,
  IconFileSummary,
  IconSparkles,
  IconSplit,
} from "../ui/Icons";
import type { FileSummaryState } from "./FileSummaryDrawer";

export interface ChapterViewProps {
  chapter: Chapter | null;
  chapterCount: number;
  nextChapter: Chapter | null;
  files: ChapterFileGroup[];
  overview: string;
  specTraceability: SpecTraceItem[];
  analysisRunning: boolean;
  hunksById: Map<string, { hunk: HunkEntry; file: FileEntry }>;
  reposById: Map<string, RepoInfo>;
  multiRepo: boolean;
  activeHunkId: string | null;
  /** Bumped whenever the active hunk should be scrolled into view (keyboard / sidebar navigation). */
  scrollNonce: number;
  reviewedHashes: Set<string>;
  hideReviewed: boolean;
  fileSort?: "review" | "alpha";
  onFileSortChange?: (sort: "review" | "alpha") => void;
  viewMode: DiffViewMode;
  minimapEnabled?: boolean;
  minimapStyle?: MinimapStyle;
  ribbonFullFile?: boolean;
  onToggleRibbonFullFile?: () => void;
  markdownPreview?: boolean;
  drawerOpen?: boolean;
  focusMode?: boolean;
  focusComplete?: boolean;
  focusItems?: FocusFileItem[];
  focusCurrentIndex?: number;
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  onPauseFocus?: () => void;
  onNavigateFocusItem?: (item: FocusFileItem) => void;
  onApproveFocusFile?: (item: FocusFileItem) => void;
  onOpenNotes?: () => void;
  notes: ReviewNote[];
  noteComposerOpen: boolean;
  editorUriTemplate: string;
  onSelectHunk: (hunkId: string, scroll?: boolean) => void;
  onSelectChapter: (chapterId: string) => void;
  onToggleChapterReviewed: (chapterId: string, reviewed: boolean) => void;
  onToggleFileReviewed: (hunks: HunkEntry[], reviewed: boolean) => void;
  onToggleHunkReviewed: (contentHash: string, nextReviewed: boolean) => void;
  onToggleNoteComposer: (open: boolean) => void;
  onCreateNote: (draft: ReviewNoteDraft) => Promise<void>;
  onToggleNoteResolved: (noteId: string, resolved: boolean) => Promise<void>;
  onDeleteNote: (noteId: string) => Promise<void>;
  onExplainSelection: (ctx: ExplainSelectionContext) => void;
  fileSummaries?: Record<string, FileSummaryState>;
  onSummarizeFile?: (repoId: string, relPath: string) => void;
  onLoadFileContext: (
    repoId: string,
    path: string,
    startLine: number,
    endLine: number,
    side?: "old" | "base" | "head" | "head_commit"
  ) => Promise<FileContextResponse>;
  onLoadFullDiff: (repoId: string, path: string) => Promise<FileContextResponse>;
}

const RISK_BADGE: Record<RiskLevel, string> = {
  high: "border-rose-200 bg-rose-50 text-rose-800",
  medium: "border-amber-200 bg-amber-50 text-amber-800",
  low: "border-emerald-200 bg-emerald-50 text-emerald-800",
};

const STATUS_BADGE: Record<string, string> = {
  added: "text-emerald-700",
  untracked: "text-emerald-700",
  deleted: "text-rose-700",
  renamed: "text-violet-700",
};

const SPEC_STATUS: Record<string, string> = {
  covered: "border-emerald-200 bg-emerald-50 text-emerald-800",
  partial: "border-amber-200 bg-amber-50 text-amber-800",
  missing: "border-rose-200 bg-rose-50 text-rose-800",
};

function newSideEnd(hunk: HunkEntry): number {
  return hunk.new_count === 0 ? hunk.new_start : hunk.new_start + hunk.new_count - 1;
}

function newSideStart(hunk: HunkEntry): number {
  return hunk.new_count === 0 ? hunk.new_start + 1 : hunk.new_start;
}

function FileBodyWithMinimap({
  scrollerRef,
  file,
  hunks,
  minimapEnabled,
  minimapStyle,
  onSelectHunk,
  children,
}: {
  scrollerRef: RefObject<HTMLDivElement | null>;
  file: FileEntry;
  hunks: HunkEntry[];
  minimapEnabled: boolean;
  minimapStyle: MinimapStyle;
  onSelectHunk: (hunkId: string) => void;
  children: ReactNode;
}) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState({ topPct: 0, heightPct: 1, trackH: 180 });

  const model = useMemo(
    () => (minimapEnabled ? buildFileMinimapModel(hunks, file.head_line_count) : null),
    [minimapEnabled, hunks, file.head_line_count]
  );

  useEffect(() => {
    if (!minimapEnabled) return;
    const scroller = scrollerRef.current;
    const update = () => {
      const s = scrollerRef.current;
      const b = bodyRef.current;
      if (!s || !b) return;
      const sRect = s.getBoundingClientRect();
      const bRect = b.getBoundingClientRect();
      if (bRect.height <= 0 || sRect.height <= 0) return;
      const visStart = Math.max(0, sRect.top - bRect.top);
      const visEnd = Math.min(bRect.height, sRect.bottom - bRect.top);
      const heightPct = Math.max(0.08, Math.min(1, (visEnd - visStart) / bRect.height));
      const topPct = Math.max(0, Math.min(1 - heightPct, visStart / bRect.height));
      const trackH = Math.min(Math.round(bRect.height), Math.max(120, Math.round(sRect.height - 64)));
      setViewport((prev) =>
        Math.abs(prev.topPct - topPct) < 0.005 &&
        Math.abs(prev.heightPct - heightPct) < 0.005 &&
        prev.trackH === trackH
          ? prev
          : { topPct, heightPct, trackH }
      );
    };
    update();
    scroller?.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update, { passive: true });
    return () => {
      scroller?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [minimapEnabled, scrollerRef, hunks]);

  if (!minimapEnabled || !model) {
    return <>{children}</>;
  }

  return (
    <div className="flex items-stretch">
      <div ref={bodyRef} className="min-w-0 flex-1">
        {children}
      </div>
      <div className="sticky top-9 shrink-0 self-start">
        <FileMinimap
          style={minimapStyle}
          segments={model.segments}
          codeLines={model.codeLines}
          viewportTopPct={viewport.topPct}
          viewportHeightPct={viewport.heightPct}
          heightPx={viewport.trackH}
          onJumpToPct={(pct) => {
            const s = scrollerRef.current;
            const b = bodyRef.current;
            if (s && b) {
              const sRect = s.getBoundingClientRect();
              const bRect = b.getBoundingClientRect();
              if (bRect.height > 0 && typeof s.scrollTo === "function") {
                s.scrollTo({
                  top: Math.max(0, s.scrollTop + (bRect.top - sRect.top) + pct * bRect.height - 48),
                });
                return;
              }
            }
            if (hunks.length > 0) {
              const idx = Math.min(hunks.length - 1, Math.floor(pct * hunks.length));
              onSelectHunk(hunks[idx].id);
            }
          }}
          onSelectSegment={(seg) => onSelectHunk(seg.hunkId)}
        />
      </div>
    </div>
  );
}

export function ChapterView(props: ChapterViewProps) {
  const {
    chapter,
    chapterCount,
    nextChapter,
    files,
    overview,
    specTraceability,
    analysisRunning,
    hunksById,
    reposById,
    multiRepo,
    activeHunkId,
    scrollNonce,
    reviewedHashes,
    hideReviewed,
    fileSort: controlledFileSort,
    onFileSortChange,
    viewMode,
    minimapEnabled = true,
    minimapStyle = "ruler",
    ribbonFullFile = false,
    onToggleRibbonFullFile,
    markdownPreview = false,
    drawerOpen = false,
    focusMode = false,
    focusComplete = false,
    focusItems = [],
    focusCurrentIndex = -1,
    sidebarOpen = false,
    onToggleSidebar,
    onPauseFocus,
    onNavigateFocusItem,
    onApproveFocusFile,
    onOpenNotes,
    notes,
    noteComposerOpen,
    editorUriTemplate,
    onSelectHunk,
    onSelectChapter,
    onToggleChapterReviewed,
    onToggleFileReviewed,
    fileSummaries,
    onSummarizeFile,
  } = props;

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [markdownModeOverrides, setMarkdownModeOverrides] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [localFileSort, setLocalFileSort] = useState<"review" | "alpha">("review");
  const [pendingScrollFile, setPendingScrollFile] = useState<{ key: string; nonce: number } | null>(null);
  const fileSort = controlledFileSort ?? localFileSort;
  const setFileSort = onFileSortChange ?? setLocalFileSort;

  useEffect(() => {
    setCollapsed(new Set());
    setPendingScrollFile(null);
    scrollerRef.current?.scrollTo?.({ top: 0 });
  }, [chapter?.id]);

  const currentFocusItem =
    focusMode && focusCurrentIndex >= 0 && focusCurrentIndex < focusItems.length
      ? focusItems[focusCurrentIndex]
      : null;

  useEffect(() => {
    if (!focusMode) return;
    scrollerRef.current?.scrollTo?.({ top: 0 });
  }, [focusMode, currentFocusItem?.fileKey]);

  useEffect(() => {
    if (!pendingScrollFile) return;
    const scrollFile = () => {
      const root = scrollerRef.current;
      if (!root) return;
      const el = Array.from(root.querySelectorAll<HTMLElement>("[data-file-key]")).find(
        (node) => node.dataset.fileKey === pendingScrollFile.key
      );
      if (el) {
        el.scrollIntoView?.({ block: "start" });
        return;
      }
      const nextBtn = root.querySelector<HTMLElement>('[data-testid="next-chapter-button"]');
      nextBtn?.scrollIntoView?.({ block: "start" });
    };
    scrollFile();
    const raf =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(scrollFile)
        : undefined;
    return () => {
      if (raf !== undefined && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(raf);
      }
    };
  }, [pendingScrollFile]);

  useEffect(() => {
    if (!activeHunkId || scrollNonce === 0) return;
    const matchFile = hunksById.get(activeHunkId)?.file;
    if (matchFile) {
      const targetKey = fileKey(matchFile.repo_id, matchFile.rel_path);
      setCollapsed((prev) => {
        if (!prev.has(targetKey)) return prev;
        const next = new Set(prev);
        next.delete(targetKey);
        return next;
      });
    }
    const scrollTarget = () => {
      const root = scrollerRef.current;
      if (!root) return;
      const el = Array.from(root.querySelectorAll<HTMLElement>("[data-hunk-id]")).find(
        (node) => node.dataset.hunkId === activeHunkId
      );
      el?.scrollIntoView?.({ block: "start" });
    };
    scrollTarget();
    const raf =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(scrollTarget)
        : undefined;
    return () => {
      if (raf !== undefined && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(raf);
      }
    };
    // scrollNonce is the trigger; activeHunkId alone (a mouse click) must not scroll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollNonce]);

  const specItems = useMemo(() => {
    if (!chapter) return [];
    const byReq = new Map(specTraceability.map((item) => [item.requirement, item]));
    const merged = new Map<string, SpecTraceItem>();
    for (const req of chapter.spec_refs) {
      merged.set(req, byReq.get(req) ?? { requirement: req, status: "referenced", chapter_ids: [chapter.id] });
    }
    for (const item of specTraceability) {
      if (item.chapter_ids.includes(chapter.id) && !merged.has(item.requirement)) {
        merged.set(item.requirement, item);
      }
    }
    return Array.from(merged.values());
  }, [chapter, specTraceability]);

  const sortedFiles = useMemo(() => {
    if (fileSort === "review") return files;
    return [...files].sort((a, b) => a.key.localeCompare(b.key));
  }, [files, fileSort]);

  const navHunks = useMemo(() => {
    if (focusMode && currentFocusItem) {
      return currentFocusItem.hunks.map((h) => ({ hunk: h, file: currentFocusItem.file }));
    }
    const items: Array<{ hunk: HunkEntry; file: FileEntry }> = [];
    for (const group of sortedFiles) {
      const visible = hideReviewed
        ? group.hunks.filter((h) => !reviewedHashes.has(h.content_hash))
        : group.hunks;
      for (const h of visible) {
        items.push({ hunk: h, file: group.file });
      }
    }
    return items;
  }, [focusMode, currentFocusItem, sortedFiles, hideReviewed, reviewedHashes]);

  if (!chapter) {
    return (
      <section className="flex h-full items-center justify-center p-6 text-sm text-slate-500">
        No changes to review in this diff.
      </section>
    );
  }

  const remainingUnreviewedFiles = focusMode
    ? focusItems.filter((item) => !isFocusFileReviewed(item, reviewedHashes)).length
    : 0;
  const focusPrevAny =
    focusMode && focusCurrentIndex > 0 ? focusItems[focusCurrentIndex - 1] : null;
  const focusNextAny =
    focusMode && focusCurrentIndex >= 0 && focusCurrentIndex + 1 < focusItems.length
      ? focusItems[focusCurrentIndex + 1]
      : null;
  const focusPrevUnreviewed = focusMode
    ? findPrevUnreviewedFocusFile(focusItems, focusCurrentIndex, reviewedHashes)
    : null;
  const focusNextUnreviewed = focusMode
    ? findNextUnreviewedFocusFile(focusItems, focusCurrentIndex, reviewedHashes)
    : null;
  const filesToRender =
    focusMode && currentFocusItem
      ? [{ key: currentFocusItem.fileKey, file: currentFocusItem.file, hunks: currentFocusItem.hunks }]
      : focusMode
      ? []
      : sortedFiles;

  const isFallback = chapter.id === FALLBACK_CHAPTER_ID;
  const allHunks = files.flatMap((f) => f.hunks);
  const reviewedCount = allHunks.filter((h) => reviewedHashes.has(h.content_hash)).length;
  const allReviewed = allHunks.length > 0 && reviewedCount === allHunks.length;
  const allCollapsed = files.length > 0 && files.every((f) => collapsed.has(f.key));

  const toggleCollapsed = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const toggleAllCollapsed = () => {
    if (allCollapsed) {
      setCollapsed(new Set());
    } else {
      setCollapsed(new Set(files.map((f) => f.key)));
    }
  };

  const copyFilePath = async (key: string, relPath: string) => {
    try {
      await navigator.clipboard?.writeText(relPath);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1500);
    } catch {
      // Clipboard API may be unavailable in test/restricted environments.
    }
  };

  const fileListContent = (
    <div className="space-y-4 p-4 pb-16">
      {filesToRender.map(({ key, file, hunks }, fileIdx) => {
          const repo = reposById.get(file.repo_id) ?? null;
          const { dir, name } = splitPath(file.rel_path);
          const fileReviewed = hunks.filter((h) => reviewedHashes.has(h.content_hash)).length;
          const fileDone = fileReviewed === hunks.length;
          const isCollapsed = focusMode ? false : collapsed.has(key);
          const summaryState = fileSummaries?.[key];
          const visibleHunks =
            !focusMode && hideReviewed
              ? hunks.filter((h) => !reviewedHashes.has(h.content_hash))
              : hunks;
          if (!focusMode && hideReviewed && visibleHunks.length === 0) return null;

          const activeInFile =
            visibleHunks.find((h) => h.id === activeHunkId) ?? visibleHunks[0] ?? hunks[0];
          const fileHashes = new Set(hunks.map((h) => h.content_hash));
          const fileHunkIds = new Set(hunks.map((h) => h.id));
          const openFileNotes = notes.filter(
            (n) =>
              !n.resolved &&
              ((n.content_hash && fileHashes.has(n.content_hash)) ||
                (!n.content_hash && n.hunk_id && fileHunkIds.has(n.hunk_id)))
          ).length;

          const triggerFileExplain = () => {
            if (file.is_sensitive || !activeInFile) return;
            const explainHunks = visibleHunks.length > 0 ? visibleHunks : hunks;
            const first = explainHunks[0];
            const last = explainHunks[explainHunks.length - 1];
            const selectedText =
              explainHunks.length === 1
                ? first.lines.join("\n")
                : explainHunks.map((h) => `${h.header}\n${h.lines.join("\n")}`).join("\n\n");
            props.onExplainSelection({
              repoId: file.repo_id,
              filePath: file.rel_path,
              contentHash: activeInFile.content_hash,
              startLine: first.new_start,
              endLine: hunkEndLine(last),
              selectedText,
              chapterSummary: chapter.summary || null,
              symbolName: activeInFile.context_hint ?? null,
            });
          };

          const triggerFileAddNote = () => {
            if (!activeInFile) return;
            if (isCollapsed) {
              setCollapsed((prev) => {
                if (!prev.has(key)) return prev;
                const next = new Set(prev);
                next.delete(key);
                return next;
              });
            }
            const alreadyEditingHere = noteComposerOpen && activeHunkId === activeInFile.id;
            onSelectHunk(activeInFile.id, false);
            props.onToggleNoteComposer(!alreadyEditingHere);
          };

          return (
            <section
              key={key}
              data-file-key={key}
              aria-label={file.rel_path}
              className="scroll-mt-4 rounded-lg shadow-xs"
            >
              <header
                className={`sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border border-slate-200 px-2.5 py-1.5 backdrop-blur-xs ${
                  fileDone ? "bg-emerald-50/95" : "bg-slate-100/95"
                } ${isCollapsed ? "rounded-lg" : "rounded-t-lg"}`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    aria-label={isCollapsed ? `Expand ${name}` : `Collapse ${name}`}
                    onClick={() => toggleCollapsed(key)}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-xs text-slate-600 hover:bg-slate-200 hover:text-slate-900"
                  >
                    {isCollapsed ? "▸" : "▾"}
                  </button>
                  {multiRepo && (
                    <span className="shrink-0 rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 font-mono text-[10px] font-medium text-sky-800">
                      {file.repo_id}
                    </span>
                  )}
                  <span className="min-w-0 truncate font-mono text-xs" title={file.rel_path}>
                    <span className="text-slate-500">{dir}</span>
                    <span className="font-semibold text-slate-900">{name}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void copyFilePath(key, file.rel_path)}
                    title={copiedKey === key ? "Copied relative path" : "Copy relative file path"}
                    aria-label={`Copy path ${name}`}
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-slate-500 hover:bg-slate-200 hover:text-slate-800"
                  >
                    {copiedKey === key ? <IconCheck className="h-3.5 w-3.5 text-emerald-600" /> : <IconCopy className="h-3.5 w-3.5" />}
                  </button>
                  {file.status !== "modified" && (
                    <span className={`shrink-0 text-[11px] font-medium ${STATUS_BADGE[file.status] ?? "text-slate-600"}`}>
                      {file.status === "renamed" && file.old_path ? `renamed from ${file.old_path}` : file.status}
                    </span>
                  )}
                  {file.role !== "source" && (
                    <span className="shrink-0 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] uppercase text-slate-600">
                      {file.role.replace(/_/g, " ")}
                    </span>
                  )}
                  {file.is_sensitive && (
                    <span className="shrink-0 rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[10px] font-semibold text-rose-800">
                      Sensitive · Local Only
                    </span>
                  )}
                  {openFileNotes > 0 && (
                    <span className="shrink-0 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                      {openFileNotes} open note{openFileNotes === 1 ? "" : "s"}
                    </span>
                  )}
                  <span className="shrink-0 font-mono text-[11px]">
                    <span className="text-emerald-700">+{file.added_lines}</span>{" "}
                    <span className="text-rose-700">−{file.removed_lines}</span>
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5 text-xs">
                  {isMarkdownPath(file.rel_path) && !file.is_binary && (() => {
                    const showMarkdownPreview = markdownModeOverrides[key] ?? markdownPreview;
                    return (
                      <button
                        type="button"
                        aria-pressed={showMarkdownPreview}
                        aria-label={
                          showMarkdownPreview ? "Show Markdown source diff" : "Preview rendered Markdown"
                        }
                        title={
                          showMarkdownPreview ? "Switch to source diff" : "Preview rendered Markdown"
                        }
                        onClick={() =>
                          setMarkdownModeOverrides((prev) => ({
                            ...prev,
                            [key]: !showMarkdownPreview,
                          }))
                        }
                        className={`rounded border px-2 py-0.5 text-[11px] font-medium transition ${
                          showMarkdownPreview
                            ? "border-sky-300 bg-sky-50 text-sky-800 hover:bg-sky-100"
                            : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                        }`}
                      >
                        Preview
                      </button>
                    );
                  })()}
                  {onSummarizeFile && !file.is_sensitive && (
                    <button
                      type="button"
                      onClick={() => onSummarizeFile(file.repo_id, file.rel_path)}
                      aria-label={`Summarize ${name}`}
                      title="Quick AI summary of this file"
                      className={`inline-flex h-6 w-6 items-center justify-center rounded transition ${
                        summaryState?.summary
                          ? "bg-indigo-50 text-indigo-700 hover:bg-indigo-100"
                          : "text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
                      }`}
                    >
                      <IconFileSummary className={`h-3.5 w-3.5 ${summaryState?.loading ? "animate-pulse text-indigo-700" : ""}`} />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={triggerFileExplain}
                    disabled={file.is_sensitive}
                    aria-label="Explain"
                    title={
                      file.is_sensitive
                        ? "Sensitive files stay local and cannot be sent to AI providers"
                        : "Explain changes in this file (or select specific lines first, e)"
                    }
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-sky-700 hover:bg-sky-50 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <IconSparkles className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={triggerFileAddNote}
                    aria-label="Add note"
                    title="Add a review note (n)"
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
                  >
                    <IconComment className="h-3.5 w-3.5" />
                  </button>
                  {repo?.is_readonly_cache === true ? (
                    <span
                      className="px-1.5 py-0.5 text-[11px] text-slate-400"
                      title="Standalone PR caches have no local checkout to open"
                    >
                      No local checkout
                    </span>
                  ) : (
                    <>
                      {isIdeHost() && repo?.root && (
                        <button
                          type="button"
                          onClick={() => openInIdeDiff(repo.root, file.rel_path, file.status)}
                          aria-label="Open Native Diff"
                          title={`Open native IDE diff for ${file.rel_path}`}
                          className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
                        >
                          <IconSplit className="h-3.5 w-3.5" />
                        </button>
                      )}
                      {isIdeHost() && repo?.root ? (
                        <button
                          type="button"
                          onClick={() => openInIdeEditor(repo.root, file.rel_path, hunks[0]?.new_start ?? 1)}
                          aria-label="Open in Editor"
                          className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
                          title={`Open ${file.rel_path} in your editor`}
                        >
                          <IconExternalLink className="h-3.5 w-3.5" />
                        </button>
                      ) : (
                        <a
                          href={buildEditorUri(editorUriTemplate, repo?.root, file.rel_path, hunks[0]?.new_start ?? 1)}
                          aria-label="Open in Editor"
                          className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
                          title={`Open ${file.rel_path} in your editor`}
                        >
                          <IconExternalLink className="h-3.5 w-3.5" />
                        </a>
                      )}
                    </>
                  )}
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={fileDone}
                    onClick={() => {
                      if (focusMode && currentFocusItem && onApproveFocusFile) {
                        onApproveFocusFile(currentFocusItem);
                        return;
                      }
                      const nextReviewed = !fileDone;
                      setCollapsed((prev) => {
                        const next = new Set(prev);
                        if (nextReviewed) next.add(key);
                        else next.delete(key);
                        return next;
                      });
                      onToggleFileReviewed(hunks, nextReviewed);
                      if (nextReviewed) {
                        const nextFile = sortedFiles.slice(fileIdx + 1).find((candidate) => {
                          if (!hideReviewed) return true;
                          return candidate.hunks.some((h) => !reviewedHashes.has(h.content_hash));
                        });
                        if (nextFile) {
                          const targetHunk =
                            nextFile.hunks.find((h) => !reviewedHashes.has(h.content_hash)) ??
                            nextFile.hunks[0];
                          if (targetHunk) {
                            onSelectHunk(targetHunk.id, false);
                          }
                          setPendingScrollFile((prev) => ({
                            key: nextFile.key,
                            nonce: (prev?.nonce ?? 0) + 1,
                          }));
                        } else {
                          setPendingScrollFile((prev) => ({
                            key,
                            nonce: (prev?.nonce ?? 0) + 1,
                          }));
                        }
                      }
                    }}
                    className={`rounded border px-2 py-0.5 font-mono transition ${
                      fileDone
                        ? "border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
                        : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                    }`}
                    title={fileDone ? "Unmark file reviewed (r)" : "Mark file reviewed (r)"}
                  >
                    {fileDone ? "✓ " : ""}
                    {fileReviewed}/{hunks.length}
                  </button>
                </div>
              </header>

              {!isCollapsed ? (
                <div className="overflow-hidden rounded-b-lg border border-t-0 border-slate-200 bg-white">
                  {isMarkdownPath(file.rel_path) &&
                  !file.is_binary &&
                  (markdownModeOverrides[key] ?? markdownPreview) ? (
                    <MarkdownFilePreview
                      file={file}
                      hunks={hunks}
                      onLoadFileContext={props.onLoadFileContext}
                    />
                  ) : viewMode === "ribbon" &&
                  !file.is_binary &&
                  file.noise !== "bulk_data" &&
                  file.bulk_summary === null &&
                  visibleHunks.length > 0 &&
                  !visibleHunks.some((h) => h.is_bulk_placeholder || isMetaHunk(h)) ? (
                    <FileRibbonDiffView
                      file={file}
                      hunks={visibleHunks}
                      chapterSummary={chapter.summary || null}
                      activeHunkId={activeHunkId}
                      reviewedHashes={reviewedHashes}
                      ribbonFullFile={ribbonFullFile}
                      onToggleRibbonFullFile={onToggleRibbonFullFile}
                      minimapEnabled={minimapEnabled}
                      minimapStyle={minimapStyle}
                      notes={notes}
                      noteComposerOpen={noteComposerOpen}
                      onActivateHunk={(id) => onSelectHunk(id, false)}
                      onToggleNoteComposer={props.onToggleNoteComposer}
                      onCreateNote={props.onCreateNote}
                      onToggleNoteResolved={props.onToggleNoteResolved}
                      onDeleteNote={props.onDeleteNote}
                      onExplainSelection={props.onExplainSelection}
                      onLoadFileContext={props.onLoadFileContext}
                    />
                  ) : (
                    <FileBodyWithMinimap
                      scrollerRef={scrollerRef}
                      file={file}
                      hunks={visibleHunks}
                      minimapEnabled={
                        minimapEnabled &&
                        !file.is_binary &&
                        file.noise !== "bulk_data" &&
                        file.bulk_summary === null &&
                        visibleHunks.length > 0 &&
                        !visibleHunks.some((h) => h.is_bulk_placeholder || isMetaHunk(h))
                      }
                      minimapStyle={minimapStyle}
                      onSelectHunk={(id) => onSelectHunk(id, true)}
                    >
                      {visibleHunks.map((hunk, visibleIdx) => {
                        const idxInFile = hunks.indexOf(hunk);
                        const prev = idxInFile > 0 ? hunks[idxInFile - 1] : null;
                        const next = idxInFile >= 0 && idxInFile + 1 < hunks.length ? hunks[idxInFile + 1] : null;
                        const currStart = newSideStart(hunk);
                        const currEnd = newSideEnd(hunk);
                        const prevHunkEnd =
                          prev && !prev.is_bulk_placeholder && newSideEnd(prev) < currStart
                            ? newSideEnd(prev)
                            : null;
                        const nextHunkStart =
                          next && !next.is_bulk_placeholder && newSideStart(next) > currEnd
                            ? newSideStart(next)
                            : null;

                        return (
                          <HunkViewer
                            key={hunk.id}
                            hunk={hunk}
                            file={file}
                            chapterSummary={chapter.summary || null}
                            reviewed={reviewedHashes.has(hunk.content_hash)}
                            active={hunk.id === activeHunkId}
                            isFirstInFile={visibleIdx === 0}
                            viewMode={viewMode}
                            notes={notes}
                            noteComposerOpen={noteComposerOpen && hunk.id === activeHunkId}
                            prevHunkEnd={prevHunkEnd}
                            nextHunkStart={nextHunkStart}
                            onActivate={(id) => onSelectHunk(id, false)}
                            onToggleNoteComposer={props.onToggleNoteComposer}
                            onToggleReviewed={props.onToggleHunkReviewed}
                            onCreateNote={props.onCreateNote}
                            onToggleNoteResolved={props.onToggleNoteResolved}
                            onDeleteNote={props.onDeleteNote}
                            onExplainSelection={props.onExplainSelection}
                            onLoadFileContext={props.onLoadFileContext}
                            onLoadFullDiff={props.onLoadFullDiff}
                          />
                        );
                      })}
                    </FileBodyWithMinimap>
                  )}
                  {hideReviewed && visibleHunks.length < hunks.length && (
                    <div className="bg-slate-50/70 px-3 py-1 text-[11px] text-slate-500">
                      {hunks.length - visibleHunks.length} reviewed hunk(s) hidden
                    </div>
                  )}
                </div>
              ) : (
                <div className="px-3 py-1 text-[11px] text-slate-500">
                  {hunks.length} hunk(s) collapsed
                </div>
              )}
            </section>
          );
        })}

        {!focusMode && hideReviewed && allReviewed && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800">
            Everything in this chapter is reviewed.
          </div>
        )}

        {!focusMode && nextChapter && (
          <button
            type="button"
            data-testid="next-chapter-button"
            onClick={() => onSelectChapter(nextChapter.id)}
            className="flex w-full items-center justify-between rounded-lg border border-slate-200 bg-white px-4 py-3 text-left shadow-xs hover:border-sky-400 hover:bg-sky-50/40"
          >
            <span>
              <span className="block text-[11px] uppercase tracking-wide text-slate-500">Next chapter</span>
              <span className="text-sm font-semibold text-slate-900">{nextChapter.title}</span>
            </span>
            <span className="text-slate-500">
              <kbd className="rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-700">]</kbd> →
            </span>
          </button>
        )}
    </div>
  );

  const navigatorBar = (
    <ChangeNavigatorBar
      hunks={navHunks}
      activeHunkId={activeHunkId}
      reviewedHashes={reviewedHashes}
      hidden={Boolean(drawerOpen || (focusMode && (focusComplete || !currentFocusItem)))}
      bottomOffsetClass={focusMode ? "bottom-16" : "bottom-4"}
      onSelectHunk={onSelectHunk}
      onToggleHunkReviewed={props.onToggleHunkReviewed}
      onOpenNote={(hunkId) => {
        const matchFile = hunksById.get(hunkId)?.file;
        if (matchFile) {
          const targetKey = fileKey(matchFile.repo_id, matchFile.rel_path);
          setCollapsed((prev) => {
            if (!prev.has(targetKey)) return prev;
            const next = new Set(prev);
            next.delete(targetKey);
            return next;
          });
        }
        onSelectHunk(hunkId, true);
        props.onToggleNoteComposer(true);
      }}
      onExplainHunk={(hunk, file) => {
        if (file.is_sensitive) return;
        props.onExplainSelection({
          repoId: file.repo_id,
          filePath: file.rel_path,
          contentHash: hunk.content_hash,
          startLine: hunk.new_start,
          endLine: hunkEndLine(hunk),
          selectedText: hunk.lines.join("\n"),
          chapterSummary: chapter.summary || null,
          symbolName: hunk.context_hint ?? null,
        });
      }}
    />
  );

  if (focusMode) {
    return (
      <div data-testid="focus-review-view" className="flex h-full min-h-0 flex-col bg-slate-50">
        <FocusHeaderBar
          chapter={chapter}
          chapterCount={chapterCount}
          current={currentFocusItem}
          totalFiles={focusItems.length}
          currentOverallIndex={focusCurrentIndex}
          remainingUnreviewedFiles={remainingUnreviewedFiles}
          sidebarOpen={sidebarOpen}
          specItems={specItems}
          hunksById={hunksById}
          onToggleSidebar={() => onToggleSidebar?.()}
          onSelectHunk={onSelectHunk}
        />
        <div ref={scrollerRef} data-testid="chapter-scroller" className="min-h-0 flex-1 overflow-y-auto">
          {focusComplete || !currentFocusItem ? (
            <FocusCompleteCard
              totalFiles={focusItems.length}
              onOpenNotes={onOpenNotes}
              onExit={() => onPauseFocus?.()}
            />
          ) : (
            fileListContent
          )}
        </div>
        {!focusComplete && currentFocusItem && (
          <FocusNavFooter
            current={currentFocusItem}
            isCurrentReviewed={isFocusFileReviewed(currentFocusItem, reviewedHashes)}
            prevAny={focusPrevAny}
            nextAny={focusNextAny}
            prevUnreviewed={focusPrevUnreviewed}
            nextUnreviewed={focusNextUnreviewed}
            onNavigate={(item) => onNavigateFocusItem?.(item)}
            onApproveCurrent={() => onApproveFocusFile?.(currentFocusItem)}
          />
        )}
        {navigatorBar}
      </div>
    );
  }

  return (
    <div ref={scrollerRef} data-testid="chapter-scroller" className="h-full min-h-0 overflow-y-auto bg-slate-50">
      <section className="border-b border-slate-200 bg-white px-5 py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
              {isFallback ? (
                <span>{analysisRunning ? "Chapters are being written — you can start reading now" : "No story analysis"}</span>
              ) : (
                <>
                  <span className="font-mono">
                    Chapter {chapter.order} of {chapterCount}
                  </span>
                  {chapter.kind === "feature" ? (
                    <span className={`rounded border px-1.5 py-0.5 font-semibold uppercase ${RISK_BADGE[chapter.risk]}`}>
                      {chapter.risk} risk
                    </span>
                  ) : (
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 uppercase text-slate-700">{chapter.kind}</span>
                  )}
                </>
              )}
            </div>
            <h1 data-testid="active-chapter-title" className="mt-1 text-lg font-semibold text-slate-900">
              {chapter.title}
            </h1>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {files.length > 1 && (
              <>
                <div
                  role="group"
                  aria-label="Chapter file order"
                  className="inline-flex overflow-hidden rounded border border-slate-300 bg-white text-[11px]"
                >
                  <button
                    type="button"
                    aria-pressed={fileSort === "review"}
                    onClick={() => setFileSort("review")}
                    className={`px-2 py-1 font-medium transition ${
                      fileSort === "review"
                        ? "bg-slate-900 text-white"
                        : "text-slate-600 hover:bg-slate-100"
                    }`}
                    title="Order files by suggested review flow"
                  >
                    Review order
                  </button>
                  <button
                    type="button"
                    aria-pressed={fileSort === "alpha"}
                    onClick={() => setFileSort("alpha")}
                    className={`border-l border-slate-300 px-2 py-1 font-medium transition ${
                      fileSort === "alpha"
                        ? "bg-slate-900 text-white"
                        : "text-slate-600 hover:bg-slate-100"
                    }`}
                    title="Sort files alphabetically (A–Z)"
                  >
                    A–Z
                  </button>
                </div>
                <button
                  type="button"
                  onClick={toggleAllCollapsed}
                  aria-label={allCollapsed ? "Expand all files" : "Collapse all files"}
                  title={allCollapsed ? "Expand all files" : "Collapse all files"}
                  className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                >
                  {allCollapsed ? <IconExpandAll className="h-3.5 w-3.5" /> : <IconCollapseAll className="h-3.5 w-3.5" />}
                </button>
              </>
            )}
            <span className="font-mono text-xs text-slate-500">
              {reviewedCount}/{allHunks.length} reviewed
            </span>
            {!isFallback && (
              <button
                type="button"
                onClick={() => onToggleChapterReviewed(chapter.id, !allReviewed)}
                disabled={allHunks.length === 0}
                className={`rounded border px-2.5 py-1 text-xs font-medium transition disabled:opacity-40 ${
                  allReviewed
                    ? "border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
                    : "border-slate-300 bg-white text-slate-800 hover:bg-slate-100"
                }`}
              >
                {allReviewed ? "Chapter reviewed ✓" : "Mark chapter reviewed"}
              </button>
            )}
          </div>
        </div>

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
                  SPEC_STATUS[spec.status] ?? "border-indigo-200 bg-indigo-50 text-indigo-800"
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
                <div key={`${card.title}-${idx}`} className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
                  <div className="text-xs font-semibold text-slate-900">{renderInline(card.title)}</div>
                  <p className="mt-1 text-xs leading-relaxed text-slate-700">{renderInline(card.rationale)}</p>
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
                            className="rounded border border-slate-300 bg-white px-1.5 py-0.5 font-mono text-[11px] text-sky-700 hover:border-sky-500 hover:bg-sky-50"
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
      </section>

      {fileListContent}
      {navigatorBar}
    </div>
  );
}
