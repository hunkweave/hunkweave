import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { copyTextToClipboard } from "../../lib/clipboard";
import type {
  Chapter,
  ExternalCallerGroup,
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
  isFocusFileReviewed,
  isMetaHunk,
  type ChapterFileGroup,
  type FocusFileItem,
  type MinimapStyle,
} from "../../lib/diff";
import { isIdeHost, openInIdeEditor } from "../../lib/ideBridge";
import { ChangeNavigatorBar } from "../diff/ChangeNavigatorBar";
import { FileMinimap } from "../diff/FileMinimap";
import { FileRibbonDiffView } from "../diff/FileRibbonDiffView";
import { HunkViewer, type DiffViewMode } from "../diff/HunkViewer";
import { MarkdownFilePreview, isMarkdownPath } from "../diff/MarkdownFilePreview";
import type { ExplainSelectionContext } from "../explain/ExplainDrawer";
import { ChapterFileHeader } from "./ChapterFileHeader";
import { ChapterStoryBrief, StoryBriefToggleButton } from "./ChapterStoryBrief";
import { FocusCompleteCard, FocusHeaderBar, FocusNavFooter } from "./FocusReviewBar";
import { IconArrowRight, IconCheck, IconCollapseAll, IconExpandAll } from "../ui/Icons";
import type { FileSummaryState } from "../../hooks/useFileSummaries";
import type { SymbolCallSites, WalkthroughStep } from "../../types/api";
import type {
  FoldRange,
  IdeDefinitionResponse,
  IdeDefinitionTarget,
  IdeDiagnostic,
  IdeHoverResponse,
  IdeReferencesResponse,
} from "../../types/ideIntel";

function isLiveWorkingTreeRange(rangeLabel: string): boolean {
  const cleaned = rangeLabel.replace(/\s*\(tracked only\)\s*$/i, "").trim();
  return (
    cleaned === "working-tree" ||
    cleaned === "unstaged" ||
    cleaned === "staged" ||
    cleaned === "editor context" ||
    cleaned.endsWith("+working-tree")
  );
}
import type { MicroExplainFn, SymbolReviewContext } from "../../lib/symbolReviewContext";
import type { FunctionExplainRequest } from "../../lib/functionExplain";
import type { OpenUsagesArgs } from "../../hooks/useUsagesPanel";

export interface ChapterViewProps {
  reviewId?: string;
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
  unresolvedNotesCount?: number;
  onResetProgress?: () => Promise<void> | void;
  onCloseAndDelete?: () => Promise<void> | void;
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
  onCopyNotePrompt?: (noteId: string) => Promise<void>;
  onExplainSelection: (ctx: ExplainSelectionContext) => void;
  onExplainSelectionSlides?: (ctx: ExplainSelectionContext) => void;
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
  onLookupCallSites?: (
    repoId: string,
    filePath: string,
    symbol: string
  ) => Promise<SymbolCallSites>;
  onOpenUsages?: (args: OpenUsagesArgs) => void;
  inlineUsages?: {
    repoId: string | null;
    filePath: string;
    hunkId: string | null;
    line: number;
    node: ReactNode;
  } | null;
  externalCallers?: ExternalCallerGroup[];
  onOpenExternalCaller?: (repoId: string, filePath: string, line: number) => void;
  walkthroughTarget?: { repoId: string; filePath: string } | null;
  walkthroughSteps?: WalkthroughStep[];
  activeWalkthroughStepId?: string | null;
  onSelectWalkthroughStep?: (stepId: string) => void;
  foldRangesByFile?: Record<string, { ranges: FoldRange[]; source: "ide" | "ast" | "heuristic" }>;
  diagnosticsByFile?: Record<string, IdeDiagnostic[]>;
  canIdeNavigate?: boolean;
  onLoadFileIntel?: (
    repoId: string,
    repoRoot: string | null | undefined,
    relPath: string,
    opts?: { skipDiagnostics?: boolean }
  ) => void;
  onRequestHover?: (repoRoot: string, relPath: string, line: number, col: number) => Promise<IdeHoverResponse | null>;
  onRequestHoverLink?: (repoRoot: string, relPath: string, line: number, col: number, link: string) => Promise<IdeHoverResponse | null>;
  onRequestDefinition?: (repoRoot: string, relPath: string, line: number, col: number) => Promise<IdeDefinitionResponse | null>;
  onRequestReferences?: (repoRoot: string, relPath: string, line: number, col: number) => Promise<IdeReferencesResponse | null>;
  onOpenDefinitionTarget?: (target: IdeDefinitionTarget) => void;
  onOpenIdeLocation?: (repoRoot: string, relPath: string, line: number, col?: number) => void;
  resolveSymbolContext?: (hover: IdeHoverResponse | null, symbolWord: string) => SymbolReviewContext | null;
  onJumpToReviewHunk?: (hunkId: string) => void;
  onMicroExplain?: MicroExplainFn;
  onExplainFunction?: (req: FunctionExplainRequest) => void;
  onSelectViewMode?: (mode: DiffViewMode) => void;
  aiDockOpen?: boolean;
  onToggleAiDock?: () => void;
  onOpenSettings?: () => void;
}

const RISK_BADGE: Record<RiskLevel, string> = {
  high: "border-rose-200 bg-rose-50 text-rose-800",
  medium: "border-amber-200 bg-amber-50 text-amber-800",
  low: "border-emerald-200 bg-emerald-50 text-emerald-800",
};

function newSideEnd(hunk: HunkEntry): number {
  return hunk.new_count === 0 ? hunk.new_start : hunk.new_start + hunk.new_count - 1;
}

function newSideStart(hunk: HunkEntry): number {
  return hunk.new_count === 0 ? hunk.new_start + 1 : hunk.new_start;
}

const EMPTY_NOTES: ReviewNote[] = [];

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
      const trackH = Math.min(Math.round(bRect.height), Math.max(120, Math.round(sRect.height - 44)));
      setViewport((prev) =>
        Math.abs(prev.topPct - topPct) < 0.005 &&
        Math.abs(prev.heightPct - heightPct) < 0.005 &&
        prev.trackH === trackH
          ? prev
          : { topPct, heightPct, trackH }
      );
    };
    let rafId: number | null = null;
    const scheduleUpdate = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        update();
      });
    };
    update();
    scroller?.addEventListener("scroll", scheduleUpdate, { passive: true });
    window.addEventListener("resize", scheduleUpdate, { passive: true });
    const ro =
      typeof ResizeObserver !== "undefined" && bodyRef.current
        ? new ResizeObserver(scheduleUpdate)
        : null;
    if (ro && bodyRef.current) ro.observe(bodyRef.current);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      scroller?.removeEventListener("scroll", scheduleUpdate);
      window.removeEventListener("resize", scheduleUpdate);
      ro?.disconnect();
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
    unresolvedNotesCount = 0,
    onResetProgress,
    onCloseAndDelete,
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
  const focusBodyScrollRef = useRef<HTMLDivElement | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [collapsedFoldsByFile, setCollapsedFoldsByFile] = useState<Record<string, Set<number>>>({});
  const [markdownModeOverrides, setMarkdownModeOverrides] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [localFileSort, setLocalFileSort] = useState<"review" | "alpha">("review");
  const [storyBriefOpen, setStoryBriefOpen] = useState(true);
  const [focusStoryBriefOpen, setFocusStoryBriefOpen] = useState(false);
  const [checksOpen, setChecksOpen] = useState(true);
  const checkStorageKey = `hunkweave:verifiedChecks:${props.reviewId ?? "default"}:${chapter?.id ?? ""}`;
  const [verifiedChecks, setVerifiedChecks] = useState<Set<string>>(() => {
    try {
      const raw = window.localStorage.getItem(checkStorageKey);
      return raw ? new Set(JSON.parse(raw) as string[]) : new Set();
    } catch {
      return new Set();
    }
  });
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(checkStorageKey);
      setVerifiedChecks(raw ? new Set(JSON.parse(raw) as string[]) : new Set());
    } catch {
      setVerifiedChecks(new Set());
    }
  }, [checkStorageKey]);
  const toggleVerifiedCheck = (id: string) => {
    setVerifiedChecks((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        window.localStorage.setItem(checkStorageKey, JSON.stringify([...next]));
      } catch {
        // Ignore storage errors in restricted webviews.
      }
      return next;
    });
  };
  const [pendingScrollFile, setPendingScrollFile] = useState<{ key: string; nonce: number } | null>(null);
  const fileSort = controlledFileSort ?? localFileSort;
  const setFileSort = onFileSortChange ?? setLocalFileSort;

  const { onLoadFileIntel, foldRangesByFile, diagnosticsByFile } = props;
  useEffect(() => {
    if (!onLoadFileIntel) return;
    for (const group of files) {
      if (group.file.is_binary || group.file.is_sensitive) continue;
      const repo = reposById.get(group.file.repo_id);
      onLoadFileIntel(group.file.repo_id, repo?.root, group.file.rel_path, {
        skipDiagnostics: repo?.is_readonly_cache === true,
      });
    }
  }, [files, onLoadFileIntel, reposById]);

  const toggleFoldStartForFile = useCallback((fKey: string, startLine: number) => {
    setCollapsedFoldsByFile((prev) => {
      const curr = new Set(prev[fKey] ?? []);
      if (curr.has(startLine)) curr.delete(startLine);
      else curr.add(startLine);
      return { ...prev, [fKey]: curr };
    });
  }, []);

  const foldToggleByFileRef = useRef(new Map<string, (line: number) => void>());
  const getToggleFoldHandler = useCallback(
    (fKey: string) => {
      let fn = foldToggleByFileRef.current.get(fKey);
      if (!fn) {
        fn = (line: number) => toggleFoldStartForFile(fKey, line);
        foldToggleByFileRef.current.set(fKey, fn);
      }
      return fn;
    },
    [toggleFoldStartForFile]
  );

  const notesByFileKey = useMemo(() => {
    const map = new Map<string, ReviewNote[]>();
    for (const note of notes) {
      if (!note.repo_id || !note.file_path) continue;
      const k = fileKey(note.repo_id, note.file_path);
      const list = map.get(k);
      if (list) list.push(note);
      else map.set(k, [note]);
    }
    return map;
  }, [notes]);

  const handleActivateHunkNoScroll = useCallback(
    (id: string) => onSelectHunk(id, false),
    [onSelectHunk]
  );
  const handleActivateHunkWithScroll = useCallback(
    (id: string) => onSelectHunk(id, true),
    [onSelectHunk]
  );

  const toggleFoldAllForFile = (fKey: string, ranges: FoldRange[]) => {
    setCollapsedFoldsByFile((prev) => {
      const curr = prev[fKey];
      const allFolded = ranges.length > 0 && curr != null && curr.size >= ranges.length;
      if (allFolded) {
        return { ...prev, [fKey]: new Set() };
      }
      return { ...prev, [fKey]: new Set(ranges.map((r) => r.start_line)) };
    });
  };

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
    focusBodyScrollRef.current?.scrollTo?.({ top: 0 });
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
    const ok = await copyTextToClipboard(relPath);
    if (!ok) return;
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((curr) => (curr === key ? null : curr));
    }, 1500);
  };

  const fileListContent = (
    <div className={focusMode ? "flex h-full min-h-0 flex-col" : "space-y-4 p-4 pb-16"}>
      {filesToRender.map(({ key, file, hunks }, fileIdx) => {
          const repo = reposById.get(file.repo_id) ?? undefined;
          const fileReviewed = hunks.filter((h) => reviewedHashes.has(h.content_hash)).length;
          const fileDone = hunks.length > 0 && fileReviewed === hunks.length;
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

          const showMarkdownPreview = markdownModeOverrides[key] ?? markdownPreview;
          const fileFolds = foldRangesByFile?.[key]?.ranges;
          const fileCollapsedFolds = collapsedFoldsByFile[key];
          const fileDiagnostics = diagnosticsByFile?.[key];
          const diagnosticsCount =
            fileDiagnostics && fileDiagnostics.length > 0
              ? {
                  errors: fileDiagnostics.filter((d) => d.severity === "error").length,
                  warnings: fileDiagnostics.filter((d) => d.severity === "warning").length,
                }
              : undefined;
          const allBlocksFolded = Boolean(
            fileFolds && fileFolds.length > 0 && fileCollapsedFolds && fileCollapsedFolds.size >= fileFolds.length
          );
          const isFileRibbon =
            viewMode === "ribbon" &&
            !file.is_binary &&
            file.noise !== "bulk_data" &&
            file.bulk_summary === null &&
            visibleHunks.length > 0 &&
            !visibleHunks.some((h) => h.is_bulk_placeholder || isMetaHunk(h));
          return (
            <section
              key={key}
              data-file-key={key}
              aria-label={file.rel_path}
              className={focusMode ? "flex min-h-0 flex-1 flex-col" : "scroll-mt-4 rounded-lg shadow-xs"}
            >
              {!focusMode && (
                <ChapterFileHeader
                  fileKey={key}
                  file={file}
                  hunks={hunks}
                  repo={repo}
                  multiRepo={multiRepo}
                  isCollapsed={isCollapsed}
                  fileDone={fileDone}
                  fileReviewed={fileReviewed}
                  copied={copiedKey === key}
                  openFileNotes={openFileNotes}
                  showMarkdownPreview={showMarkdownPreview}
                  summaryState={summaryState}
                  editorUriTemplate={editorUriTemplate}
                  diagnosticsCount={diagnosticsCount}
                  diagnosticsSnapshotCaveat={Boolean(
                    repo && !repo.is_readonly_cache && !isLiveWorkingTreeRange(repo.range_label)
                  )}
                  canFoldBlocks={Boolean(fileFolds && fileFolds.length > 0 && !isCollapsed && !file.is_binary)}
                  allBlocksFolded={allBlocksFolded}
                  showRibbonFullFileToggle={isFileRibbon}
                  ribbonFullFile={ribbonFullFile}
                  onToggleRibbonFullFile={onToggleRibbonFullFile}
                  onToggleFoldAll={
                    fileFolds ? () => toggleFoldAllForFile(key, fileFolds) : undefined
                  }
                  onToggleCollapse={() => toggleCollapsed(key)}
                  onCopyPath={() => void copyFilePath(key, file.rel_path)}
                  onToggleMarkdownPreview={() =>
                    setMarkdownModeOverrides((prev) => ({
                      ...prev,
                      [key]: !showMarkdownPreview,
                    }))
                  }
                  onSummarizeFile={
                    onSummarizeFile ? () => onSummarizeFile(file.repo_id, file.rel_path) : undefined
                  }
                  onExplainFile={triggerFileExplain}
                  onAddNote={triggerFileAddNote}
                  onToggleFileReviewed={() => {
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
                />
              )}

              {!isCollapsed ? (
                <div
                  ref={focusMode && !isFileRibbon ? focusBodyScrollRef : undefined}
                  className={
                    focusMode
                      ? isFileRibbon
                        ? "flex min-h-0 flex-1 flex-col overflow-hidden bg-white"
                        : "min-h-0 flex-1 overflow-y-auto bg-white"
                      : "overflow-clip rounded-b-lg border border-t-0 border-slate-200 bg-white"
                  }
                >
                  {isMarkdownPath(file.rel_path) &&
                  !file.is_binary &&
                  (markdownModeOverrides[key] ?? markdownPreview) ? (
                    <MarkdownFilePreview
                      file={file}
                      hunks={hunks}
                      onLoadFileContext={props.onLoadFileContext}
                    />
                  ) : isFileRibbon ? (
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
                      notes={notesByFileKey.get(key) ?? EMPTY_NOTES}
                      noteComposerOpen={noteComposerOpen}
                      onActivateHunk={handleActivateHunkNoScroll}
                      onToggleNoteComposer={props.onToggleNoteComposer}
                      onCreateNote={props.onCreateNote}
                      onToggleNoteResolved={props.onToggleNoteResolved}
                      onDeleteNote={props.onDeleteNote}
                      onCopyNotePrompt={props.onCopyNotePrompt}
                      onExplainSelection={props.onExplainSelection}
                      onExplainSelectionSlides={props.onExplainSelectionSlides}
                      onLoadFileContext={props.onLoadFileContext}
                      repoRoot={repo?.is_readonly_cache ? null : repo?.root ?? null}
                      diagnostics={fileDiagnostics}
                      canIdeNavigate={props.canIdeNavigate}
                      onRequestHover={props.onRequestHover}
                      onRequestHoverLink={props.onRequestHoverLink}
                      onRequestDefinition={props.onRequestDefinition}
                      onRequestReferences={props.onRequestReferences}
                      onOpenDefinitionTarget={props.onOpenDefinitionTarget}
                      onOpenIdeLocation={props.onOpenIdeLocation}
                      onLookupCallSites={props.onLookupCallSites}
                      onOpenUsages={props.onOpenUsages}
                      inlineUsages={props.inlineUsages}
                      resolveSymbolContext={props.resolveSymbolContext}
                      onJumpToReviewHunk={props.onJumpToReviewHunk}
                      onMicroExplain={props.onMicroExplain}
                      onExplainFunction={props.onExplainFunction}
                      foldRanges={fileFolds}
                      collapsedFoldStarts={fileCollapsedFolds}
                      onToggleFoldStart={getToggleFoldHandler(key)}
                      fillHeight={focusMode}
                    />
                  ) : (
                    <FileBodyWithMinimap
                      scrollerRef={focusMode ? focusBodyScrollRef : scrollerRef}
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
                      onSelectHunk={handleActivateHunkWithScroll}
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
                            notes={notesByFileKey.get(key) ?? EMPTY_NOTES}
                            noteComposerOpen={noteComposerOpen && hunk.id === activeHunkId}
                            prevHunkEnd={prevHunkEnd}
                            nextHunkStart={nextHunkStart}
                            onActivate={handleActivateHunkNoScroll}
                            onToggleNoteComposer={props.onToggleNoteComposer}
                            onToggleReviewed={props.onToggleHunkReviewed}
                            onCreateNote={props.onCreateNote}
                            onToggleNoteResolved={props.onToggleNoteResolved}
                            onDeleteNote={props.onDeleteNote}
                            onCopyNotePrompt={props.onCopyNotePrompt}
                            onExplainSelection={props.onExplainSelection}
                            onExplainSelectionSlides={props.onExplainSelectionSlides}
                            onLoadFileContext={props.onLoadFileContext}
                            onLoadFullDiff={props.onLoadFullDiff}
                            onLookupCallSites={props.onLookupCallSites}
                            onOpenUsages={props.onOpenUsages}
                            inlineUsages={props.inlineUsages}
                            walkthroughSteps={
                              props.walkthroughTarget &&
                              props.walkthroughTarget.repoId === file.repo_id &&
                              props.walkthroughTarget.filePath === file.rel_path
                                ? props.walkthroughSteps
                                : undefined
                            }
                            activeWalkthroughStepId={props.activeWalkthroughStepId}
                            onSelectWalkthroughStep={props.onSelectWalkthroughStep}
                            repoRoot={repo?.is_readonly_cache ? null : repo?.root ?? null}
                            foldRanges={fileFolds}
                            collapsedFoldStarts={fileCollapsedFolds}
                            onToggleFoldStart={getToggleFoldHandler(key)}
                            diagnostics={fileDiagnostics}
                            canIdeNavigate={props.canIdeNavigate}
                            onRequestHover={props.onRequestHover}
                            onRequestHoverLink={props.onRequestHoverLink}
                            onRequestDefinition={props.onRequestDefinition}
                            onRequestReferences={props.onRequestReferences}
                            onOpenDefinitionTarget={props.onOpenDefinitionTarget}
                            onOpenIdeLocation={props.onOpenIdeLocation}
                            resolveSymbolContext={props.resolveSymbolContext}
                            onJumpToReviewHunk={props.onJumpToReviewHunk}
                            onMicroExplain={props.onMicroExplain}
                            onExplainFunction={props.onExplainFunction}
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
            <span className="inline-flex items-center gap-1 text-slate-500">
              <kbd className="rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-700">]</kbd>
              <IconArrowRight className="h-3.5 w-3.5" />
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
      inline={focusMode}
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

  const hasStoryBrief =
    Boolean(isFallback && overview) ||
    Boolean(chapter.summary) ||
    specItems.length > 0 ||
    chapter.key_decisions.length > 0 ||
    Boolean(chapter.verification_questions?.length) ||
    Boolean(chapter.drift_alerts?.length) ||
    Boolean(props.externalCallers?.length);

  const storyBriefContent = hasStoryBrief ? (
    <ChapterStoryBrief
      chapter={chapter}
      isFallback={isFallback}
      overview={overview}
      specItems={specItems}
      hunksById={hunksById}
      verifiedChecks={verifiedChecks}
      checksOpen={checksOpen}
      onToggleChecksOpen={() => setChecksOpen((v) => !v)}
      onToggleVerifiedCheck={toggleVerifiedCheck}
      onSelectHunk={onSelectHunk}
      onCreateNote={props.onCreateNote}
      externalCallers={props.externalCallers}
      onOpenExternalCaller={props.onOpenExternalCaller}
    />
  ) : null;

  if (focusMode) {
    const focusFile = currentFocusItem?.file ?? null;
    const focusFileKey = focusFile ? fileKey(focusFile.repo_id, focusFile.rel_path) : "";
    const focusHunks = currentFocusItem?.hunks ?? [];
    const focusRepo = focusFile ? reposById.get(focusFile.repo_id) ?? undefined : undefined;
    const focusActiveHunk =
      focusHunks.find((h) => h.id === activeHunkId) ?? focusHunks[0] ?? null;
    const focusSummaryState = focusFileKey ? fileSummaries?.[focusFileKey] : undefined;

    const triggerFocusExplain = () => {
      if (!focusFile || focusFile.is_sensitive || !focusActiveHunk) return;
      const first = focusHunks[0];
      const last = focusHunks[focusHunks.length - 1];
      const selectedText =
        focusHunks.length === 1
          ? first.lines.join("\n")
          : focusHunks.map((h) => `${h.header}\n${h.lines.join("\n")}`).join("\n\n");
      props.onExplainSelection({
        repoId: focusFile.repo_id,
        filePath: focusFile.rel_path,
        contentHash: focusActiveHunk.content_hash,
        startLine: first.new_start,
        endLine: hunkEndLine(last),
        selectedText,
        chapterSummary: chapter.summary || null,
        symbolName: focusActiveHunk.context_hint ?? null,
      });
    };

    const triggerFocusAddNote = () => {
      if (!focusActiveHunk) return;
      const alreadyEditingHere = noteComposerOpen && activeHunkId === focusActiveHunk.id;
      onSelectHunk(focusActiveHunk.id, false);
      props.onToggleNoteComposer(!alreadyEditingHere);
    };

    const openFocusInIde =
      focusFile && focusRepo && !focusRepo.is_readonly_cache
        ? () => {
            const line = focusHunks[0]?.new_start ?? 1;
            if (isIdeHost() && focusRepo.root) {
              openInIdeEditor(focusRepo.root, focusFile.rel_path, line);
            } else {
              const uri = buildEditorUri(editorUriTemplate, focusRepo.root, focusFile.rel_path, line);
              window.open(uri, "_blank", "noopener,noreferrer");
            }
          }
        : undefined;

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
          hasStoryBrief={hasStoryBrief}
          storyBriefOpen={focusStoryBriefOpen}
          storyBriefContent={storyBriefContent}
          activeFile={focusFile}
          activeFileCopied={copiedKey === focusFileKey}
          activeFileSummaryLoading={Boolean(focusSummaryState?.loading)}
          activeFileHasSummary={Boolean(focusSummaryState?.summary)}
          viewMode={viewMode}
          ribbonFullFile={ribbonFullFile}
          showMarkdownPreview={focusFileKey ? (markdownModeOverrides[focusFileKey] ?? markdownPreview) : false}
          onToggleMarkdownPreview={
            focusFile && isMarkdownPath(focusFile.rel_path) && !focusFile.is_binary
              ? () =>
                  setMarkdownModeOverrides((prev) => ({
                    ...prev,
                    [focusFileKey]: !(prev[focusFileKey] ?? markdownPreview),
                  }))
              : undefined
          }
          aiDockOpen={props.aiDockOpen}
          onToggleSidebar={() => onToggleSidebar?.()}
          onToggleStoryBrief={() => setFocusStoryBriefOpen((v) => !v)}
          onCopyActiveFile={
            focusFile ? () => void copyFilePath(focusFileKey, focusFile.rel_path) : undefined
          }
          onSummarizeActiveFile={
            focusFile && onSummarizeFile
              ? () => onSummarizeFile(focusFile.repo_id, focusFile.rel_path)
              : undefined
          }
          onExplainActiveFile={focusFile ? triggerFocusExplain : undefined}
          onAddNoteActiveFile={focusFile ? triggerFocusAddNote : undefined}
          onOpenActiveFileInIde={openFocusInIde}
          onSelectViewMode={props.onSelectViewMode}
          onToggleRibbonFullFile={onToggleRibbonFullFile}
          onToggleAiDock={props.onToggleAiDock}
          onPauseFocus={onPauseFocus}
          onOpenSettings={props.onOpenSettings}
        />
        <div
          ref={scrollerRef}
          data-testid="chapter-scroller"
          className={
            focusComplete || !currentFocusItem
              ? "min-h-0 flex-1 overflow-y-auto"
              : "flex min-h-0 flex-1 flex-col overflow-hidden"
          }
        >
          {focusComplete || !currentFocusItem ? (
            <FocusCompleteCard
              totalFiles={focusItems.length}
              unresolvedNotesCount={unresolvedNotesCount}
              onOpenNotes={onOpenNotes}
              onExit={() => onPauseFocus?.()}
              onResetProgress={onResetProgress}
              onCloseAndDelete={onCloseAndDelete}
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
            inlineChangeNav={navigatorBar}
            onNavigate={(item) => onNavigateFocusItem?.(item)}
            onApproveCurrent={() => onApproveFocusFile?.(currentFocusItem)}
          />
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--hw-canvas)]">
      <div ref={scrollerRef} data-testid="chapter-scroller" className="min-h-0 flex-1 overflow-y-auto">
      <section className="border-b border-[var(--hw-border)] bg-[var(--hw-card)] px-5 py-3.5">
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
            {hasStoryBrief && (
              <StoryBriefToggleButton
                open={storyBriefOpen}
                onToggle={() => setStoryBriefOpen((v) => !v)}
              />
            )}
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
                        ? "bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)]"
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
                        ? "bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)]"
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
                className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition disabled:opacity-40 ${
                  allReviewed
                    ? "border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
                    : "border-[var(--hw-border-strong)] bg-[var(--hw-card)] text-slate-800 hover:bg-[var(--hw-subtle)]"
                }`}
              >
                {allReviewed && <IconCheck className="h-3.5 w-3.5" />}
                <span>{allReviewed ? "Chapter reviewed" : "Mark chapter reviewed"}</span>
              </button>
            )}
          </div>
        </div>

        {storyBriefOpen && storyBriefContent}
      </section>

      {fileListContent}
      </div>
      {navigatorBar}
    </div>
  );
}
