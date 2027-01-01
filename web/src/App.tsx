import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  REVIEW_NOT_OPEN,
  createRevBookApi,
  fetchReviewSession,
  revbookApi,
  watchNotOpen,
  type RevBookApi,
} from "./lib/api";
import { startApi } from "./lib/startApi";
import { copyTextToClipboard } from "./lib/clipboard";
import {
  FALLBACK_CHAPTER_ID,
  buildFocusFileList,
  buildLedgerIndex,
  buildReviewOrder,
  detectLanguageFromPath,
  fileKey,
  findNextUnreviewedFocusFile,
  groupChapterFiles,
  hunkEndLine,
  isFocusFileReviewed,
  type FocusFileItem,
  type MinimapStyle,
} from "./lib/diff";
import type {
  BlastRadiusResponse,
  ExplainDepth,
  ExplainRequest,
  HunkEntry,
  ReviewNote,
  ReviewNoteDraft,
  ReviewPlan,
  SessionResponse,
  WalkthroughResponse,
} from "./types/api";
import { matchesLocalExclude } from "./components/start/startHelpers";
import { ChapterSidebar } from "./components/chapters/ChapterSidebar";
import { ChapterView } from "./components/chapters/ChapterView";
import type { DiffViewMode } from "./components/diff/HunkViewer";
import { CodeIntelPopover } from "./components/diff/CodeIntelPopover";
import { PeekDefinitionCard } from "./components/diff/PeekDefinitionCard";
import { UsagesPanel } from "./components/diff/UsagesPanel";
import { renderCodeContent } from "./components/diff/diffCodeRender";
import { resolveCodeTokenAtPoint } from "./lib/codeHitTest";
import {
  buildFunctionExplainPrompt,
  type FunctionExplainRequest,
} from "./lib/functionExplain";
import { AppStatusBanners } from "./components/layout/AppStatusBanners";
import { CockpitHeader } from "./components/layout/CockpitHeader";
import type { ViewSettings } from "./components/layout/SettingsDrawer";
import { Dialog, Disclosure } from "./components/ui";
import type { CommandPaletteItem } from "./components/layout/CommandPalette";
import { buildPrReviewDigest } from "./lib/prDigest";
import { computeSessionDelta, type SessionDeltaSummary } from "./lib/versionDiff";
import { readPref, writePref } from "./lib/prefs";
import { highlightLinesSync } from "./lib/shiki";
import { useShikiHighlight } from "./hooks/useShikiHighlight";
import { ACCENT_OPTIONS, useTheme } from "./lib/theme";

const CommandPalette = lazy(() =>
  import("./components/layout/CommandPalette").then((m) => ({ default: m.CommandPalette }))
);

const SystemMap = lazy(() =>
  import("./components/map/SystemMap").then((m) => ({ default: m.SystemMap }))
);
const CodebaseMapDialog = lazy(() =>
  import("./components/map/CodebaseMapDialog").then((m) => ({ default: m.CodebaseMapDialog }))
);
const ContextHealthDialog = lazy(() =>
  import("./components/context/ContextHealthDialog").then((m) => ({
    default: m.ContextHealthDialog,
  }))
);
const ExplainDrawer = lazy(() =>
  import("./components/explain/ExplainDrawer").then((m) => ({ default: m.ExplainDrawer }))
);
const FunctionExplainModal = lazy(() =>
  import("./components/explain/FunctionExplainModal").then((m) => ({
    default: m.FunctionExplainModal,
  }))
);
const VersionComparisonModal = lazy(() =>
  import("./components/layout/VersionComparisonModal").then((m) => ({
    default: m.VersionComparisonModal,
  }))
);
const SettingsDrawer = lazy(() =>
  import("./components/layout/SettingsDrawer").then((m) => ({ default: m.SettingsDrawer }))
);
const ShortcutsDialog = lazy(() =>
  import("./components/layout/ShortcutsDialog").then((m) => ({ default: m.ShortcutsDialog }))
);
const AgentPromptModal = lazy(() =>
  import("./components/notes/AgentPromptModal").then((m) => ({ default: m.AgentPromptModal }))
);
import { IconArrowLeft, IconChevronDown, IconChevronRight, IconCollapseAll, IconExpandAll } from "./components/ui/Icons";
import { useAnalysisStream, formatProgressLabel, runTargetLabel } from "./hooks/useAnalysisStream";
import { useCodeIntelligence } from "./hooks/useCodeIntelligence";
import { useContextHydration } from "./hooks/useContextHydration";
import { ContextPillsBar } from "./components/explain/ContextPillsBar";
import { useExplainAndChat } from "./hooks/useExplainAndChat";
import { useFileSummaries } from "./hooks/useFileSummaries";
import { useUsagesPanel, type OpenUsagesArgs } from "./hooks/useUsagesPanel";
import {
  computeHiddenLines,
  countFoldedVisibleLines,
  filterVisibleFoldRanges,
} from "./lib/folding";
import type { IdeDefinitionTarget, IdeHoverResponse } from "./types/ideIntel";
import {
  resolveSymbolReviewContext,
  type MicroExplainContext,
} from "./lib/symbolReviewContext";
import {
  isIdeHost,
  onIdeFocusNote,
  onNativeCaretChanged,
  onNativeEditorAction,
  onNativeWalkthroughStep,
  notifyIdeReviewNotes,
  notifyIdeReviewProgress,
  notifyIdeRouteChanged,
  openAbsPathInIdeEditor,
  openInIdeEditor,
  openNativeDiffFile,
  setIdeDiffSurface,
  syncNativeDiffWalkthrough,
  type IdeFocusNote,
} from "./lib/ideBridge";
import { renderInline } from "./lib/markdown";

export { runTargetLabel };

export interface AppProps {
  api?: RevBookApi;
  onNavigateHome?: () => void;
  onNavigateReview?: (reviewId: string, hunkId?: string) => void;
  initialHunkId?: string | null;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable;
}

function hunkIdFromHash(): string | null {
  const match = /^#hunk=(.+)$/.exec(window.location.hash);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function App({
  api: rawApi = revbookApi,
  onNavigateHome,
  onNavigateReview,
  initialHunkId = null,
}: AppProps) {
  const [closedByServer, setClosedByServer] = useState(false);
  const api = useMemo(() => watchNotOpen(rawApi, () => setClosedByServer(true)), [rawApi]);
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [plan, setPlan] = useState<ReviewPlan | null>(null);
  const [reviewedHashes, setReviewedHashes] = useState<Set<string>>(new Set());
  const [notes, setNotes] = useState<ReviewNote[]>([]);
  const [changedNotes, setChangedNotes] = useState<ReviewNote[]>([]);

  const [activeChapterId, setActiveChapterId] = useState<string | null>(null);
  const [activeHunkId, setActiveHunkId] = useState<string | null>(null);
  const [scrollNonce, setScrollNonce] = useState(0);
  const [mapPref, setMapPref] = useState<string | null>(() => readPref("map"));
  const [viewMode, setViewMode] = useState<DiffViewMode>(() => {
    const saved = readPref("view");
    return saved === "split" || saved === "ribbon" || saved === "clean" || saved === "three_way"
      ? saved
      : "unified";
  });
  const [hideReviewed, setHideReviewed] = useState(() => readPref("hideReviewed") === "1");
  const [fileSort, setFileSort] = useState<"review" | "alpha">(() =>
    readPref("fileSort") === "alpha" ? "alpha" : "review"
  );
  const [minimapEnabled, setMinimapEnabled] = useState(() => readPref("minimap") !== "off");
  const [minimapStyle, setMinimapStyle] = useState<MinimapStyle>(() =>
    readPref("minimapStyle") === "code" ? "code" : "ruler"
  );
  const [ribbonFullFile, setRibbonFullFile] = useState(() => readPref("ribbonFullFile") === "on");
  const [markdownPreview, setMarkdownPreview] = useState(
    () => readPref("markdownPreview") === "on"
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(() => readPref("sidebar") !== "closed");
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const raw = Number(readPref("sidebarWidth"));
    return Number.isFinite(raw) && raw >= 220 && raw <= 480 ? raw : 300;
  });
  const sidebarSearchRef = useRef<HTMLInputElement | null>(null);
  const [focusMode, setFocusMode] = useState(false);
  const [focusComplete, setFocusComplete] = useState(false);
  const [noteComposerOpen, setNoteComposerOpen] = useState(false);
  const [notesModalOpen, setNotesModalOpen] = useState(false);
  const [focusedNoteId, setFocusedNoteId] = useState<string | null>(null);
  const [pendingIdeNote, setPendingIdeNote] = useState<IdeFocusNote | null>(null);
  const comparisonRequestIdRef = useRef(0);
  const lastInitialHunkIdRef = useRef<string | null>(initialHunkId ?? null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const { preference: themePref, resolved: resolvedTheme, accent: accentPref, setPreference: setThemePref, setAccent: setAccentPref } = useTheme();
  const walkHighlightCacheRef = useRef<{
    key: string;
    tokens: ReturnType<typeof highlightLinesSync>;
  } | null>(null);
  const [fileFiltersDefaultOpen, setFileFiltersDefaultOpen] = useState(false);
  const [aiDockWidth, setAiDockWidth] = useState<number>(() => {
    const raw = Number(readPref("aiDockWidth") ?? "430");
    return Number.isFinite(raw) ? Math.min(680, Math.max(280, Math.round(raw))) : 430;
  });
  const [manualDockTab, setManualDockTab] = useState<"summary" | "walkthrough" | "usages" | null>(null);
  const [dockPinned, setDockPinned] = useState(false);
  const [dockPinnedTarget, setDockPinnedTarget] = useState<{
    repoId: string;
    filePath: string;
  } | null>(null);
  const prevActiveFileKeyRef = useRef<string | null>(null);
  const prevSessionRef = useRef<SessionResponse | null>(null);
  prevSessionRef.current = session;
  const [refreshDelta, setRefreshDelta] = useState<SessionDeltaSummary | null>(null);
  const [verifyingFixes, setVerifyingFixes] = useState(false);
  const [walkthroughOpen, setWalkthroughOpen] = useState(false);
  const [walkthroughScope, setWalkthroughScope] = useState<"full" | "diff" | "trace">("full");
  const [walkthroughCache, setWalkthroughCache] = useState<Record<string, WalkthroughResponse>>({});
  const [walkthroughLoading, setWalkthroughLoading] = useState(false);
  const [walkthroughError, setWalkthroughError] = useState<string | null>(null);
  const [activeWalkthroughStepId, setActiveWalkthroughStepId] = useState<string | null>(null);
  const [walkCollapsedFolds, setWalkCollapsedFolds] = useState<Set<number>>(() => new Set());
  const fullWalkCodeRef = useRef<HTMLDivElement | null>(null);
  const [diffSurface, setDiffSurface] = useState<"web" | "native">(() =>
    readPref("diffSurface") === "native" ? "native" : "web"
  );
  const [nativeShellTab, setNativeShellTab] = useState<"chapters" | "ai">("chapters");
  const [codebaseMapOpen, setCodebaseMapOpen] = useState(false);
  const [contextHealthOpen, setContextHealthOpen] = useState(false);
  const [blastRadius, setBlastRadius] = useState<BlastRadiusResponse | null>(null);
  const [mapFull, setMapFull] = useState(false);

  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [comparison, setComparison] = useState<{
    review: SessionResponse | null;
    loading: boolean;
    error: string | null;
    currentIsOriginal: boolean;
  } | null>(null);

  const loadSessionRef = useRef<() => Promise<void>>(async () => {});
  const clearSummaryRef = useRef<() => void>(() => {});
  const closeExplainRef = useRef<() => void>(() => {});
  const initialHashRef = useRef<string | null>(initialHunkId ?? hunkIdFromHash());
  const userNavigatedRef = useRef(initialHashRef.current !== null);
  const preFocusSidebarRef = useRef<boolean | null>(null);

  const {
    strategy,
    setStrategy,
    provider,
    setProvider,
    model,
    setModel,
    effort,
    setEffort,
    planInfo,
    excludeGlobsInput,
    setExcludeGlobsInput,
    analysisProgress,
    analysisRunning,
    analysisError,
    setAnalysisError,
    activityLogs,
    activityLogRef,
    workflow,
    workflowExpanded,
    setWorkflowExpanded,
    runTarget,
    stopStream,
    syncAnalysisFromSession,
    handleRerun,
  } = useAnalysisStream({
    api,
    session,
    setPlan,
    loadSession: () => loadSessionRef.current(),
  });

  const [explainDepth, setExplainDepth] = useState<ExplainDepth>(() => {
    try {
      return window.localStorage.getItem("revbook:explainDepth") === "senior"
        ? "senior"
        : "guided";
    } catch {
      return "guided";
    }
  });
  const handleExplainDepthChange = useCallback((next: ExplainDepth) => {
    setExplainDepth(next);
    try {
      window.localStorage.setItem("revbook:explainDepth", next);
    } catch {
      // Ignore storage failures.
    }
  }, []);

  const {
    explainOpen,
    setExplainOpen,
    explainSelection,
    explainMode,
    setExplainMode,
    explainLoading,
    explainError,
    setExplainError,
    explainProgressLogs,
    explainStartedAt,
    explainStreamingText,
    explainProvider,
    setExplainProvider,
    explainModel,
    setExplainModel,
    explainEffort,
    setExplainEffort,
    currentExplainPayload,
    availableExplainModes,
    currentAskTurns,
    askSessionActive,
    syncRuntimeFromSession,
    openExplain,
    syncExplainSelection,
    runExplain,
    closeExplain,
    sendAskMessage,
    stopAskChat,
    clearAskChat,
    abortAll: abortExplainAndChat,
  } = useExplainAndChat({
    api,
    depth: explainDepth,
    onBeforeOpenExplain: () => clearSummaryRef.current(),
  });
  closeExplainRef.current = () => setExplainOpen(false);

  const {
    fileSummaries,
    activeSummaryFile,
    fileSummaryStartedAt,
    handleSummarizeFile,
    regenerateActiveSummary,
    closeSummaryDrawer,
    clearActiveSummary,
  } = useFileSummaries({
    api,
    explainProvider,
    explainModel,
    explainEffort,
    depth: explainDepth,
    onBeforeOpenSummary: () => closeExplainRef.current(),
  });
  clearSummaryRef.current = clearActiveSummary;

  const {
    capabilities: ideCapabilities,
    ideIndexing,
    foldRangesByFile,
    diagnosticsByFile,
    loadFileIntel,
    requestHover: requestIdeHover,
    requestHoverLink: requestIdeHoverLink,
    requestDefinition: requestIdeDefinition,
    requestReferences: requestIdeReferences,
  } = useCodeIntelligence({ api, revision: session?.revision ?? 0 });

  const explainRepoRoot = explainSelection
    ? (session?.ledger.repos.find((repo) => repo.repo_id === explainSelection.repoId)?.root ?? null)
    : null;
  const contextHydration = useContextHydration({
    api,
    selection: explainSelection,
    repoRoot: explainRepoRoot,
    ideCapabilities,
    requestDefinition: requestIdeDefinition,
  });

  const usages = useUsagesPanel({
    api,
    ledgerFiles: session?.ledger.files ?? [],
    ideReferencesSupported: ideCapabilities.references,
    requestIdeReferences,
  });
  const handleOpenUsages = useCallback(
    (args: OpenUsagesArgs) => {
      void usages.openUsages(args);
    },
    [usages.openUsages]
  );

  useEffect(() => {
    if (!api.getBlastRadius || !session) return;
    let cancelled = false;
    api.getBlastRadius().then(
      (res) => {
        if (!cancelled) setBlastRadius(res);
      },
      () => {
        if (!cancelled) setBlastRadius(null);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [api, session?.revision]);

  const openIdeLocation = useCallback(
    (repoRoot: string, relPath: string, line: number, col?: number) => {
      if (isIdeHost()) openInIdeEditor(repoRoot, relPath, line, col);
    },
    []
  );

  const [walkIntelPopover, setWalkIntelPopover] = useState<{
    x: number;
    y: number;
    repoId: string;
    repoRoot: string | null;
    filePath: string;
    line: number;
    column: number;
    word: string;
    lineText: string;
    loading: boolean;
    hover: IdeHoverResponse | null;
    pinned?: boolean;
  } | null>(null);
  const [walkPeekState, setWalkPeekState] = useState<{
    fileKey: string;
    line: number;
    word: string;
    loading: boolean;
    indexing?: boolean;
    targets: IdeDefinitionTarget[];
  } | null>(null);
  const walkHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const walkCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const walkHoverSeqRef = useRef(0);
  const walkPopoverHoveredRef = useRef(false);
  const walkIntelPinnedRef = useRef(false);
  walkIntelPinnedRef.current = Boolean(walkIntelPopover?.pinned);
  const [fnExplainState, setFnExplainState] = useState<{
    open: boolean;
    request: FunctionExplainRequest | null;
    loading: boolean;
    streamingText: string;
    rawText: string | null;
    error: string | null;
  }>({
    open: false,
    request: null,
    loading: false,
    streamingText: "",
    rawText: null,
    error: null,
  });
  const fnExplainAbortRef = useRef<AbortController | null>(null);
  const walkthroughSeqRef = useRef(0);
  const dockResizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      fnExplainAbortRef.current?.abort();
      dockResizeCleanupRef.current?.();
      dockResizeCleanupRef.current = null;
    };
  }, []);

  const handleLoadFileContext = useCallback(
    (
      repoId: string,
      path: string,
      startLine: number,
      endLine: number,
      side?: "old" | "base" | "head" | "head_commit"
    ) =>
      api.getFileContext({
        repo_id: repoId,
        path,
        side: side ?? "head",
        start_line: startLine,
        end_line: endLine,
      }),
    [api]
  );

  const handleLoadFullDiff = useCallback(
    (repoId: string, path: string) =>
      api.getFileContext({ repo_id: repoId, path, full_diff: true }),
    [api]
  );

  const handleLookupCallSites = useMemo(
    () =>
      api.getCallSites
        ? (repoId: string, filePath: string, symbol: string) =>
            api.getCallSites!({ repo_id: repoId, file_path: filePath, symbol })
        : undefined,
    [api]
  );

  useEffect(() => {
    return () => {
      if (walkHoverTimerRef.current) clearTimeout(walkHoverTimerRef.current);
      if (walkCloseTimerRef.current) clearTimeout(walkCloseTimerRef.current);
    };
  }, []);

  const applySession = useCallback(
    (resp: SessionResponse) => {
      setSession(resp);
      setPlan(resp.plan);
      setReviewedHashes(new Set(resp.reviewed_hashes));
      setNotes(resp.notes);
      setChangedNotes(resp.changed_notes);
      syncRuntimeFromSession(resp);
      syncAnalysisFromSession(resp);
    },
    [syncAnalysisFromSession, syncRuntimeFromSession]
  );

  const loadSeqRef = useRef(0);
  const sessionLoadedRef = useRef(false);
  const reloadErrorRef = useRef<string | null>(null);
  const loadSession = useCallback(async (): Promise<SessionResponse | null> => {
    const seq = ++loadSeqRef.current;
    try {
      const resp = await api.getSession();
      if (seq !== loadSeqRef.current) return null;
      applySession(resp);
      sessionLoadedRef.current = true;
      setWorkingTreeChanged(false);
      setLoadError(null);
      setClosedByServer(false);
      setActionError((prev) => (prev === REVIEW_NOT_OPEN ? null : prev));
      const reloadError = reloadErrorRef.current;
      reloadErrorRef.current = null;
      if (reloadError !== null) setActionError((prev) => (prev === reloadError ? null : prev));
      return resp;
    } catch (err) {
      if (seq !== loadSeqRef.current) return null;
      const message = err instanceof Error ? err.message : "Failed to load session";
      // Once the cockpit is up, a failed background reload must not replace it.
      if (sessionLoadedRef.current) {
        reloadErrorRef.current = message;
        setActionError(message);
      } else setLoadError(message);
      return null;
    }
  }, [api, applySession]);
  loadSessionRef.current = async () => {
    await loadSession();
  };

  useEffect(() => {
    void loadSession();
    return () => {
      stopStream();
      abortExplainAndChat();
    };
  }, [loadSession, stopStream, abortExplainAndChat]);

  const [refreshing, setRefreshing] = useState(false);
  const [workingTreeChanged, setWorkingTreeChanged] = useState(false);
  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setActionError(null);
    const prev = prevSessionRef.current;
    try {
      await api.refreshReview();
      const next = await loadSession();
      if (prev && next && prev.review_id === next.review_id) {
        setRefreshDelta(computeSessionDelta(prev, next));
      } else {
        setRefreshDelta(null);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to refresh the review");
    } finally {
      setRefreshing(false);
    }
  }, [api, loadSession]);

  const handleToggleIgnoreWhitespace = useCallback(async () => {
    setRefreshing(true);
    setActionError(null);
    try {
      await api.refreshReview({ ignore_whitespace: !session?.ignore_whitespace });
      await loadSession();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to toggle whitespace filter");
    } finally {
      setRefreshing(false);
    }
  }, [api, loadSession, session?.ignore_whitespace]);

  // Another tab may have refreshed this review, or files changed on disk; check periodically.
  const revisionRef = useRef<number | null>(null);
  revisionRef.current = session?.revision ?? null;
  useEffect(() => {
    const check = async () => {
      if (revisionRef.current === null || document.visibilityState === "hidden") return;
      try {
        if (api.watchReview) {
          const { revision, changed } = await api.watchReview();
          if (revisionRef.current !== null && revision !== revisionRef.current) {
            await loadSession();
          } else if (changed) {
            setWorkingTreeChanged(true);
          }
        } else {
          const { revision } = await api.getRevision();
          if (revisionRef.current !== null && revision !== revisionRef.current) {
            await loadSession();
          }
        }
      } catch {
        // A failed check is retried on the next tick; the session itself reports real errors.
      }
    };
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => void check(), 5_000);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [api, loadSession]);

  const ledgerIndex = useMemo(
    () => buildLedgerIndex(session?.ledger ?? { repos: [], files: [] }),
    [session]
  );

  const { chapters, flatHunkIds, hunkToChapterId } = useMemo(
    () => buildReviewOrder(plan, ledgerIndex),
    [plan, ledgerIndex]
  );

  const hunkContentHashes = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of ledgerIndex.allHunks) map.set(h.id, h.content_hash);
    return map;
  }, [ledgerIndex]);

  const hunkFiles = useMemo(() => {
    const map = new Map<string, { repoId: string; relPath: string }>();
    for (const h of ledgerIndex.allHunks) {
      map.set(h.id, { repoId: h.repo_id, relPath: h.file_path });
    }
    return map;
  }, [ledgerIndex]);

  // Keep the reader's place when the chapter list changes (e.g. the plan arrives mid-read).
  // Layout effect: the selection lands in the same paint as the chapters, never a frame later.
  useLayoutEffect(() => {
    if (chapters.length === 0) return;
    // A reader who has not moved yet starts at chapter 1 rather than wherever hunk 1 landed.
    const wanted = userNavigatedRef.current ? activeHunkId ?? initialHashRef.current : null;
    initialHashRef.current = null;
    const owner = wanted ? hunkToChapterId.get(wanted) : undefined;
    if (wanted && owner) {
      if (owner !== activeChapterId) setActiveChapterId(owner);
      if (wanted !== activeHunkId) {
        setActiveHunkId(wanted);
        setScrollNonce((n) => n + 1);
      }
      return;
    }
    if (activeChapterId && chapters.some((c) => c.id === activeChapterId)) {
      const stillThere = activeHunkId !== null && hunkToChapterId.get(activeHunkId) === activeChapterId;
      if (!activeHunkId || stillThere) return;
    }
    const first = chapters[0];
    setActiveChapterId(first.id);
    setActiveHunkId(first.hunk_ids[0] ?? null);
  }, [chapters, hunkToChapterId, activeChapterId, activeHunkId]);

  useEffect(() => {
    if (!activeHunkId) return;
    const next = `#hunk=${encodeURIComponent(activeHunkId)}`;
    if (window.location.hash !== next) {
      window.history.replaceState(null, "", next);
    }
  }, [activeHunkId]);

  const activeChapter = useMemo(
    () => chapters.find((c) => c.id === activeChapterId) ?? null,
    [chapters, activeChapterId]
  );
  const activeChapterExternalCallers = useMemo(() => {
    if (!blastRadius || !activeChapter) return [];
    const chapterFiles = new Set<string>();
    for (const hid of activeChapter.hunk_ids) {
      const m = ledgerIndex.hunksById.get(hid);
      if (m) chapterFiles.add(`${m.file.repo_id}:${m.file.rel_path}`);
    }
    return blastRadius.groups.filter((g) =>
      chapterFiles.has(`${g.repo_id}:${g.defined_in}`)
    );
  }, [blastRadius, activeChapter, ledgerIndex]);
  const activeFiles = useMemo(() => {
    if (!activeChapter) return [];
    const grouped = groupChapterFiles(activeChapter, ledgerIndex.hunksById);
    return fileSort === "alpha"
      ? [...grouped].sort((a, b) => a.key.localeCompare(b.key))
      : grouped;
  }, [activeChapter, ledgerIndex, fileSort]);
  const nextChapter = useMemo(() => {
    const idx = chapters.findIndex((c) => c.id === activeChapterId);
    return idx >= 0 && idx < chapters.length - 1 ? chapters[idx + 1] : null;
  }, [chapters, activeChapterId]);

  const activeHunkMatch = activeHunkId ? ledgerIndex.hunksById.get(activeHunkId) ?? null : null;
  const activeHunk = activeHunkMatch?.hunk ?? null;
  const activeFile = activeHunkMatch?.file ?? null;

  const totalHunkCount = ledgerIndex.allHunks.length;
  const reviewedHunkCount = useMemo(
    () => ledgerIndex.allHunks.filter((h) => reviewedHashes.has(h.content_hash)).length,
    [ledgerIndex.allHunks, reviewedHashes]
  );

  const focusItems = useMemo(
    () => buildFocusFileList(chapters, ledgerIndex.hunksById, fileSort),
    [chapters, ledgerIndex.hunksById, fileSort]
  );
  const remainingUnreviewedFiles = useMemo(
    () => focusItems.filter((item) => !isFocusFileReviewed(item, reviewedHashes)).length,
    [focusItems, reviewedHashes]
  );
  const activeFileKey = activeFile ? fileKey(activeFile.repo_id, activeFile.rel_path) : null;

  // NR-008: Keep AI Dock synced to the active open file unless explicitly pinned.
  useEffect(() => {
    if (prevActiveFileKeyRef.current === null) {
      prevActiveFileKeyRef.current = activeFileKey;
      return;
    }
    if (prevActiveFileKeyRef.current === activeFileKey) return;
    prevActiveFileKeyRef.current = activeFileKey;
    if (dockPinned || !activeFile) return;
    clearActiveSummary();
    setActiveWalkthroughStepId(null);
    setWalkthroughError(null);
    const activeMatch = activeHunkId ? ledgerIndex.hunksById.get(activeHunkId) : undefined;
    const matchHunk =
      activeMatch &&
      activeMatch.file.repo_id === activeFile.repo_id &&
      activeMatch.file.rel_path === activeFile.rel_path
        ? activeMatch.hunk
        : activeFile.hunks[0] ?? null;
    if (matchHunk) {
      syncExplainSelection({
        repoId: activeFile.repo_id,
        filePath: activeFile.rel_path,
        contentHash: matchHunk.content_hash,
        startLine: matchHunk.new_start,
        endLine: hunkEndLine(matchHunk),
        selectedText: matchHunk.lines.join("\n"),
        chapterSummary: activeChapter?.summary || null,
        symbolName: matchHunk.context_hint ?? null,
      });
    }
  }, [
    activeChapter?.summary,
    activeFile,
    activeFileKey,
    activeHunkId,
    clearActiveSummary,
    dockPinned,
    ledgerIndex.hunksById,
    syncExplainSelection,
  ]);

  // NR-006: Keep right-dock tab synced when Hybrid Usages auto-docks or switches placement.
  const prevUsagesPlacementRef = useRef(usages.placement);
  useEffect(() => {
    if (usages.open && usages.placement === "right" && prevUsagesPlacementRef.current !== "right") {
      setWalkthroughOpen(false);
      setExplainOpen(false);
      closeSummaryDrawer();
      setManualDockTab("usages");
    } else if ((!usages.open || usages.placement !== "right") && manualDockTab === "usages") {
      setManualDockTab(null);
    }
    prevUsagesPlacementRef.current = usages.placement;
  }, [closeSummaryDrawer, manualDockTab, setExplainOpen, usages.open, usages.placement]);
  const focusCurrentIndex = useMemo(() => {
    if (focusItems.length === 0) return -1;
    if (activeHunkId) {
      const byHunk = focusItems.findIndex(
        (item) =>
          item.chapterId === activeChapterId && item.hunks.some((h) => h.id === activeHunkId)
      );
      if (byHunk >= 0) return byHunk;
    }
    if (activeFileKey) {
      const byKey = focusItems.findIndex(
        (item) => item.chapterId === activeChapterId && item.fileKey === activeFileKey
      );
      if (byKey >= 0) return byKey;
    }
    return 0;
  }, [focusItems, activeChapterId, activeHunkId, activeFileKey]);

  const notesByFileKey = useMemo(() => {
    const hashToFile = new Map<string, string>();
    for (const file of session?.ledger.files ?? []) {
      for (const h of file.hunks) hashToFile.set(h.content_hash, fileKey(file.repo_id, file.rel_path));
    }
    const counts = new Map<string, number>();
    for (const note of notes) {
      if (note.resolved || !note.content_hash) continue;
      const key = hashToFile.get(note.content_hash);
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [notes, session]);

  const selectHunk = useCallback(
    (hunkId: string, scroll = true) => {
      userNavigatedRef.current = true;
      setFocusComplete(false);
      setActiveHunkId((prev) => {
        if (prev !== hunkId) setNoteComposerOpen(false);
        return hunkId;
      });
      const chId = hunkToChapterId.get(hunkId);
      if (chId) setActiveChapterId(chId);
      if (scroll) setScrollNonce((n) => n + 1);
    },
    [hunkToChapterId]
  );

  const resolveSymbolContext = useCallback(
    (hover: IdeHoverResponse | null, symbolWord: string) =>
      resolveSymbolReviewContext({
        hover,
        symbolWord,
        ledgerIndex,
        chapters,
        notes,
      }),
    [chapters, ledgerIndex, notes]
  );

  const requestMicroExplain = useCallback(
    async (
      ctx: MicroExplainContext,
      opts: { onDelta: (delta: string) => void; signal: AbortSignal }
    ): Promise<string | null> => {
      const req: ExplainRequest = {
        repo_id: ctx.repoId,
        file_path: ctx.filePath,
        content_hash: ctx.contentHash ?? null,
        start_line: ctx.startLine,
        end_line: ctx.endLine,
        selected_text: ctx.selectedText,
        mode: "ask",
        chapter_summary: ctx.chapterSummary ?? null,
        symbol_name: ctx.symbolName,
        provider: explainProvider || null,
        model: explainModel || null,
        effort: explainEffort || null,
        question: `In 2-3 concise sentences, explain why \`${ctx.symbolName}\` is used or changed right here. Skip headings and code dumps.`,
        depth: explainDepth,
      };
      if (api.explainSelectionStream) {
        const res = await api.explainSelectionStream(req, {
          onDelta: opts.onDelta,
          signal: opts.signal,
        });
        return res.markdown ?? null;
      }
      const res = await api.explainSelection(req);
      return res.markdown ?? null;
    },
    [api, explainDepth, explainEffort, explainModel, explainProvider]
  );

  const openFunctionExplain = useCallback(
    (req: FunctionExplainRequest) => {
      fnExplainAbortRef.current?.abort();
      const controller = new AbortController();
      fnExplainAbortRef.current = controller;
      setFnExplainState({
        open: true,
        request: req,
        loading: true,
        streamingText: "",
        rawText: null,
        error: null,
      });
      const body: ExplainRequest = {
        repo_id: req.repoId,
        file_path: req.filePath,
        content_hash: req.contentHash ?? null,
        start_line: req.startLine,
        end_line: req.endLine,
        selected_text: req.code,
        mode: "ask",
        chapter_summary: req.chapterSummary ?? null,
        symbol_name: req.symbolName,
        provider: explainProvider || null,
        model: explainModel || null,
        effort: explainEffort || null,
        question: buildFunctionExplainPrompt(req),
        depth: explainDepth,
      };
      const run = api.explainSelectionStream
        ? api.explainSelectionStream(body, {
            signal: controller.signal,
            onDelta: (delta) => {
              if (controller.signal.aborted) return;
              setFnExplainState((prev) => ({
                ...prev,
                streamingText: prev.streamingText + delta,
              }));
            },
          })
        : api.explainSelection(body);
      run.then(
        (res) => {
          if (controller.signal.aborted) return;
          setFnExplainState((prev) => ({
            ...prev,
            loading: false,
            rawText: res.markdown ?? prev.streamingText,
          }));
        },
        (err) => {
          if (controller.signal.aborted) return;
          setFnExplainState((prev) => ({
            ...prev,
            loading: false,
            error: err instanceof Error ? err.message : "Failed to explain function",
          }));
        }
      );
    },
    [api, explainDepth, explainEffort, explainModel, explainProvider]
  );

  const openDefinitionTarget = useCallback(
    (target: IdeDefinitionTarget) => {
      if (target.repoRelPath) {
        const matchHunk = ledgerIndex.allHunks.find(
          (h) =>
            h.file_path.replace(/\\/g, "/") === target.repoRelPath!.replace(/\\/g, "/") &&
            h.new_start <= target.line &&
            hunkEndLine(h) >= target.line
        );
        const repo = matchHunk
          ? session?.ledger.repos.find((r) => r.repo_id === matchHunk.repo_id)
          : session?.ledger.repos[0];
        if (repo && !repo.is_readonly_cache && isIdeHost()) {
          openInIdeEditor(repo.root, target.repoRelPath, target.line, target.column);
          return;
        }
        if (matchHunk) {
          selectHunk(matchHunk.id, true);
          return;
        }
      }
      if (target.absPath && isIdeHost()) {
        openAbsPathInIdeEditor(target.absPath, target.line, target.column);
      }
    },
    [ledgerIndex.allHunks, selectHunk, session?.ledger.repos]
  );

  const effectiveDiffSurface: "web" | "native" =
    ideCapabilities.nativeDiffEmbed ? diffSurface : "web";

  // NAT-1/NAT-2: Tell the host IDE when switching between Web Diff and embedded Native Diff.
  useEffect(() => {
    if (!ideCapabilities.nativeDiffEmbed) return;
    setIdeDiffSurface(effectiveDiffSurface);
  }, [effectiveDiffSurface, ideCapabilities.nativeDiffEmbed]);

  useEffect(() => {
    if (!ideCapabilities.nativeDiffEmbed) return;
    return () => {
      setIdeDiffSurface("web");
    };
  }, [ideCapabilities.nativeDiffEmbed]);

  // NAT-3 (Web -> Native): Load and scroll the active file/hunk inside IntelliJ's DiffRequestPanel.
  useEffect(() => {
    if (effectiveDiffSurface !== "native" || !activeFile) return;
    const repo = session?.ledger.repos.find((r) => r.repo_id === activeFile.repo_id);
    if (!repo || repo.is_readonly_cache) return;
    const activeHunk = activeHunkId ? ledgerIndex.hunksById.get(activeHunkId)?.hunk : null;
    const line = activeHunk?.new_start ?? activeFile.hunks[0]?.new_start ?? 1;
    openNativeDiffFile(repo.root, activeFile.rel_path, line, {
      reviewId: session?.review_id,
      repoId: repo.repo_id,
      rangeLabel: repo.range_label,
    });
  }, [activeFile, activeHunkId, effectiveDiffSurface, ledgerIndex.hunksById, session?.ledger.repos, session?.review_id]);

  // NAT-3 (Native -> Web): Sync caret movement from IntelliJ's DiffRequestPanel back to the active hunk.
  useEffect(() => {
    if (effectiveDiffSurface !== "native") return;
    return onNativeCaretChanged(({ relPath, line }) => {
      const norm = relPath.replace(/\\/g, "/");
      const match = ledgerIndex.allHunks.find(
        (h) =>
          h.file_path.replace(/\\/g, "/") === norm &&
          h.new_start <= line &&
          hunkEndLine(h) >= line
      );
      if (match && match.id !== activeHunkId) {
        selectHunk(match.id, false);
      }
    });
  }, [activeHunkId, effectiveDiffSurface, ledgerIndex.allHunks, selectHunk]);

  // NAT-4: Sync active walkthrough gutter badges into the embedded native diff editor.
  const nativeWtTarget = activeSummaryFile
    ? { repoId: activeSummaryFile.repoId, filePath: activeSummaryFile.relPath }
    : activeFile
    ? { repoId: activeFile.repo_id, filePath: activeFile.rel_path }
    : explainSelection
    ? { repoId: explainSelection.repoId, filePath: explainSelection.filePath }
    : null;
  const nativeWtData = nativeWtTarget
    ? walkthroughCache[
        `${nativeWtTarget.repoId}:${nativeWtTarget.filePath}:${walkthroughScope}:${explainDepth}`
      ] ?? null
    : null;

  useEffect(() => {
    if (effectiveDiffSurface !== "native") return;
    const isWtVisible =
      (walkthroughOpen || (manualDockTab === "walkthrough" && !explainOpen && activeSummaryFile === null)) &&
      nativeWtTarget &&
      nativeWtData &&
      nativeWtData.steps.length > 0;
    if (!isWtVisible) {
      syncNativeDiffWalkthrough({
        repoRoot: null,
        relPath: null,
        activeStepId: null,
        steps: [],
      });
      return;
    }
    const repo = session?.ledger.repos.find((r) => r.repo_id === nativeWtTarget.repoId);
    if (!repo || repo.is_readonly_cache) return;
    const activeId =
      activeWalkthroughStepId && nativeWtData.steps.some((s) => s.id === activeWalkthroughStepId)
        ? activeWalkthroughStepId
        : nativeWtData.steps[0]?.id ?? null;
    syncNativeDiffWalkthrough({
      repoRoot: repo.root,
      relPath: nativeWtTarget.filePath,
      activeStepId: activeId,
      steps: nativeWtData.steps.map((s, idx) => ({
        id: s.id,
        index: idx + 1,
        startLine: s.start_line,
        endLine: s.end_line,
        title: s.title,
      })),
    });
  }, [
    activeSummaryFile,
    activeWalkthroughStepId,
    effectiveDiffSurface,
    explainOpen,
    manualDockTab,
    nativeWtData,
    nativeWtTarget,
    session?.ledger.repos,
    walkthroughOpen,
  ]);

  useEffect(() => {
    if (!ideCapabilities.nativeDiffEmbed) return;
    return onNativeWalkthroughStep((stepId) => {
      setActiveWalkthroughStepId(stepId);
      setNativeShellTab("ai");
    });
  }, [ideCapabilities.nativeDiffEmbed]);

  // NAT-5: Handle right-click context actions sent from IntelliJ's native editor/diff.
  useEffect(() => {
    if (!ideCapabilities.nativeDiffEmbed) return;
    return onNativeEditorAction(({ action, absPath, startLine, endLine, selectedText }) => {
      const normAbs = absPath.replace(/\\/g, "/");
      const repo = session?.ledger.repos.find((r) => {
        const root = r.root.replace(/\\/g, "/").replace(/\/+$/, "");
        return normAbs.startsWith(`${root}/`);
      });
      if (!repo) return;
      const root = repo.root.replace(/\\/g, "/").replace(/\/+$/, "");
      const relPath = normAbs.slice(root.length + 1);
      const matchHunk = ledgerIndex.allHunks.find(
        (h) =>
          h.repo_id === repo.repo_id &&
          h.file_path.replace(/\\/g, "/") === relPath &&
          h.new_start <= endLine &&
          hunkEndLine(h) >= startLine
      );
      if (matchHunk) selectHunk(matchHunk.id, false);
      if (action === "explain") {
        setManualDockTab(null);
        setWalkthroughOpen(false);
        openExplain({
          repoId: repo.repo_id,
          filePath: relPath,
          contentHash: matchHunk?.content_hash ?? null,
          startLine,
          endLine,
          selectedText: selectedText || matchHunk?.lines.join("\n") || "",
          chapterSummary: activeChapter?.summary || null,
          symbolName: matchHunk?.context_hint ?? null,
        });
        setNativeShellTab("ai");
      } else if (action === "note") {
        setNativeShellTab("chapters");
        if (matchHunk) setNoteComposerOpen(true);
        else setNotesModalOpen(true);
      } else if (action === "walkthrough") {
        setExplainOpen(false);
        closeSummaryDrawer();
        setWalkthroughOpen(true);
        setManualDockTab("walkthrough");
        setNativeShellTab("ai");
      }
    });
  }, [
    activeChapter?.summary,
    closeSummaryDrawer,
    ideCapabilities.nativeDiffEmbed,
    ledgerIndex.allHunks,
    openExplain,
    selectHunk,
    session?.ledger.repos,
    setExplainOpen,
  ]);

  const selectChapter = useCallback(
    (chapterId: string) => {
      const target = chapters.find((c) => c.id === chapterId);
      if (!target) return;
      userNavigatedRef.current = true;
      setFocusComplete(false);
      setActiveChapterId(chapterId);
      setNoteComposerOpen(false);
      setActiveHunkId(target.hunk_ids[0] ?? null);
    },
    [chapters]
  );

  const navigateToFocusItem = useCallback(
    (item: FocusFileItem, hashes = reviewedHashes) => {
      userNavigatedRef.current = true;
      setFocusComplete(false);
      setActiveChapterId(item.chapterId);
      setNoteComposerOpen(false);
      const target = item.hunks.find((h) => !hashes.has(h.content_hash)) ?? item.hunks[0];
      if (target) setActiveHunkId(target.id);
    },
    [reviewedHashes]
  );

  const startOrContinueFocus = useCallback(() => {
    const nextUnrev = findNextUnreviewedFocusFile(focusItems, -1, reviewedHashes);
    if (!nextUnrev) return;
    if (!focusMode) {
      preFocusSidebarRef.current = sidebarOpen;
      setSidebarOpen(false);
      setMapFull(false);
      setFocusMode(true);
    }
    navigateToFocusItem(nextUnrev, reviewedHashes);
  }, [focusItems, reviewedHashes, focusMode, sidebarOpen, navigateToFocusItem]);

  const pauseFocus = useCallback(() => {
    setFocusMode(false);
    setFocusComplete(false);
    if (preFocusSidebarRef.current !== null) {
      setSidebarOpen(preFocusSidebarRef.current);
      preFocusSidebarRef.current = null;
    }
  }, []);

  const findNextUnreviewed = useCallback(
    (fromId: string | null, reviewed: Set<string>): string | null => {
      const start = fromId ? flatHunkIds.indexOf(fromId) : -1;
      for (let step = 1; step <= flatHunkIds.length; step += 1) {
        const id = flatHunkIds[(start + step) % flatHunkIds.length];
        const hash = hunkContentHashes.get(id);
        if (id !== fromId && hash && !reviewed.has(hash)) return id;
      }
      return null;
    },
    [flatHunkIds, hunkContentHashes]
  );

  const nextUnreviewedInChapter = useCallback(
    (reviewed: Set<string>): string | null => {
      for (const id of activeChapter?.hunk_ids ?? []) {
        const hash = hunkContentHashes.get(id);
        if (hash && !reviewed.has(hash)) return id;
      }
      return null;
    },
    [activeChapter, hunkContentHashes]
  );

  const handleToggleHunkReviewed = useCallback(
    async (contentHash: string, nextReviewed: boolean) => {
      setActionError(null);
      try {
        const res = await api.setHunkStatus(contentHash, nextReviewed);
        const next = new Set(reviewedHashes);
        if (res.reviewed) next.add(res.content_hash);
        else next.delete(res.content_hash);
        setReviewedHashes(next);

        if (focusMode && res.reviewed && focusCurrentIndex >= 0) {
          const cur = focusItems[focusCurrentIndex];
          if (cur && isFocusFileReviewed(cur, next)) {
            const nextUnrev = findNextUnreviewedFocusFile(focusItems, focusCurrentIndex, next, true);
            if (nextUnrev) {
              navigateToFocusItem(nextUnrev, next);
            } else {
              setFocusComplete(true);
            }
            return true;
          }
        }

        if (
          hideReviewed &&
          res.reviewed &&
          activeHunkId &&
          hunkContentHashes.get(activeHunkId) === res.content_hash
        ) {
          setActiveHunkId(nextUnreviewedInChapter(next));
        }
        return true;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Failed to update hunk status");
        return false;
      }
    },
    [
      api,
      focusMode,
      focusCurrentIndex,
      focusItems,
      navigateToFocusItem,
      hideReviewed,
      activeHunkId,
      hunkContentHashes,
      nextUnreviewedInChapter,
      reviewedHashes,
    ]
  );

  const handleToggleFileReviewed = useCallback(
    async (hunks: HunkEntry[], reviewed: boolean): Promise<Set<string> | null> => {
      setActionError(null);
      const targets = hunks.filter((h) => reviewedHashes.has(h.content_hash) !== reviewed);
      const results = await Promise.allSettled(
        targets.map((h) => api.setHunkStatus(h.content_hash, reviewed))
      );
      const next = new Set(reviewedHashes);
      results.forEach((r) => {
        if (r.status !== "fulfilled") return;
        if (r.value.reviewed) next.add(r.value.content_hash);
        else next.delete(r.value.content_hash);
      });
      setReviewedHashes(next);
      if (hideReviewed && reviewed && activeHunkId) {
        const activeHash = hunkContentHashes.get(activeHunkId);
        if (activeHash && next.has(activeHash)) {
          setActiveHunkId(nextUnreviewedInChapter(next));
        }
      }
      const failed = results.find((r) => r.status === "rejected");
      if (failed && failed.status === "rejected") {
        setActionError(
          failed.reason instanceof Error ? failed.reason.message : "Failed to update some hunks"
        );
        return null;
      }
      return next;
    },
    [api, reviewedHashes, hideReviewed, activeHunkId, hunkContentHashes, nextUnreviewedInChapter]
  );

  const handleApproveFocusFile = useCallback(
    async (item: FocusFileItem) => {
      const currentlyReviewed = isFocusFileReviewed(item, reviewedHashes);
      const nextHashes = await handleToggleFileReviewed(item.hunks, !currentlyReviewed);
      if (!currentlyReviewed && nextHashes) {
        const curIdx = focusItems.findIndex(
          (f) => f.chapterId === item.chapterId && f.fileKey === item.fileKey
        );
        const nextUnrev = findNextUnreviewedFocusFile(focusItems, curIdx, nextHashes, true);
        if (nextUnrev) {
          navigateToFocusItem(nextUnrev, nextHashes);
        } else {
          setFocusComplete(true);
        }
      }
    },
    [handleToggleFileReviewed, reviewedHashes, focusItems, navigateToFocusItem]
  );

  const handleToggleChapterReviewed = useCallback(
    async (chapterId: string, reviewed: boolean) => {
      setActionError(null);
      try {
        await api.setChapterReviewed(chapterId, reviewed);
        const target = chapters.find((c) => c.id === chapterId);
        if (!target) return;
        const next = new Set(reviewedHashes);
        for (const hId of target.hunk_ids) {
          const hash = hunkContentHashes.get(hId);
          if (!hash) continue;
          if (reviewed) next.add(hash);
          else next.delete(hash);
        }
        setReviewedHashes(next);
        if (hideReviewed && reviewed && chapterId === activeChapterId) {
          setActiveHunkId(null);
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Failed to mark chapter reviewed");
      }
    },
    [api, chapters, hunkContentHashes, reviewedHashes, hideReviewed, activeChapterId]
  );

  const handleResetProgress = useCallback(async () => {
    setActionError(null);
    if (api.resetReviewedProgress) {
      await api.resetReviewedProgress();
    }
    const empty = new Set<string>();
    setReviewedHashes(empty);
    setFocusComplete(false);
    if (focusMode && focusItems.length > 0) {
      navigateToFocusItem(focusItems[0], empty);
    }
  }, [api, focusMode, focusItems, navigateToFocusItem]);

  const handleCloseAndDelete = useCallback(async () => {
    const id = session?.review_id;
    if (!id) return;
    if (id !== "demo") {
      await startApi.deleteRecent(id);
    }
    if (ideCapabilities.nativeDiffEmbed) setIdeDiffSurface("web");
    if (onNavigateHome) onNavigateHome();
    else window.location.assign("/");
  }, [session?.review_id, ideCapabilities.nativeDiffEmbed, onNavigateHome]);

  const runLabel = (verb: string) =>
    runTarget === null
      ? "No AI provider found"
      : strategy === "none"
      ? `${verb} offline grouping`
      : `${verb} with ${runTarget}`;
  const runVerb = (again: boolean) => runLabel(again ? "Re-run" : "Run");

  const hasEdges = (plan?.edges.length ?? 0) > 0;
  const mapCompact = mapPref === null ? !hasEdges : mapPref === "compact";
  const toggleMap = useCallback(() => {
    const next = mapCompact ? "open" : "compact";
    setMapPref(next);
    writePref("map", next);
  }, [mapCompact]);

  const toggleViewMode = useCallback(() => {
    setViewMode((prev) => {
      const next = prev === "unified" ? "split" : "unified";
      writePref("view", next);
      return next;
    });
  }, []);

  const toggleHideReviewed = useCallback(() => {
    const next = !hideReviewed;
    writePref("hideReviewed", next ? "1" : "0");
    setHideReviewed(next);
    if (next && activeHunkId) {
      const activeHash = hunkContentHashes.get(activeHunkId);
      if (activeHash && reviewedHashes.has(activeHash)) {
        setActiveHunkId(nextUnreviewedInChapter(reviewedHashes));
      }
    }
  }, [hideReviewed, activeHunkId, hunkContentHashes, reviewedHashes, nextUnreviewedInChapter]);

  const handleFileSortChange = useCallback((nextSort: "review" | "alpha") => {
    setFileSort(nextSort);
    writePref("fileSort", nextSort);
  }, []);

  const toggleSidebar = useCallback(() => {
    setSidebarOpen((prev) => {
      const next = !prev;
      writePref("sidebar", next ? "open" : "closed");
      return next;
    });
  }, []);

  // The listener reads the latest handler through a ref, so a key pressed right after a state
  // change never runs against stale navigation state.
  const onKeyDownRef = useRef<(event: KeyboardEvent) => void>(() => {});
  onKeyDownRef.current = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
      event.preventDefault();
      setCommandPaletteOpen((prev) => !prev);
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Escape") {
      if (commandPaletteOpen) {
        setCommandPaletteOpen(false);
        return;
      }
      if (
        helpOpen ||
        notesModalOpen ||
        comparison !== null ||
        codebaseMapOpen ||
        contextHealthOpen ||
        fnExplainState.open
      ) {
        return; // dialogs handle their own Escape
      }
      if (settingsOpen) setSettingsOpen(false);
      else if (noteComposerOpen) setNoteComposerOpen(false);
      else if (walkthroughOpen) setWalkthroughOpen(false);
      else if (activeSummaryFile) closeSummaryDrawer();
      else if (explainOpen) closeExplain();
      else if (manualDockTab === "usages") {
        usages.closeUsages();
        setManualDockTab(null);
      } else if (manualDockTab !== null) setManualDockTab(null);
      return;
    }
    if (
      isEditableElement(event.target) ||
      commandPaletteOpen ||
      helpOpen ||
      notesModalOpen ||
      comparison !== null ||
      settingsOpen ||
      codebaseMapOpen ||
      contextHealthOpen ||
      fnExplainState.open
    ) {
      return;
    }

    const step = (delta: number) => {
      if (flatHunkIds.length === 0) return;
      event.preventDefault();
      const idx = activeHunkId ? flatHunkIds.indexOf(activeHunkId) : -1;
      const nextIdx = Math.min(flatHunkIds.length - 1, Math.max(0, idx + delta));
      selectHunk(flatHunkIds[nextIdx]);
    };
    const stepChapter = (delta: number) => {
      if (chapters.length === 0) return;
      event.preventDefault();
      const idx = chapters.findIndex((c) => c.id === activeChapterId);
      const nextIdx = Math.min(chapters.length - 1, Math.max(0, idx + delta));
      selectChapter(chapters[nextIdx].id);
    };

    switch (event.key) {
      case "j":
        step(1);
        break;
      case "k":
        step(-1);
        break;
      case "]":
        stepChapter(1);
        break;
      case "[":
        stepChapter(-1);
        break;
      case "r": {
        const currentFocus = focusMode ? focusItems[focusCurrentIndex] : undefined;
        if (currentFocus) {
          event.preventDefault();
          void handleApproveFocusFile(currentFocus);
          break;
        }
        if (!activeHunk) return;
        event.preventDefault();
        const wasReviewed = reviewedHashes.has(activeHunk.content_hash);
        void handleToggleHunkReviewed(activeHunk.content_hash, !wasReviewed).then((ok) => {
          if (!ok || wasReviewed) return;
          const after = new Set(reviewedHashes);
          after.add(activeHunk.content_hash);
          const next = findNextUnreviewed(activeHunk.id, after);
          if (next) selectHunk(next);
        });
        break;
      }
      case "u": {
        event.preventDefault();
        const next = findNextUnreviewed(activeHunkId, reviewedHashes);
        if (next) selectHunk(next);
        break;
      }
      case "n":
        if (!activeHunk) return;
        event.preventDefault();
        setNoteComposerOpen((prev) => !prev);
        setScrollNonce((n) => n + 1);
        break;
      case "e": {
        if (!activeHunk || !activeFile || activeFile.is_sensitive) return;
        event.preventDefault();
        const selectedText = window.getSelection()?.toString().trim() || activeHunk.lines.join("\n");
        openExplain({
          repoId: activeFile.repo_id,
          filePath: activeFile.rel_path,
          contentHash: activeHunk.content_hash,
          startLine: activeHunk.new_start,
          endLine: hunkEndLine(activeHunk),
          selectedText,
          chapterSummary: activeChapter?.summary || null,
          symbolName: activeHunk.context_hint ?? null,
        });
        break;
      }
      case "m":
        event.preventDefault();
        if (mapFull) setMapFull(false);
        else toggleMap();
        break;
      case "M":
        event.preventDefault();
        setMapFull((prev) => !prev);
        break;
      case "s":
        event.preventDefault();
        toggleViewMode();
        break;
      case "b":
        event.preventDefault();
        toggleSidebar();
        break;
      case "h":
        event.preventDefault();
        toggleHideReviewed();
        break;
      case "1":
        event.preventDefault();
        setViewMode("unified");
        writePref("view", "unified");
        break;
      case "2":
        event.preventDefault();
        setViewMode("split");
        writePref("view", "split");
        break;
      case "3":
        event.preventDefault();
        setViewMode("ribbon");
        writePref("view", "ribbon");
        break;
      case "4":
        event.preventDefault();
        setViewMode("clean");
        writePref("view", "clean");
        break;
      case "5":
        event.preventDefault();
        setViewMode("three_way");
        writePref("view", "three_way");
        break;
      case "?":
        event.preventDefault();
        setHelpOpen(true);
        break;
      default:
    }
  };

  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKeyDownRef.current(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  const sessionReviewId = session?.review_id ?? null;
  const sessionTitle = session?.title ?? null;
  useEffect(() => {
    if (!isIdeHost() || !sessionReviewId) return;
    notifyIdeReviewProgress(reviewedHunkCount, totalHunkCount, sessionReviewId);
  }, [reviewedHunkCount, totalHunkCount, sessionReviewId]);

  useEffect(() => {
    if (!isIdeHost() || !sessionReviewId || !sessionTitle) return;
    notifyIdeRouteChanged(`/r/${encodeURIComponent(sessionReviewId)}`, sessionReviewId, sessionTitle);
  }, [sessionReviewId, sessionTitle]);

  useEffect(() => {
    if (!initialHunkId || initialHunkId === lastInitialHunkIdRef.current) return;
    lastInitialHunkIdRef.current = initialHunkId;
    if (ledgerIndex.allHunks.some((h) => h.id === initialHunkId)) {
      selectHunk(initialHunkId);
    }
  }, [initialHunkId, ledgerIndex.allHunks, selectHunk]);

  useEffect(
    () =>
      onIdeFocusNote((note) => {
        if (sessionReviewId && note.reviewId !== sessionReviewId) return false;
        setPendingIdeNote(note);
        return true;
      }),
    [sessionReviewId]
  );

  useEffect(() => {
    if (!pendingIdeNote || pendingIdeNote.reviewId !== session?.review_id) return;
    setFocusedNoteId(pendingIdeNote.noteId);
    setNotesModalOpen(true);
    const hunk = ledgerIndex.allHunks.find(
      (item) =>
        (pendingIdeNote.contentHash && item.content_hash === pendingIdeNote.contentHash) ||
        (pendingIdeNote.hunkId && item.id === pendingIdeNote.hunkId)
    );
    if (hunk) selectHunk(hunk.id);
    setPendingIdeNote(null);
  }, [pendingIdeNote, session?.review_id, ledgerIndex.allHunks, selectHunk]);

  useEffect(() => {
    if (!isIdeHost() || !session) return;
    const changedIds = new Set(changedNotes.map((note) => note.id));
    const uniqueNotes = new Map([...notes, ...changedNotes].map((note) => [note.id, note]));
    const markers = [...uniqueNotes.values()].flatMap((note) => {
      if (note.resolved || !note.file_path || !note.line_start) return [];
      const repo =
        session.ledger.repos.find((item) => item.repo_id === note.repo_id) ??
        (session.ledger.repos.length === 1 ? session.ledger.repos[0] : null);
      if (!repo) return [];
      return [{
        noteId: note.id,
        hunkId: note.hunk_id,
        contentHash: note.content_hash,
        repoRoot: repo.root,
        relPath: note.file_path,
        lineStart: note.line_start,
        lineEnd: note.line_end,
        body: note.body,
        severity: note.severity,
        changed: changedIds.has(note.id),
      }];
    });
    notifyIdeReviewNotes(session.review_id, markers);
  }, [session, notes, changedNotes]);

  const updateNoteEverywhere = (updated: ReviewNote) => {
    setNotes((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
    setChangedNotes((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
    setSession((prev) =>
      prev
        ? {
            ...prev,
            notes: prev.notes.map((note) => (note.id === updated.id ? updated : note)),
            changed_notes: prev.changed_notes.map((note) => (note.id === updated.id ? updated : note)),
          }
        : prev
    );
  };
  const toggleNoteResolved = async (noteId: string, resolved: boolean) => {
    updateNoteEverywhere(await api.updateNote(noteId, { resolved }));
  };
  const deleteNote = async (noteId: string) => {
    await api.deleteNote(noteId);
    setNotes((prev) => prev.filter((n) => n.id !== noteId));
    setChangedNotes((prev) => prev.filter((n) => n.id !== noteId));
    setSession((prev) =>
      prev
        ? {
            ...prev,
            notes: prev.notes.filter((n) => n.id !== noteId),
            changed_notes: prev.changed_notes.filter((n) => n.id !== noteId),
          }
        : prev
    );
  };
  const startVerificationVersion = async (fingerprint: string) => {
    const { review_id } = await api.startVerificationVersion(fingerprint);
    setNotesModalOpen(false);
    if (onNavigateReview) onNavigateReview(review_id);
    else window.location.assign(`/r/${encodeURIComponent(review_id)}`);
  };

  const handleQuickStartVerification = useCallback(async () => {
    setVerifyingFixes(true);
    setActionError(null);
    try {
      const preview = await api.previewVerificationVersion();
      await startVerificationVersion(preview.preview.fingerprint);
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to start verification version"
      );
    } finally {
      setVerifyingFixes(false);
    }
  }, [api, onNavigateReview]);

  const closeComparison = () => {
    comparisonRequestIdRef.current += 1;
    setComparison(null);
  };

  const compareVersion = async (reviewId: string) => {
    const requestId = ++comparisonRequestIdRef.current;
    setComparison({ review: null, loading: true, error: null, currentIsOriginal: false });
    try {
      const review = await fetchReviewSession(reviewId);
      if (requestId !== comparisonRequestIdRef.current) return;
      const currentIsOriginal = review.verification_parent?.review_id === session?.review_id;
      const targetIsOriginal = session?.verification_parent?.review_id === review.review_id;
      if (!currentIsOriginal && !targetIsOriginal) {
        throw new Error("This review version is no longer linked to the current review.");
      }
      setComparison({ review, loading: false, error: null, currentIsOriginal });
    } catch (error) {
      if (requestId !== comparisonRequestIdRef.current) return;
      setComparison({
        review: null,
        loading: false,
        error: error instanceof Error ? error.message : String(error),
        currentIsOriginal: false,
      });
    }
  };

  const setComparisonNoteResolved = async (noteId: string, resolved: boolean) => {
    if (!comparison?.review) throw new Error("The related review is no longer available.");
    const currentIsOriginal = comparison.currentIsOriginal;
    const verificationId = currentIsOriginal
      ? comparison.review.review_id
      : session?.review_id;
    if (!verificationId) throw new Error("The verification review is no longer available.");
    const targetApi = session?.review_id === verificationId ? api : createRevBookApi(verificationId);
    const updated = await targetApi.updateNote(noteId, { resolved });
    if (session?.review_id === verificationId) updateNoteEverywhere(updated);
    if (currentIsOriginal) {
      const related = await fetchReviewSession(verificationId);
      setComparison((prev) =>
        prev?.review && prev.currentIsOriginal && prev.review.review_id === related.review_id
          ? { ...prev, review: related }
          : prev
      );
    }
  };

  const openComparisonHunk = (reviewId: string, hunkId: string) => {
    closeComparison();
    if (session?.review_id === reviewId) {
      selectHunk(hunkId);
      return;
    }
    if (onNavigateReview) onNavigateReview(reviewId, hunkId);
    else {
      window.location.assign(
        `/r/${encodeURIComponent(reviewId)}#hunk=${encodeURIComponent(hunkId)}`
      );
    }
  };

  const openVerificationHunk = (hunkId: string) => {
    if (!comparison?.review) return;
    const verificationId = comparison.currentIsOriginal
      ? comparison.review.review_id
      : session?.review_id;
    if (verificationId) openComparisonHunk(verificationId, hunkId);
  };

  const openOriginalHunk = (hunkId: string) => {
    if (!comparison?.review) return;
    const originalId = comparison.currentIsOriginal
      ? session?.review_id
      : comparison.review.review_id;
    if (originalId) openComparisonHunk(originalId, hunkId);
  };

  const activeWalkFilePath =
    walkthroughOpen && walkthroughScope === "full"
      ? activeSummaryFile?.relPath ?? activeFile?.rel_path ?? null
      : null;

  const { highlighter: walkHighlighter, tick: walkShikiTick } = useShikiHighlight(
    activeWalkFilePath
  );

  const commandPaletteItems = useMemo<CommandPaletteItem[]>(() => {
    if (!commandPaletteOpen || !session) return [];
    const items: CommandPaletteItem[] = [
      {
        id: "act-digest",
        group: "Actions",
        label: "Copy PR Review Digest",
        detail: "Paste-ready Markdown summary",
        onSelect: () => {
          const md = buildPrReviewDigest({
            title: session.title,
            plan,
            ledger: session.ledger,
            reviewedHashes,
            notes,
          });
          void copyTextToClipboard(md);
          setNotesModalOpen(true);
        },
      },
      {
        id: "act-focus",
        group: "Actions",
        label: focusMode ? "Exit Focus Mode" : "Enter Focus Mode",
        onSelect: () => {
          if (focusMode) {
            setFocusMode(false);
          } else {
            setFocusMode(true);
            setFocusComplete(false);
          }
        },
      },
      {
        id: "act-map",
        group: "Actions",
        label: "Toggle System Map",
        shortcut: "m",
        onSelect: () => {
          if (mapFull) setMapFull(false);
          else toggleMap();
        },
      },
      {
        id: "act-dock",
        group: "Actions",
        label: "Toggle AI Dock",
        onSelect: () => {
          const isOpen =
            explainOpen || activeSummaryFile !== null || walkthroughOpen || manualDockTab !== null;
          if (isOpen) {
            setManualDockTab(null);
            setWalkthroughOpen(false);
            closeSummaryDrawer();
            closeExplain();
          } else {
            setExplainOpen(false);
            closeSummaryDrawer();
            setWalkthroughOpen(false);
            setManualDockTab("summary");
          }
        },
      },
      {
        id: "act-notes",
        group: "Actions",
        label: "Open Review Notes & Export",
        shortcut: "N",
        onSelect: () => setNotesModalOpen(true),
      },
      {
        id: "act-settings",
        group: "Actions",
        label: "Settings & Built-in Prompts",
        onSelect: () => setSettingsOpen(true),
      },
      {
        id: "act-help",
        group: "Actions",
        label: "Keyboard Shortcuts",
        shortcut: "?",
        onSelect: () => setHelpOpen(true),
      },
      {
        id: "act-reset-progress",
        group: "Actions",
        label: "Reset review progress",
        onSelect: () => {
          if (reviewedHashes.size > 0) void handleResetProgress();
        },
      },
      {
        id: "act-home",
        group: "Actions",
        label: "Back to Start Screen",
        onSelect: () => {
          if (onNavigateHome) onNavigateHome();
          else window.location.assign("/");
        },
      },
    ];
    if (api.getRepoMap) {
      items.push({
        id: "act-codebase-map",
        group: "Actions",
        label: "Open Living Codebase Map",
        onSelect: () => setCodebaseMapOpen(true),
      });
    }
    if (api.getContextHealth) {
      items.push({
        id: "act-context-health",
        group: "Actions",
        label: "Open Context Health",
        onSelect: () => setContextHealthOpen(true),
      });
    }

    const diffModes: Array<{ mode: DiffViewMode; label: string }> = [
      { mode: "unified", label: "Unified diff" },
      { mode: "split", label: "Split diff" },
      { mode: "ribbon", label: "Ribbon diff" },
      { mode: "clean", label: "Clean final code" },
      { mode: "three_way", label: "3-way diff" },
    ];
    for (const dm of diffModes) {
      items.push({
        id: `mode-${dm.mode}`,
        group: "Diff Mode",
        label: dm.label,
        active: viewMode === dm.mode,
        onSelect: () => {
          setViewMode(dm.mode);
          writePref("view", dm.mode);
        },
      });
    }

    for (const ch of chapters) {
      items.push({
        id: `ch-${ch.id}`,
        group: "Chapters",
        label: ch.title,
        detail: `${ch.risk} risk`,
        active: activeChapterId === ch.id,
        onSelect: () => selectChapter(ch.id),
      });
    }

    for (const file of session.ledger.files) {
      const firstHunk = file.hunks[0];
      if (!firstHunk) continue;
      items.push({
        id: `file-${file.repo_id}-${file.rel_path}`,
        group: "Files",
        label: file.rel_path,
        detail: `+${file.added_lines} -${file.removed_lines}`,
        onSelect: () => selectHunk(firstHunk.id),
      });
    }

    for (const pref of ["auto", "light", "dark"] as const) {
      items.push({
        id: `theme-${pref}`,
        group: "Theme",
        label: pref === "auto" ? "Theme: Auto (system/IDE)" : `Theme: ${pref[0].toUpperCase()}${pref.slice(1)}`,
        active: themePref === pref,
        onSelect: () => setThemePref(pref),
      });
    }

    for (const opt of ACCENT_OPTIONS) {
      items.push({
        id: `accent-${opt.id}`,
        group: "Accent",
        label: `Accent: ${opt.label}`,
        active: accentPref === opt.id,
        onSelect: () => setAccentPref(opt.id),
      });
    }

    return items;
  }, [
    accentPref,
    activeChapterId,
    activeSummaryFile,
    api.getContextHealth,
    api.getRepoMap,
    chapters,
    closeExplain,
    closeSummaryDrawer,
    commandPaletteOpen,
    explainOpen,
    focusMode,
    handleResetProgress,
    manualDockTab,
    mapFull,
    notes,
    onNavigateHome,
    plan,
    reviewedHashes,
    selectChapter,
    selectHunk,
    session,
    setAccentPref,
    setThemePref,
    themePref,
    toggleMap,
    viewMode,
    walkthroughOpen,
  ]);

  if (loadError) {
    return (
      <main className="flex h-screen items-center justify-center bg-slate-50 p-6 text-slate-900">
        <div className="max-w-md rounded-lg border border-rose-200 bg-white p-5 text-sm shadow-xs">
          <div className="font-semibold text-rose-800">Unable to load revbook session</div>
          <p className="mt-1 text-xs text-rose-700">{loadError}</p>
          <p className="mt-3 text-xs text-slate-600">
            If revbook was restarted, open the new link it printed — each run has its own access token.
            If a repository or spec file was moved, start the review again from its new location.
          </p>
        </div>
      </main>
    );
  }

  if (!session) {
    return (
      <main className="flex h-screen items-center justify-center bg-slate-50 text-sm text-slate-600">
        Loading revbook…
      </main>
    );
  }

  const progressPct = totalHunkCount > 0 ? Math.round((reviewedHunkCount / totalHunkCount) * 100) : 100;
  const unresolvedChangedNotes = changedNotes.filter((n) => !n.resolved);
  const unresolvedIds = new Set<string>();
  for (const n of notes) if (!n.resolved) unresolvedIds.add(n.id);
  for (const n of unresolvedChangedNotes) unresolvedIds.add(n.id);
  const unresolvedCount = unresolvedIds.size;
  const progressText = formatProgressLabel(analysisProgress);
  const multiRepo = session.ledger.repos.length > 1;
  const foldedFiles = plan?.coverage_stats.folded_noise_files ?? 0;
  const analysisChip = analysisRunning
    ? "Analyzing…"
    : analysisError
    ? "Analysis failed"
    : planInfo
    ? planInfo.strategy === "none"
      ? "Offline grouping"
      : `${planInfo.strategy}${planInfo.provider && planInfo.provider !== "none" ? ` · ${planInfo.provider}` : ""}`
    : "No analysis";
  const hasFeatureChapters = plan?.chapters.some((c) => c.kind === "feature") ?? false;
  const allDone = totalHunkCount > 0 && reviewedHunkCount === totalHunkCount;
  const hasSystemMap = Boolean(!focusMode && plan && hasFeatureChapters);
  const systemMapOpen = Boolean(hasSystemMap && (!mapCompact || mapFull));

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-slate-50 text-slate-900">
      {!(focusMode && effectiveDiffSurface === "web") && (
      <CockpitHeader
        title={session.title}
        repos={session.ledger.repos}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={toggleSidebar}
        hasSystemMap={hasSystemMap}
        systemMapOpen={systemMapOpen}
        onToggleSystemMap={() => {
          if (mapFull) setMapFull(false);
          else toggleMap();
        }}
        reviewedHunkCount={reviewedHunkCount}
        totalHunkCount={totalHunkCount}
        foldedFiles={foldedFiles}
        progressPct={progressPct}
        allDone={allDone}
        onResetProgress={api.resetReviewedProgress ? handleResetProgress : undefined}
        viewMode={viewMode}
        onSelectViewMode={(mode) => {
          setViewMode(mode);
          writePref("view", mode);
        }}
        diffSurface={effectiveDiffSurface}
        hasActiveFilterOrPreview={hideReviewed || markdownPreview || Boolean(session.ignore_whitespace)}
        hideReviewed={hideReviewed}
        onClearHideReviewed={toggleHideReviewed}
        ignoreWhitespace={Boolean(session.ignore_whitespace)}
        onClearIgnoreWhitespace={() => void handleToggleIgnoreWhitespace()}
        markdownPreview={markdownPreview}
        onClearMarkdownPreview={() => {
          setMarkdownPreview(false);
          writePref("markdownPreview", "off");
        }}
        analysisRunning={analysisRunning}
        analysisError={analysisError}
        analysisChip={analysisChip}
        refreshing={refreshing}
        onRefresh={() => void handleRefresh()}
        unresolvedCount={unresolvedCount}
        onOpenNotes={() => setNotesModalOpen(true)}
        fileFilterCountLabel={(() => {
          const allFiles = session?.ledger.files ?? [];
          if (allFiles.length === 0) return undefined;
          const activeExcludes = session?.exclude_globs ?? [];
          const repoIds = new Set(allFiles.map((f) => f.repo_id));
          const inc = allFiles.filter(
            (f) =>
              !matchesLocalExclude(
                {
                  repo_id: f.repo_id,
                  repo_name: f.repo_id,
                  rel_path: f.rel_path,
                  noise: f.noise,
                  role: f.role,
                  is_sensitive: f.is_sensitive,
                  added: f.added_lines,
                  removed: f.removed_lines,
                  excluded: false,
                },
                activeExcludes,
                repoIds
              )
          ).length;
          return `${inc}/${allFiles.length}`;
        })()}
        onOpenFileFilters={() => {
          setFileFiltersDefaultOpen(true);
          setSettingsOpen(true);
        }}
        aiDockOpen={explainOpen || activeSummaryFile !== null || walkthroughOpen || manualDockTab !== null}
        onToggleAiDock={() => {
          const isOpen = explainOpen || activeSummaryFile !== null || walkthroughOpen || manualDockTab !== null;
          if (isOpen) {
            setManualDockTab(null);
            setWalkthroughOpen(false);
            closeSummaryDrawer();
            closeExplain();
            return;
          }
          // Manual open only — NEVER auto-starts Summary or Walkthrough AI calls.
          setExplainOpen(false);
          closeSummaryDrawer();
          setWalkthroughOpen(false);
          setManualDockTab("summary");
        }}
        onOpenCommandPalette={() => setCommandPaletteOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        focusMode={focusMode}
        remainingUnreviewedFiles={remainingUnreviewedFiles}
        hasStartedReview={reviewedHunkCount > 0}
        onStartOrContinueFocus={startOrContinueFocus}
        onPauseFocus={pauseFocus}
        onNavigateHome={
          onNavigateHome
            ? () => {
                if (ideCapabilities.nativeDiffEmbed) setIdeDiffSurface("web");
                onNavigateHome();
              }
            : undefined
        }
        currentReviewId={session.review_id}
        verificationParent={session.verification_parent}
        verificationVersions={session.verification_versions}
        onNavigateReview={onNavigateReview}
        onCompareVersion={(reviewId) => void compareVersion(reviewId)}
      />
      )}

      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsDrawer
            open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        minimapEnabled={minimapEnabled}
        minimapStyle={minimapStyle}
        ribbonFullFile={ribbonFullFile}
        onChangeViewSettings={(next: ViewSettings) => {
          setMinimapEnabled(next.minimapEnabled);
          setMinimapStyle(next.minimapStyle);
          setRibbonFullFile(next.ribbonFullFile);
          writePref("minimap", next.minimapEnabled ? "on" : "off");
          writePref("minimapStyle", next.minimapStyle);
          writePref("ribbonFullFile", next.ribbonFullFile ? "on" : "off");
        }}
        nativeDiffAvailable={ideCapabilities.nativeDiffEmbed}
        diffSurface={effectiveDiffSurface}
        onChangeDiffSurface={(nextMode) => {
          setDiffSurface(nextMode);
          writePref("diffSurface", nextMode);
          if (nextMode === "native") {
            setNativeShellTab(
              explainOpen || activeSummaryFile !== null || walkthroughOpen || manualDockTab !== null
                ? "ai"
                : "chapters"
            );
          }
          setSettingsOpen(false);
        }}
        hideReviewed={hideReviewed}
        onToggleHideReviewed={toggleHideReviewed}
        ignoreWhitespace={Boolean(session.ignore_whitespace)}
        onToggleIgnoreWhitespace={() => void handleToggleIgnoreWhitespace()}
        markdownPreview={markdownPreview}
        onToggleMarkdownPreview={() => {
          setMarkdownPreview((prev) => {
            const next = !prev;
            writePref("markdownPreview", next ? "on" : "off");
            return next;
          });
        }}
        runtimeProvider={explainProvider}
        onRuntimeProviderChange={(next) => {
          setExplainProvider(next);
          if (provider !== "none") setProvider(next);
        }}
        runtimeModel={explainModel}
        onRuntimeModelChange={(next) => {
          setExplainModel(next);
          setModel(next);
        }}
        runtimeEffort={explainEffort}
        onRuntimeEffortChange={(next) => {
          const val = next ?? "";
          setExplainEffort(val);
          setEffort(val);
        }}
        fetchModels={api.getProviderModels}
        activityLogRef={activityLogRef}
        strategy={strategy}
        onStrategyChange={setStrategy}
        provider={provider}
        onProviderChange={(next) => {
          setProvider(next);
          if (next !== "none") setExplainProvider(next);
        }}
        model={model}
        onModelChange={(next) => {
          setModel(next);
          setExplainModel(next);
        }}
        effort={effort}
        onEffortChange={(next) => {
          const val = next ?? "";
          setEffort(val);
          setExplainEffort(val);
        }}
        excludeGlobsInput={excludeGlobsInput}
        onExcludeGlobsInputChange={setExcludeGlobsInput}
        ledgerFiles={session?.ledger.files ?? []}
        multiRepo={multiRepo}
        appliedExcludeGlobs={session?.exclude_globs ?? []}
        fileFiltersDefaultOpen={fileFiltersDefaultOpen}
        analysisRunning={analysisRunning}
        analysisError={analysisError}
        analysisChip={analysisChip}
        runDisabled={analysisRunning || runTarget === null}
        runButtonLabel={runVerb(Boolean(plan))}
        onRerun={handleRerun}
        workflow={workflow}
        activityLogs={activityLogs}
        onOpenCodebaseMap={api.getRepoMap ? () => setCodebaseMapOpen(true) : undefined}
        onOpenContextHealth={api.getContextHealth ? () => setContextHealthOpen(true) : undefined}
        onOpenHelp={() => setHelpOpen(true)}
        reviewedHunkCount={reviewedHunkCount}
        onResetProgress={api.resetReviewedProgress ? handleResetProgress : undefined}
      />
        </Suspense>
      )}

      <AppStatusBanners
        closedByServer={closedByServer}
        onReopen={() => void loadSession()}
        analysisRunning={analysisRunning}
        progressText={progressText}
        workflow={workflow}
        workflowExpanded={workflowExpanded}
        onToggleWorkflowExpanded={() => setWorkflowExpanded((v) => !v)}
        analysisError={analysisError}
        onDismissAnalysisError={() => setAnalysisError(null)}
        plan={plan}
        actionError={actionError}
        onDismissActionError={() => setActionError(null)}
        runDisabled={analysisRunning || runTarget === null}
        retryLabel={runLabel("Retry")}
        runInitialLabel={runVerb(false)}
        onRerun={handleRerun}
        onOpenSettings={() => setSettingsOpen(true)}
        unresolvedChangedNotesCount={unresolvedChangedNotes.length}
        onOpenNotes={() => setNotesModalOpen(true)}
        workingTreeChanged={workingTreeChanged}
        refreshing={refreshing}
        onRefresh={() => void handleRefresh()}
        unresolvedNotesCount={unresolvedCount}
        verifyingFixes={verifyingFixes}
        onVerifyFixes={() => void handleQuickStartVerification()}
        refreshDelta={refreshDelta}
        onDismissRefreshDelta={() => setRefreshDelta(null)}
        ideIndexing={ideIndexing}
        ideName={ideCapabilities.ide}
      />

      {systemMapOpen && plan && (
        <Suspense fallback={null}>
          <SystemMap
          chapters={chapters}
          edges={plan.edges}
          activeChapterId={activeChapterId}
          reviewedHashes={reviewedHashes}
          hunkContentHashes={hunkContentHashes}
          hunkFiles={hunkFiles}
          compact={false}
          full={mapFull}
          onSelectChapter={selectChapter}
          onToggleCompact={toggleMap}
          onToggleFull={() => setMapFull((prev) => !prev)}
          onOpenChapter={(id) => {
            selectChapter(id);
            setMapFull(false);
          }}
          />
        </Suspense>
      )}

      <main
        hidden={mapFull && hasFeatureChapters}
        className={`min-h-0 flex-1 overflow-hidden ${
          mapFull && hasFeatureChapters
            ? ""
            : effectiveDiffSurface === "native"
            ? "flex flex-col"
            : "flex"
        }`}
      >
        {effectiveDiffSurface !== "native" && sidebarOpen && (
          <div
            data-testid="navigation-sidebar"
            style={{ width: `${sidebarWidth}px` }}
            className="relative min-h-0 shrink-0 border-r border-[var(--hw-border)] bg-[var(--hw-sidebar)]"
          >
            <div className="flex h-full min-h-0 flex-col">
              {plan?.overview && activeChapterId !== FALLBACK_CHAPTER_ID && (
                <Disclosure
                  title="Overview"
                  className="border-b border-r border-[var(--hw-border)] bg-[var(--hw-subtle)]/70 px-3 py-2 text-xs text-[var(--hw-text-secondary)]"
                >
                  <p className="mt-1.5 leading-relaxed">{renderInline(plan.overview, "ov")}</p>
                </Disclosure>
              )}
              <div className="min-h-0 flex-1">
                <ChapterSidebar
                  chapters={chapters}
                  activeChapterId={activeChapterId}
                  activeFileKey={activeFile ? fileKey(activeFile.repo_id, activeFile.rel_path) : null}
                  activeFiles={activeFiles}
                  reviewedHashes={reviewedHashes}
                  hunkContentHashes={hunkContentHashes}
                  notesByFileKey={notesByFileKey}
                  multiRepo={multiRepo}
                  onSelectChapter={selectChapter}
                  onSelectFile={(id) => selectHunk(id)}
                  onCollapse={toggleSidebar}
                  searchInputRef={sidebarSearchRef}
                />
              </div>
            </div>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize sidebar"
              title="Drag to resize sidebar"
              onPointerDown={(e) => {
                e.preventDefault();
                const startX = e.clientX;
                const startW = sidebarWidth;
                const onMove = (moveEvent: PointerEvent) => {
                  const nextW = Math.min(480, Math.max(220, startW + (moveEvent.clientX - startX)));
                  setSidebarWidth(nextW);
                };
                const onUp = (upEvent: PointerEvent) => {
                  const finalW = Math.min(480, Math.max(220, startW + (upEvent.clientX - startX)));
                  setSidebarWidth(finalW);
                  writePref("sidebarWidth", String(finalW));
                  window.removeEventListener("pointermove", onMove);
                  window.removeEventListener("pointerup", onUp);
                };
                window.addEventListener("pointermove", onMove);
                window.addEventListener("pointerup", onUp);
              }}
              className="absolute inset-y-0 right-0 hidden w-1.5 cursor-col-resize transition hover:bg-[var(--hw-accent)]/40 lg:block"
            />
          </div>
        )}

        {(() => {
          const isDockOpen =
            explainOpen || activeSummaryFile !== null || walkthroughOpen || manualDockTab !== null;
          const dockTarget =
            dockPinned && dockPinnedTarget
              ? dockPinnedTarget
              : activeSummaryFile
              ? { repoId: activeSummaryFile.repoId, filePath: activeSummaryFile.relPath }
              : activeFile
              ? { repoId: activeFile.repo_id, filePath: activeFile.rel_path }
              : explainSelection
              ? { repoId: explainSelection.repoId, filePath: explainSelection.filePath }
              : null;
          const wtKey = dockTarget
            ? `${dockTarget.repoId}:${dockTarget.filePath}:${walkthroughScope}:${explainDepth}`
            : "";
          const wtData = wtKey ? walkthroughCache[wtKey] ?? null : null;
          const activePanel: "explain" | "summary" | "walkthrough" | "usages" =
            manualDockTab === "usages" && usages.open
              ? "usages"
              : walkthroughOpen
              ? "walkthrough"
              : manualDockTab === "walkthrough" && !explainOpen && activeSummaryFile === null
              ? "walkthrough"
              : manualDockTab === "summary" && !explainOpen && activeSummaryFile === null
              ? "summary"
              : activeSummaryFile !== null && !explainOpen
              ? "summary"
              : "explain";
          const usagesNode = usages.open ? (
            <UsagesPanel
              symbol={usages.symbol}
              source={usages.source}
              placement={usages.placement}
              loading={usages.loading}
              error={usages.error}
              truncated={usages.truncated}
              matches={usages.matches}
              filter={usages.filter}
              search={usages.search}
              selectedId={usages.selectedId}
              onFilterChange={usages.setFilter}
              onSearchChange={usages.setSearch}
              onSelectMatch={usages.setSelectedId}
              onPlacementChange={usages.setPlacement}
              onJumpToDiff={(hunkId) => selectHunk(hunkId, true)}
              onOpenTarget={(target) =>
                openDefinitionTarget({
                  repoRelPath: target.repoRelPath ?? undefined,
                  absPath: target.absPath,
                  line: target.line,
                  column: target.column,
                })
              }
              onClose={usages.closeUsages}
            />
          ) : null;
          const inlineUsagesProp =
            usages.open && usages.placement === "inline" && usages.anchor && usagesNode
              ? {
                  repoId: usages.anchor.repoId,
                  filePath: usages.anchor.filePath,
                  hunkId: usages.anchor.hunkId,
                  line: usages.anchor.line,
                  node: usagesNode,
                }
              : null;
          const effectiveWalkStepId =
            activeWalkthroughStepId &&
            wtData?.steps.some((s) => s.id === activeWalkthroughStepId)
              ? activeWalkthroughStepId
              : wtData?.steps[0]?.id ?? null;
          const showFullFileWalkthrough =
            isDockOpen &&
            activePanel === "walkthrough" &&
            walkthroughScope === "full" &&
            Boolean(wtData && wtData.lines.length > 0);

          const selectWalkthroughStepAndScroll = (stepId: string) => {
            setActiveWalkthroughStepId(stepId);
            const step = wtData?.steps.find((s) => s.id === stepId);
            if (!step || !dockTarget) return;
            if (walkthroughScope === "full" && fullWalkCodeRef.current) {
              const targetRow = fullWalkCodeRef.current.querySelector<HTMLElement>(
                `[data-wt-line="${step.start_line}"]`
              );
              targetRow?.scrollIntoView({ block: "center", behavior: "smooth" });
              return;
            }
            const match = ledgerIndex.allHunks.find(
              (h) =>
                h.repo_id === dockTarget.repoId &&
                h.file_path === dockTarget.filePath &&
                h.new_start <= step.end_line &&
                hunkEndLine(h) >= step.start_line
            );
            if (match) selectHunk(match.id, true);
          };

          const runWalkthrough = (scope: "full" | "diff" | "trace") => {
            if (!dockTarget?.repoId || !api.generateWalkthrough) return;
            const reqKey = `${dockTarget.repoId}:${dockTarget.filePath}:${scope}:${explainDepth}`;
            const seq = ++walkthroughSeqRef.current;
            setWalkthroughLoading(true);
            setWalkthroughError(null);
            api
              .generateWalkthrough({
                repo_id: dockTarget.repoId,
                file_path: dockTarget.filePath,
                scope,
                depth: explainDepth,
                provider: explainProvider && explainProvider !== "none" ? explainProvider : undefined,
                model: explainModel.trim() || undefined,
              })
              .then(
                (res) => {
                  if (seq !== walkthroughSeqRef.current) return;
                  setWalkthroughCache((prev) => ({ ...prev, [reqKey]: res }));
                  setActiveWalkthroughStepId(res.steps[0]?.id ?? null);
                  setWalkthroughLoading(false);
                },
                (err) => {
                  if (seq !== walkthroughSeqRef.current) return;
                  setWalkthroughError(
                    err instanceof Error ? err.message : "Failed to generate walkthrough"
                  );
                  setWalkthroughLoading(false);
                }
              );
          };

          const seedExplainFromActive = () => {
            if (explainSelection) return;
            const fallbackHunk =
              (activeHunkId ? ledgerIndex.hunksById.get(activeHunkId)?.hunk : null) ??
              activeFile?.hunks[0] ??
              null;
            const fallbackFile =
              (activeHunkId ? ledgerIndex.hunksById.get(activeHunkId)?.file : null) ??
              activeFile ??
              null;
            if (fallbackHunk && fallbackFile) {
              openExplain({
                repoId: fallbackFile.repo_id,
                filePath: fallbackFile.rel_path,
                contentHash: fallbackHunk.content_hash,
                startLine: fallbackHunk.new_start,
                endLine: hunkEndLine(fallbackHunk),
                selectedText: fallbackHunk.lines.join("\n"),
                chapterSummary: activeChapter?.summary || null,
                symbolName: fallbackHunk.context_hint ?? null,
              });
            }
          };

          const dockSummaryState = dockTarget
            ? fileSummaries[fileKey(dockTarget.repoId, dockTarget.filePath)] ?? null
            : null;

          const renderExplainDrawerPane = () => (
            <Suspense fallback={null}>
              <ExplainDrawer
              open={true}
              docked={true}
              activePanel={activePanel}
              pinned={dockPinned}
              onTogglePin={() => {
                if (dockPinned) {
                  setDockPinned(false);
                  setDockPinnedTarget(null);
                  if (activeFile) {
                    clearActiveSummary();
                    setActiveWalkthroughStepId(null);
                    setWalkthroughError(null);
                  }
                } else if (dockTarget?.repoId) {
                  setDockPinned(true);
                  setDockPinnedTarget({
                    repoId: dockTarget.repoId,
                    filePath: dockTarget.filePath,
                  });
                }
              }}
              usagesCount={usages.open ? usages.matches.length : null}
              onSelectUsagesPanel={
                usages.open
                  ? () => {
                      setWalkthroughOpen(false);
                      setExplainOpen(false);
                      closeSummaryDrawer();
                      usages.setPlacement("right");
                      setManualDockTab("usages");
                    }
                  : undefined
              }
              usagesContent={usages.open && usages.placement === "right" ? usagesNode : undefined}
              summaryTarget={dockTarget}
              summaryState={dockSummaryState}
              summaryStartedAt={fileSummaryStartedAt}
              onRegenerateSummary={
                dockTarget?.repoId
                  ? () => {
                      setManualDockTab(null);
                      setWalkthroughOpen(false);
                      if (
                        activeSummaryFile &&
                        activeSummaryFile.repoId === dockTarget.repoId &&
                        activeSummaryFile.relPath === dockTarget.filePath
                      ) {
                        regenerateActiveSummary();
                      } else {
                        void handleSummarizeFile(
                          dockTarget.repoId!,
                          dockTarget.filePath,
                          Boolean(dockSummaryState?.summary)
                        );
                      }
                    }
                  : regenerateActiveSummary
              }
              onSelectSummaryPanel={() => {
                setWalkthroughOpen(false);
                setExplainOpen(false);
                closeSummaryDrawer();
                setManualDockTab("summary");
              }}
              walkthroughData={wtData}
              walkthroughLoading={walkthroughLoading}
              walkthroughError={walkthroughError}
              walkthroughScope={walkthroughScope}
              onWalkthroughScopeChange={(nextScope) => {
                setWalkthroughScope(nextScope);
                setWalkthroughError(null);
              }}
              onSelectWalkthroughPanel={() => {
                setExplainOpen(false);
                closeSummaryDrawer();
                setWalkthroughOpen(true);
                setManualDockTab("walkthrough");
              }}
              onRunWalkthrough={runWalkthrough}
              activeWalkthroughStepId={effectiveWalkStepId}
              onSelectWalkthroughStep={selectWalkthroughStepAndScroll}
              onSelectWalkthroughRange={(repoId, filePath, startLine, endLine) => {
                const match = ledgerIndex.allHunks.find(
                  (h) =>
                    h.repo_id === repoId &&
                    h.file_path === filePath &&
                    h.new_start <= endLine &&
                    hunkEndLine(h) >= startLine
                );
                if (match) selectHunk(match.id, true);
              }}
              depth={explainDepth}
              onDepthChange={handleExplainDepthChange}
              runtimeProvider={explainProvider}
              runtimeModel={explainModel}
              effort={explainEffort || null}
              onEffortChange={(next) => {
                const val = next ?? "";
                setExplainEffort(val);
                setEffort(val);
              }}
              selection={explainSelection}
              contextPillsNode={
                explainSelection ? (
                  <ContextPillsBar
                    pills={contextHydration.activePills}
                    droppedPills={contextHydration.droppedPills}
                    loading={contextHydration.loading}
                    fetchingSymbol={contextHydration.fetchingSymbol}
                    fetchError={contextHydration.fetchError}
                    skippedSensitive={contextHydration.skippedSensitive}
                    budgetTokens={contextHydration.budgetTokens}
                    usedTokens={contextHydration.usedTokens}
                    onDropPill={contextHydration.dropPill}
                    onRestoreAll={contextHydration.restoreAll}
                    onFetchSymbol={
                      api.hydrateContext ? contextHydration.fetchSymbol : undefined
                    }
                  />
                ) : null
              }
              repoRoot={explainRepoRoot}
              mode={explainMode}
              loading={explainLoading}
              error={explainError}
              payload={currentExplainPayload}
              availableModes={availableExplainModes}
              progressLogs={explainProgressLogs}
              streamingText={explainStreamingText}
              startedAt={explainStartedAt}
              askTurns={currentAskTurns}
              askSessionActive={askSessionActive}
              onSendAskMessage={(msg) => {
                if (explainSelection) {
                  void sendAskMessage(explainSelection, msg, contextHydration.activePills);
                }
              }}
              onStopAskChat={stopAskChat}
              onClearAskChat={() => {
                if (explainSelection) clearAskChat(explainSelection);
              }}
              onModeChange={(nextMode) => {
                if (
                  walkthroughOpen ||
                  manualDockTab !== null ||
                  (activeSummaryFile && !explainOpen)
                ) {
                  setManualDockTab(null);
                  setWalkthroughOpen(false);
                  closeSummaryDrawer();
                  setExplainOpen(true);
                  seedExplainFromActive();
                }
                setExplainMode(nextMode);
                setExplainError(null);
              }}
              onRunExplain={(modeToRun, opts) => {
                if (explainSelection) {
                  void runExplain(explainSelection, modeToRun, {
                    ...opts,
                    hydratedContext: contextHydration.activePills,
                  });
                }
              }}
              onSaveAsNote={
                explainSelection || dockTarget
                  ? async (content) => {
                      const targetRepo = explainSelection?.repoId ?? dockTarget?.repoId ?? null;
                      const targetFile = explainSelection?.filePath ?? dockTarget?.filePath ?? null;
                      const created = await api.createNote({
                        hunk_id: explainSelection
                          ? ledgerIndex.allHunks.find(
                              (h) => h.content_hash === explainSelection.contentHash
                            )?.id ?? null
                          : null,
                        content_hash: explainSelection?.contentHash ?? null,
                        repo_id: targetRepo,
                        file_path: targetFile,
                        line_start: explainSelection?.startLine ?? null,
                        line_end: explainSelection?.endLine ?? null,
                        body: content.trim(),
                        severity: "suggestion",
                        chapter_id:
                          activeChapterId === FALLBACK_CHAPTER_ID ? null : activeChapterId,
                      });
                      setNotes((prev) => [created, ...prev]);
                      setSession((prev) =>
                        prev ? { ...prev, notes: [created, ...prev.notes] } : prev
                      );
                    }
                  : undefined
              }
              onClose={() => {
                if (activePanel === "usages") usages.closeUsages();
                setManualDockTab(null);
                setWalkthroughOpen(false);
                closeSummaryDrawer();
                closeExplain();
                if (effectiveDiffSurface === "native") setNativeShellTab("chapters");
              }}
              />
            </Suspense>
          );

          if (effectiveDiffSurface === "native") {
            return (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--hw-canvas)]">
                <div
                  data-testid="native-shell-tabs"
                  role="tablist"
                  aria-label="RevBook shell view"
                  className="flex shrink-0 items-center gap-1 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-2.5 py-1.5 text-xs"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={nativeShellTab === "chapters"}
                    onClick={() => setNativeShellTab("chapters")}
                    className={`rounded-md px-2.5 py-1 font-medium transition ${
                      nativeShellTab === "chapters"
                        ? "bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)] shadow-2xs"
                        : "text-slate-600 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
                    }`}
                  >
                    Chapters &amp; Files
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={nativeShellTab === "ai"}
                    onClick={() => {
                      if (!isDockOpen) setManualDockTab("summary");
                      setNativeShellTab("ai");
                    }}
                    className={`rounded-md px-2.5 py-1 font-medium transition ${
                      nativeShellTab === "ai"
                        ? "bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)] shadow-2xs"
                        : "text-slate-600 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
                    }`}
                  >
                    AI &amp; Walkthrough
                  </button>
                </div>

                {nativeShellTab === "chapters" ? (
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                    {focusMode && focusItems.length > 0 && (() => {
                      const curItem = focusItems[Math.max(0, focusCurrentIndex)] ?? focusItems[0];
                      const prevItem = focusCurrentIndex > 0 ? focusItems[focusCurrentIndex - 1] : null;
                      const nextItem = focusCurrentIndex + 1 < focusItems.length ? focusItems[focusCurrentIndex + 1] : null;
                      return (
                        <div
                          data-testid="native-focus-bar"
                          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50/90 px-3 py-2 text-[11px]"
                        >
                          <div className="min-w-0">
                            <div className="font-semibold text-amber-950">
                              Focus {Math.max(1, focusCurrentIndex + 1)}/{focusItems.length}
                            </div>
                            <div className="truncate font-mono text-[10px] text-amber-900">
                              {curItem.file.rel_path}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              disabled={!prevItem}
                              onClick={() => prevItem && navigateToFocusItem(prevItem)}
                              className="rounded border border-amber-300 bg-white px-2 py-0.5 font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-40"
                            >
                              Prev
                            </button>
                            <button
                              type="button"
                              disabled={!nextItem}
                              onClick={() => nextItem && navigateToFocusItem(nextItem)}
                              className="rounded border border-amber-300 bg-white px-2 py-0.5 font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-40"
                            >
                              Next
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleApproveFocusFile(curItem)}
                              className="rounded bg-[var(--hw-accent)] px-2 py-0.5 font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)]"
                            >
                              Approve
                            </button>
                          </div>
                        </div>
                      );
                    })()}
                    {activeChapter && (
                      <div className="shrink-0 space-y-2 border-b border-[var(--hw-border)] bg-[var(--hw-card)] px-3 py-2.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-slate-900">{activeChapter.title}</span>
                          <span className="rounded-full border border-[var(--hw-border)] bg-[var(--hw-subtle)] px-2 py-0.5 text-[10px] font-semibold uppercase text-slate-700">
                            {activeChapter.risk} risk
                          </span>
                        </div>
                        {activeChapter.summary && (
                          <p className="text-[11.5px] leading-relaxed text-slate-600">
                            {renderInline(activeChapter.summary, "nat-sum")}
                          </p>
                        )}
                        {activeChapter.key_decisions.length > 0 && (
                          <div className="space-y-1">
                            {activeChapter.key_decisions.slice(0, 3).map((d, idx) => (
                              <div
                                key={`${d.title}-${idx}`}
                                className="rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 py-1 text-[11px]"
                              >
                                <div className="font-semibold text-slate-800">{d.title}</div>
                                {d.hunk_ids.length > 0 && (
                                  <div className="mt-1 flex flex-wrap gap-1">
                                    {d.hunk_ids.map((hid) => {
                                      const match = ledgerIndex.hunksById.get(hid);
                                      if (!match) return null;
                                      return (
                                        <button
                                          key={hid}
                                          type="button"
                                          onClick={() => {
                                            selectHunk(hid, true);
                                            const r = session?.ledger.repos.find((x) => x.repo_id === match.file.repo_id);
                                            if (r && !r.is_readonly_cache) {
                                              openNativeDiffFile(r.root, match.file.rel_path, match.hunk.new_start, {
                                                reviewId: session?.review_id,
                                                repoId: r.repo_id,
                                                rangeLabel: r.range_label,
                                              });
                                            }
                                          }}
                                          className="rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--hw-accent-text)] hover:border-[var(--hw-accent)]"
                                        >
                                          {match.file.rel_path.split("/").pop()}:{match.hunk.new_start}
                                        </button>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    <div className="min-h-0 flex-1 overflow-hidden bg-[var(--hw-sidebar)]">
                      <ChapterSidebar
                        chapters={chapters}
                        activeChapterId={activeChapterId}
                        activeFileKey={activeFile ? fileKey(activeFile.repo_id, activeFile.rel_path) : null}
                        activeFiles={activeFiles}
                        reviewedHashes={reviewedHashes}
                        hunkContentHashes={hunkContentHashes}
                        notesByFileKey={notesByFileKey}
                        multiRepo={multiRepo}
                        onSelectChapter={selectChapter}
                        onSelectFile={(id) => {
                          selectHunk(id);
                          const m = ledgerIndex.hunksById.get(id);
                          if (m) {
                            const r = session?.ledger.repos.find((x) => x.repo_id === m.file.repo_id);
                            if (r && !r.is_readonly_cache) {
                              openNativeDiffFile(r.root, m.file.rel_path, m.hunk.new_start, {
                                reviewId: session?.review_id,
                                repoId: r.repo_id,
                                rangeLabel: r.range_label,
                              });
                            }
                          }
                        }}
                        onCollapse={toggleSidebar}
                        searchInputRef={sidebarSearchRef}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                    {renderExplainDrawerPane()}
                  </div>
                )}
              </div>
            );
          }

          return (
            <>
              <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                {showFullFileWalkthrough && wtData ? (() => {
                  const walkFileKey = fileKey(wtData.repo_id, wtData.file_path);
                  const walkFoldRanges = foldRangesByFile[walkFileKey]?.ranges ?? [];
                  const walkVisibleLines = new Set(wtData.lines.map((l, i) => l.line_number || i + 1));
                  const walkActiveFolds = filterVisibleFoldRanges(walkFoldRanges, walkVisibleLines);
                  const walkHiddenLines = computeHiddenLines(walkFoldRanges, walkCollapsedFolds);
                  const walkAllFolded =
                    walkActiveFolds.size > 0 && walkCollapsedFolds.size >= walkActiveFolds.size;
                  const walkLang = detectLanguageFromPath(wtData.file_path);
                  const walkCacheKey = `${walkFileKey}:${resolvedTheme}:${walkShikiTick}:${wtData.lines.length}`;
                  let walkHighlightedLines: ReturnType<typeof highlightLinesSync> = null;
                  if (walkHighlighter) {
                    if (walkHighlightCacheRef.current?.key === walkCacheKey) {
                      walkHighlightedLines = walkHighlightCacheRef.current.tokens;
                    } else {
                      walkHighlightedLines = highlightLinesSync(
                        walkHighlighter,
                        wtData.lines.map((l) => l.text),
                        walkLang,
                        resolvedTheme
                      );
                      walkHighlightCacheRef.current = {
                        key: walkCacheKey,
                        tokens: walkHighlightedLines,
                      };
                    }
                  }
                  const walkDiagnostics = diagnosticsByFile[walkFileKey] ?? [];
                  const walkRepo = session?.ledger.repos.find((r) => r.repo_id === wtData.repo_id);
                  const walkRepoRoot = walkRepo && !walkRepo.is_readonly_cache ? walkRepo.root : null;
                  const walkDiagByLine = new Map<number, typeof walkDiagnostics>();
                  for (const d of walkDiagnostics) {
                    const arr = walkDiagByLine.get(d.line);
                    if (arr) arr.push(d);
                    else walkDiagByLine.set(d.line, [d]);
                  }
                  const openWalkPeekAt = (lineNo: number, col: number, word: string) => {
                    if (!walkRepoRoot || !ideCapabilities.definition) return;
                    setWalkIntelPopover(null);
                    setWalkPeekState({ fileKey: walkFileKey, line: lineNo, word, loading: true, targets: [] });
                    requestIdeDefinition(walkRepoRoot, wtData.file_path, lineNo, col).then(
                      (res) => {
                        setWalkPeekState({
                          fileKey: walkFileKey,
                          line: lineNo,
                          word,
                          loading: false,
                          indexing: res?.indexing,
                          targets: res?.targets ?? [],
                        });
                      },
                      () => {
                        setWalkPeekState({ fileKey: walkFileKey, line: lineNo, word, loading: false, targets: [] });
                      }
                    );
                  };
                  const scheduleWalkHover = (
                    e: React.MouseEvent<HTMLElement>,
                    lineNo: number,
                    lineText: string
                  ) => {
                    if (walkIntelPinnedRef.current) return;
                    const hasDiags = Boolean(walkDiagByLine.get(lineNo)?.length);
                    if (!ideCapabilities.hover && !hasDiags) return;
                    const td = e.currentTarget;
                    const clientX = e.clientX;
                    const clientY = e.clientY;
                    if (walkHoverTimerRef.current) clearTimeout(walkHoverTimerRef.current);
                    if (walkCloseTimerRef.current) clearTimeout(walkCloseTimerRef.current);
                    walkHoverTimerRef.current = setTimeout(() => {
                      const hit = resolveCodeTokenAtPoint(td, clientX, clientY, lineText);
                      if (!hit || walkIntelPinnedRef.current) return;
                      const seq = ++walkHoverSeqRef.current;
                      if (hasDiags) {
                        setWalkIntelPopover({
                          x: clientX,
                          y: clientY,
                          repoId: wtData.repo_id,
                          repoRoot: walkRepoRoot,
                          filePath: wtData.file_path,
                          line: lineNo,
                          column: hit.column,
                          word: hit.word,
                          lineText,
                          loading: Boolean(walkRepoRoot && ideCapabilities.hover),
                          hover: null,
                        });
                      }
                      if (walkRepoRoot && ideCapabilities.hover) {
                        requestIdeHover(walkRepoRoot, wtData.file_path, lineNo, hit.column).then(
                          (res) => {
                            if (seq !== walkHoverSeqRef.current || walkIntelPinnedRef.current) return;
                            const hasContent = Boolean(
                              res &&
                                (res.signature ||
                                  res.docsHtml ||
                                  res.docsMarkdown ||
                                  res.indexing ||
                                  (res.externalUrls && res.externalUrls.length > 0))
                            );
                            if (hasDiags) {
                              setWalkIntelPopover((prev) =>
                                prev && prev.line === lineNo && prev.word === hit.word
                                  ? { ...prev, loading: false, hover: res }
                                  : prev
                              );
                            } else if (hasContent) {
                              setWalkIntelPopover({
                                x: clientX,
                                y: clientY,
                                repoId: wtData.repo_id,
                                repoRoot: walkRepoRoot,
                                filePath: wtData.file_path,
                                line: lineNo,
                                column: hit.column,
                                word: hit.word,
                                lineText,
                                loading: false,
                                hover: res,
                              });
                            }
                          },
                          () => {
                            if (seq !== walkHoverSeqRef.current) return;
                            if (hasDiags) {
                              setWalkIntelPopover((prev) => (prev ? { ...prev, loading: false } : prev));
                            }
                          }
                        );
                      }
                    }, 550);
                  };
                  const cancelWalkHover = () => {
                    if (walkHoverTimerRef.current) {
                      clearTimeout(walkHoverTimerRef.current);
                      walkHoverTimerRef.current = null;
                    }
                    if (walkCloseTimerRef.current) clearTimeout(walkCloseTimerRef.current);
                    walkCloseTimerRef.current = setTimeout(() => {
                      if (!walkPopoverHoveredRef.current && !walkIntelPinnedRef.current) {
                        setWalkIntelPopover(null);
                      }
                    }, 220);
                  };
                  const handleWalkTokenClick = (
                    e: React.MouseEvent<HTMLElement>,
                    lineNo: number,
                    lineText: string
                  ) => {
                    if (!walkRepoRoot || !(e.ctrlKey || e.metaKey || e.altKey)) return;
                    const hit = resolveCodeTokenAtPoint(e.currentTarget, e.clientX, e.clientY, lineText);
                    if (!hit) return;
                    e.stopPropagation();
                    if (e.altKey) {
                      openWalkPeekAt(lineNo, hit.column, hit.word);
                      return;
                    }
                    if ((e.ctrlKey || e.metaKey) && ideCapabilities.definition) {
                      requestIdeDefinition(walkRepoRoot, wtData.file_path, lineNo, hit.column).then((res) => {
                        const first = res?.targets[0];
                        if (first) openDefinitionTarget(first);
                        else openIdeLocation(walkRepoRoot, wtData.file_path, lineNo, hit.column);
                      });
                    }
                  };
                  const walkColSpan = walkActiveFolds.size > 0 ? 4 : 3;
                  const toggleWalkFold = (startLine: number) => {
                    setWalkCollapsedFolds((prev) => {
                      const next = new Set(prev);
                      if (next.has(startLine)) next.delete(startLine);
                      else next.add(startLine);
                      return next;
                    });
                  };
                  return (
                  <div
                    data-testid="full-file-walkthrough-view"
                    className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--hw-card)]"
                  >
                    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-4 py-2 text-xs">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-mono font-semibold text-slate-900">
                          {wtData.file_path}
                        </span>
                        <span className="shrink-0 rounded-full border border-[var(--hw-border)] bg-[var(--hw-accent-soft)] px-2 py-0.5 text-[10px] font-semibold uppercase text-[var(--hw-accent-text)]">
                          Full file walkthrough
                        </span>
                        <span className="shrink-0 text-[11px] text-slate-500">
                          {wtData.steps.length} section{wtData.steps.length === 1 ? "" : "s"} ·{" "}
                          {wtData.used_ai ? "AI mapped" : "Heuristic"}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {walkActiveFolds.size > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setWalkCollapsedFolds(
                                walkAllFolded ? new Set() : new Set(walkActiveFolds.keys())
                              )
                            }
                            aria-label={walkAllFolded ? "Expand all blocks" : "Fold all blocks"}
                            title={walkAllFolded ? "Expand all code blocks" : "Fold all code blocks (if/for/functions)"}
                            className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-card)] text-slate-700 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
                          >
                            {walkAllFolded ? (
                              <IconExpandAll className="h-3.5 w-3.5" />
                            ) : (
                              <IconCollapseAll className="h-3.5 w-3.5" />
                            )}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setWalkthroughScope("diff")}
                          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
                        >
                          <IconArrowLeft className="h-3 w-3" />
                          <span>Back to Diff</span>
                        </button>
                      </div>
                    </div>
                    <div ref={fullWalkCodeRef} className="min-h-0 flex-1 overflow-auto">
                      <table className="w-full border-collapse font-mono text-[12px] leading-[1.6]">
                        <tbody>
                          {wtData.lines.map((line, i) => {
                            const lineNum = line.line_number || i + 1;
                            if (walkHiddenLines.has(lineNum)) return null;
                            const stepIdx = wtData.steps.findIndex(
                              (s) => lineNum >= s.start_line && lineNum <= s.end_line
                            );
                            const step = stepIdx >= 0 ? wtData.steps[stepIdx] : null;
                            const isStart = Boolean(step && lineNum === step.start_line);
                            const isActive = Boolean(step && step.id === effectiveWalkStepId);
                            const foldRange = walkActiveFolds.get(lineNum);
                            const isFoldCollapsed = walkCollapsedFolds.has(lineNum);
                            const lineDiags = walkDiagByLine.get(lineNum);
                            const worstDiag = lineDiags?.some((d) => d.severity === "error")
                              ? "error"
                              : lineDiags?.some((d) => d.severity === "warning")
                              ? "warning"
                              : null;
                            const kindBg =
                              line.kind === "add"
                                ? "bg-emerald-50/70"
                                : line.kind === "del"
                                ? "bg-rose-50/70"
                                : "";
                            return [
                              <tr
                                key={`${line.kind}-${lineNum}-${i}`}
                                data-wt-line={lineNum}
                                onClick={
                                  step ? () => selectWalkthroughStepAndScroll(step.id) : undefined
                                }
                                className={`${
                                  step ? "cursor-pointer" : ""
                                } ${
                                  isActive
                                    ? "border-l-[3px] border-l-[var(--hw-accent)] bg-[var(--hw-accent-soft)]/70"
                                    : `border-l-[3px] border-l-transparent ${kindBg} hover:bg-[var(--hw-subtle)]/70`
                                }`}
                              >
                                <td className="w-9 select-none border-r border-[var(--hw-border)] px-1 text-center align-middle">
                                  {isStart && (
                                    <span
                                      title={step!.title}
                                      className={`inline-flex h-4 w-4 items-center justify-center rounded-full font-sans text-[9px] font-bold ${
                                        isActive
                                          ? "bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)]"
                                          : "border border-[var(--hw-border-strong)] bg-[var(--hw-subtle)] text-slate-600"
                                      }`}
                                    >
                                      {stepIdx + 1}
                                    </span>
                                  )}
                                </td>
                                {walkActiveFolds.size > 0 && (
                                  <td className="w-5 select-none px-0.5 text-center align-middle">
                                    {foldRange && (
                                      <button
                                        type="button"
                                        aria-label={isFoldCollapsed ? `Expand block at line ${lineNum}` : `Fold block at line ${lineNum}`}
                                        aria-expanded={!isFoldCollapsed}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          toggleWalkFold(lineNum);
                                        }}
                                        className="inline-flex h-4 w-4 items-center justify-center rounded text-slate-400 hover:bg-slate-200/80 hover:text-slate-800"
                                      >
                                        {isFoldCollapsed ? (
                                          <IconChevronRight className="h-3 w-3" />
                                        ) : (
                                          <IconChevronDown className="h-3 w-3" />
                                        )}
                                      </button>
                                    )}
                                  </td>
                                )}
                                <td className="relative w-12 select-none border-r border-[var(--hw-border)] px-2 text-right tabular-nums text-slate-400">
                                  {worstDiag && (
                                    <span
                                      title={lineDiags!.map((d) => d.message).join("\n")}
                                      className={`absolute left-1 top-1/2 h-1.5 w-1.5 -translate-y-1/2 rounded-full ${
                                        worstDiag === "error" ? "bg-rose-500" : "bg-amber-500"
                                      }`}
                                    />
                                  )}
                                  {lineNum}
                                </td>
                                <td
                                  onMouseMove={(e) => scheduleWalkHover(e, lineNum, line.text)}
                                  onMouseLeave={cancelWalkHover}
                                  onClick={(e) => handleWalkTokenClick(e, lineNum, line.text)}
                                  className={`whitespace-pre px-3 text-slate-900 ${
                                    ideCapabilities.definition ? "hw-ide-nav-target" : ""
                                  }`}
                                >
                                  {renderCodeContent(
                                    line.text,
                                    walkHighlightedLines?.[i],
                                    undefined,
                                    undefined,
                                    lineDiags
                                  )}
                                </td>
                              </tr>,
                              walkPeekState &&
                              walkPeekState.fileKey === walkFileKey &&
                              walkPeekState.line === lineNum ? (
                                <tr key={`wp-${lineNum}`} data-testid="peek-definition-row">
                                  <td colSpan={walkColSpan} className="max-w-0 bg-[var(--hw-canvas)] px-3 py-1">
                                    <div className="min-w-0 w-full">
                                      <PeekDefinitionCard
                                        symbolWord={walkPeekState.word}
                                        loading={walkPeekState.loading}
                                        indexing={walkPeekState.indexing}
                                        targets={walkPeekState.targets}
                                        onOpenTarget={(t) => openDefinitionTarget(t)}
                                        onExplainFunction={(target, symbolWord) => {
                                          if (!target.previewLines?.length) return;
                                          const start = target.previewStartLine ?? target.line;
                                          openFunctionExplain({
                                            repoId: wtData.repo_id,
                                            filePath: target.repoRelPath || wtData.file_path,
                                            symbolName: symbolWord,
                                            startLine: start,
                                            endLine: start + target.previewLines.length - 1,
                                            code: target.previewLines.join("\n"),
                                            chapterSummary: activeChapter?.summary ?? null,
                                        });
                                      }}
                                      onClose={() => setWalkPeekState(null)}
                                    />
                                    </div>
                                  </td>
                                </tr>
                              ) : null,
                              usages.open &&
                              usages.placement === "inline" &&
                              usages.anchor?.filePath === wtData.file_path &&
                              usages.anchor?.line === lineNum &&
                              usagesNode ? (
                                <tr key={`usg-${lineNum}`} data-testid="inline-usages-row">
                                  <td colSpan={walkColSpan} className="max-w-0 bg-[var(--hw-canvas)] px-3 py-1">
                                    {usagesNode}
                                  </td>
                                </tr>
                              ) : null,
                              foldRange && isFoldCollapsed ? (
                                <tr key={`wf-${lineNum}`} className="bg-[var(--hw-subtle)]/60">
                                  <td colSpan={walkColSpan} className="px-3 py-0.5">
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        toggleWalkFold(lineNum);
                                      }}
                                      className="ml-12 inline-flex items-center gap-1 rounded-full border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-2 py-0.5 font-sans text-[10px] font-medium text-slate-600 hover:border-[var(--hw-accent)] hover:text-[var(--hw-accent-text)]"
                                    >
                                      <IconChevronRight className="h-2.5 w-2.5" />
                                      <span>
                                        {countFoldedVisibleLines(foldRange, walkVisibleLines)} lines folded — click to expand
                                      </span>
                                    </button>
                                  </td>
                                </tr>
                              ) : null,
                            ];
                          })}
                        </tbody>
                      </table>
                    </div>
                    {walkIntelPopover && (
                      <CodeIntelPopover
                        x={walkIntelPopover.x}
                        y={walkIntelPopover.y}
                        symbolWord={walkIntelPopover.word}
                        hoveredFilePath={walkIntelPopover.filePath}
                        hoveredLine={walkIntelPopover.line}
                        loading={walkIntelPopover.loading}
                        hover={walkIntelPopover.hover}
                        diagnostics={walkDiagByLine.get(walkIntelPopover.line) ?? []}
                        canIdeNavigate={ideCapabilities.definition}
                        reviewContext={resolveSymbolContext(walkIntelPopover.hover, walkIntelPopover.word)}
                        onJumpToReviewHunk={(hid) => selectHunk(hid, true)}
                        pinned={Boolean(walkIntelPopover.pinned)}
                        onTogglePin={() =>
                          setWalkIntelPopover((prev) => (prev ? { ...prev, pinned: !prev.pinned } : prev))
                        }
                        onMicroExplain={(opts) =>
                          requestMicroExplain(
                            {
                              repoId: walkIntelPopover.repoId,
                              filePath: walkIntelPopover.filePath,
                              contentHash: null,
                              startLine: walkIntelPopover.line,
                              endLine: walkIntelPopover.line,
                              selectedText: walkIntelPopover.lineText,
                              chapterSummary: activeChapter?.summary ?? null,
                              symbolName: walkIntelPopover.word,
                            },
                            opts
                          )
                        }
                        onNavigateDocLink={
                          walkIntelPopover.repoRoot && ideCapabilities.hover
                            ? (link) =>
                                requestIdeHoverLink(
                                  walkIntelPopover.repoRoot!,
                                  walkIntelPopover.filePath,
                                  walkIntelPopover.line,
                                  walkIntelPopover.column,
                                  link
                                )
                            : undefined
                        }
                        onMouseEnter={() => {
                          walkPopoverHoveredRef.current = true;
                          if (walkCloseTimerRef.current) clearTimeout(walkCloseTimerRef.current);
                        }}
                        onMouseLeave={() => {
                          walkPopoverHoveredRef.current = false;
                          cancelWalkHover();
                        }}
                        onOpenSource={(target) => {
                          const { repoRoot: rRoot, filePath, line, column } = walkIntelPopover;
                          setWalkIntelPopover(null);
                          if (target) openDefinitionTarget(target);
                          else if (rRoot) openIdeLocation(rRoot, filePath, line, column);
                        }}
                        onPeekDef={() =>
                          openWalkPeekAt(walkIntelPopover.line, walkIntelPopover.column, walkIntelPopover.word)
                        }
                        onGoToDef={() => {
                          const { repoRoot: rRoot, filePath, line, column } = walkIntelPopover;
                          setWalkIntelPopover(null);
                          if (rRoot && ideCapabilities.definition) {
                            requestIdeDefinition(rRoot, filePath, line, column).then((res) => {
                              const first = res?.targets[0];
                              if (first) openDefinitionTarget(first);
                              else openIdeLocation(rRoot, filePath, line, column);
                            });
                          }
                        }}
                        onFindUsages={() => {
                          const { repoId, repoRoot: rRoot, filePath, line, column, word } = walkIntelPopover;
                          setWalkIntelPopover(null);
                          void usages.openUsages({
                            repoId,
                            repoRoot: rRoot,
                            filePath,
                            hunkId: null,
                            line,
                            column,
                            symbol: word,
                          });
                        }}
                        onExplain={() => {
                          const { repoId, filePath, line, word, lineText } = walkIntelPopover;
                          setWalkIntelPopover(null);
                          setManualDockTab(null);
                          setWalkthroughOpen(false);
                          openExplain({
                            repoId,
                            filePath,
                            contentHash: "",
                            startLine: line,
                            endLine: line,
                            selectedText: lineText,
                            chapterSummary: activeChapter?.summary ?? null,
                            symbolName: word,
                          });
                        }}
                        onExplainFunction={() => {
                          const { repoId, repoRoot: rRoot, filePath, line, column, word, lineText } =
                            walkIntelPopover;
                          setWalkIntelPopover(null);
                          if (rRoot && ideCapabilities.definition) {
                            requestIdeDefinition(rRoot, filePath, line, column).then((res) => {
                              const first = res?.targets[0];
                              if (first?.previewLines?.length) {
                                const start = first.previewStartLine ?? first.line;
                                openFunctionExplain({
                                  repoId,
                                  filePath: first.repoRelPath || filePath,
                                  symbolName: word,
                                  startLine: start,
                                  endLine: start + first.previewLines.length - 1,
                                  code: first.previewLines.join("\n"),
                                  chapterSummary: activeChapter?.summary ?? null,
                                });
                              } else {
                                openFunctionExplain({
                                  repoId,
                                  filePath,
                                  symbolName: word,
                                  startLine: line,
                                  endLine: line,
                                  code: lineText,
                                  chapterSummary: activeChapter?.summary ?? null,
                                });
                              }
                            });
                          } else {
                            openFunctionExplain({
                              repoId,
                              filePath,
                              symbolName: word,
                              startLine: line,
                              endLine: line,
                              code: lineText,
                              chapterSummary: activeChapter?.summary ?? null,
                            });
                          }
                        }}
                        onAddDiagnosticNote={(diag) => {
                          const { repoId, filePath } = walkIntelPopover;
                          setWalkIntelPopover(null);
                          void api
                            .createNote({
                              hunk_id: "",
                              content_hash: "",
                              repo_id: repoId,
                              file_path: filePath,
                              line_start: diag.line,
                              line_end: diag.line,
                              body: `[${diag.severity.toUpperCase()}${diag.source ? `: ${diag.source}` : ""}] ${diag.message}`,
                              severity: diag.severity === "error" ? "blocker" : "warning",
                              chapter_id: activeChapterId === FALLBACK_CHAPTER_ID ? null : activeChapterId,
                            })
                            .then((created) => {
                              setNotes((prev) => [created, ...prev]);
                              setSession((prev) =>
                                prev ? { ...prev, notes: [created, ...prev.notes] } : prev
                              );
                            });
                        }}
                        onClose={() => setWalkIntelPopover(null)}
                      />
                    )}
                  </div>
                  );
                })() : (
                  <ChapterView
                    reviewId={session?.review_id}
                    chapter={activeChapter}
                    chapterCount={chapters.length}
                    nextChapter={nextChapter}
                    files={activeFiles}
                    overview={plan?.overview ?? ""}
                    specTraceability={plan?.spec_traceability ?? []}
                    analysisRunning={analysisRunning}
                    hunksById={ledgerIndex.hunksById}
                    reposById={ledgerIndex.reposById}
                    multiRepo={multiRepo}
                    activeHunkId={activeHunkId}
                    scrollNonce={scrollNonce}
                    reviewedHashes={reviewedHashes}
                    hideReviewed={hideReviewed}
                    fileSort={fileSort}
                    onFileSortChange={handleFileSortChange}
                    viewMode={viewMode}
                    minimapEnabled={minimapEnabled}
                    minimapStyle={minimapStyle}
                    ribbonFullFile={ribbonFullFile}
                    onToggleRibbonFullFile={() => {
                      setRibbonFullFile((prev) => {
                        const next = !prev;
                        writePref("ribbonFullFile", next ? "on" : "off");
                        return next;
                      });
                    }}
                    markdownPreview={markdownPreview}
                    drawerOpen={isDockOpen}
                    focusMode={focusMode}
                    focusComplete={focusComplete}
                    focusItems={focusItems}
                    focusCurrentIndex={focusCurrentIndex}
                    sidebarOpen={sidebarOpen}
                    onToggleSidebar={() => setSidebarOpen((v) => !v)}
                    onPauseFocus={pauseFocus}
                    onNavigateFocusItem={(item) => navigateToFocusItem(item)}
                    onApproveFocusFile={(item) => void handleApproveFocusFile(item)}
                    onOpenNotes={() => setNotesModalOpen(true)}
                    unresolvedNotesCount={unresolvedCount}
                    onResetProgress={api.resetReviewedProgress ? handleResetProgress : undefined}
                    onCloseAndDelete={handleCloseAndDelete}
                    notes={notes}
                    noteComposerOpen={noteComposerOpen}
                    editorUriTemplate={session.editor_uri_template}
                    onSelectHunk={selectHunk}
                    onSelectChapter={selectChapter}
                    onToggleChapterReviewed={handleToggleChapterReviewed}
                    onToggleFileReviewed={handleToggleFileReviewed}
                    onToggleHunkReviewed={(hash, next) => void handleToggleHunkReviewed(hash, next)}
                    onToggleNoteComposer={setNoteComposerOpen}
                    onCreateNote={async (draft: ReviewNoteDraft) => {
                      const created = await api.createNote({
                        ...draft,
                        chapter_id: activeChapterId === FALLBACK_CHAPTER_ID ? null : activeChapterId,
                      });
                      setNotes((prev) => [created, ...prev]);
                      setSession((prev) =>
                        prev ? { ...prev, notes: [created, ...prev.notes] } : prev
                      );
                    }}
                    onToggleNoteResolved={toggleNoteResolved}
                    onDeleteNote={deleteNote}
                    onCopyNotePrompt={async (noteId) => {
                      const { prompt } = await api.exportAgentPrompt([noteId]);
                      await copyTextToClipboard(prompt);
                    }}
                    onExplainSelection={(ctx) => {
                      setManualDockTab(null);
                      setWalkthroughOpen(false);
                      openExplain(ctx);
                    }}
                    onExplainSelectionSlides={(ctx) => {
                      setManualDockTab(null);
                      setWalkthroughOpen(false);
                      void runExplain(ctx, "slides");
                    }}
                    fileSummaries={fileSummaries}
                    onSummarizeFile={
                      api.summarizeFileStream || api.summarizeFile
                        ? (r, p) => {
                            setManualDockTab(null);
                            setWalkthroughOpen(false);
                            void handleSummarizeFile(r, p);
                          }
                        : undefined
                    }
                    onLoadFileContext={handleLoadFileContext}
                    onLoadFullDiff={handleLoadFullDiff}
                    onLookupCallSites={handleLookupCallSites}
                    onOpenUsages={handleOpenUsages}
                    inlineUsages={inlineUsagesProp}
                    walkthroughTarget={
                      isDockOpen && activePanel === "walkthrough" && wtData && wtData.steps.length > 0
                        ? dockTarget
                        : null
                    }
                    walkthroughSteps={wtData?.steps}
                    activeWalkthroughStepId={effectiveWalkStepId}
                    onSelectWalkthroughStep={selectWalkthroughStepAndScroll}
                    foldRangesByFile={foldRangesByFile}
                    diagnosticsByFile={diagnosticsByFile}
                    canIdeNavigate={ideCapabilities.definition}
                    onLoadFileIntel={loadFileIntel}
                    onRequestHover={ideCapabilities.hover ? requestIdeHover : undefined}
                    onRequestHoverLink={ideCapabilities.hover ? requestIdeHoverLink : undefined}
                    onRequestDefinition={ideCapabilities.definition ? requestIdeDefinition : undefined}
                    onRequestReferences={ideCapabilities.references ? requestIdeReferences : undefined}
                    onOpenDefinitionTarget={openDefinitionTarget}
                    onOpenIdeLocation={openIdeLocation}
                    resolveSymbolContext={resolveSymbolContext}
                    onJumpToReviewHunk={(hid) => selectHunk(hid, true)}
                    onMicroExplain={requestMicroExplain}
                    onExplainFunction={openFunctionExplain}
                    externalCallers={activeChapterExternalCallers}
                    onOpenExternalCaller={(repoId, filePath, line) => {
                      const repo = session?.ledger.repos.find((r) => r.repo_id === repoId);
                      if (repo?.root) openIdeLocation(repo.root, filePath, line);
                    }}
                    onSelectViewMode={(mode) => {
                      setViewMode(mode);
                      writePref("view", mode);
                    }}
                    aiDockOpen={isDockOpen}
                    onToggleAiDock={() => {
                      if (isDockOpen) {
                        setManualDockTab(null);
                        setWalkthroughOpen(false);
                        closeSummaryDrawer();
                        closeExplain();
                        return;
                      }
                      setExplainOpen(false);
                      closeSummaryDrawer();
                      setWalkthroughOpen(false);
                      setManualDockTab("summary");
                    }}
                    onOpenSettings={() => setSettingsOpen(true)}
                  />
                )}
                {usages.open && usages.placement === "bottom" && usagesNode && (
                  <div
                    data-testid="bottom-usages-drawer"
                    className="shrink-0 border-t border-[var(--hw-border-strong)] bg-[var(--hw-card)] p-2 shadow-sm"
                  >
                    {usagesNode}
                  </div>
                )}
              </div>

              {isDockOpen && (
                <>
                  <div
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="Resize AI dock"
                    title="Drag to resize AI dock"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      dockResizeCleanupRef.current?.();
                      const startX = e.clientX;
                      const startW = aiDockWidth;
                      const prevCursor = document.body.style.cursor;
                      const prevSelect = document.body.style.userSelect;
                      document.body.style.cursor = "col-resize";
                      document.body.style.userSelect = "none";
                      const clamp = (w: number) => Math.min(680, Math.max(280, Math.round(w)));
                      const onMove = (moveEvent: MouseEvent) => {
                        setAiDockWidth(clamp(startW + (startX - moveEvent.clientX)));
                      };
                      const cleanup = () => {
                        document.body.style.cursor = prevCursor;
                        document.body.style.userSelect = prevSelect;
                        window.removeEventListener("mousemove", onMove);
                        window.removeEventListener("mouseup", onUp);
                        if (dockResizeCleanupRef.current === cleanup) {
                          dockResizeCleanupRef.current = null;
                        }
                      };
                      const onUp = (upEvent: MouseEvent) => {
                        const finalW = clamp(startW + (startX - upEvent.clientX));
                        setAiDockWidth(finalW);
                        writePref("aiDockWidth", String(finalW));
                        cleanup();
                      };
                      dockResizeCleanupRef.current = cleanup;
                      window.addEventListener("mousemove", onMove);
                      window.addEventListener("mouseup", onUp);
                    }}
                    className="group relative flex w-1.5 shrink-0 cursor-col-resize items-center justify-center border-l border-[var(--hw-border)] bg-[var(--hw-subtle)]/70 transition hover:bg-[var(--hw-accent)]/35 active:bg-[var(--hw-accent)]/50"
                  >
                    <span
                      aria-hidden="true"
                      className="h-8 w-0.5 rounded-full bg-slate-300 transition group-hover:bg-[var(--hw-accent)]"
                    />
                  </div>
                  <div
                    style={{ width: `${aiDockWidth}px` }}
                    className="flex min-h-0 shrink-0 flex-col overflow-hidden"
                  >
                    {renderExplainDrawerPane()}
                  </div>
                </>
              )}
            </>
          );
        })()}
      </main>

      <Dialog
        open={Boolean(comparison?.loading)}
        label="Loading review version"
        onClose={closeComparison}
        className="w-full max-w-sm rounded-lg border border-slate-200 bg-white p-5 shadow-xl"
      >
        <div role="status" className="flex items-center justify-between gap-4 text-sm text-slate-700">
          <span>Loading review version…</span>
          <button
            type="button"
            onClick={closeComparison}
            className="rounded border border-slate-200 px-2.5 py-1 text-xs hover:bg-slate-100"
          >
            Cancel
          </button>
        </div>
      </Dialog>
      <Dialog
        open={Boolean(comparison?.error)}
        label="Could not load review version"
        onClose={closeComparison}
        className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-5 shadow-xl"
      >
        <div role="alertdialog" aria-label="Could not load review version">
          <p className="text-sm text-rose-800">{comparison?.error}</p>
          <button
            type="button"
            onClick={closeComparison}
            className="mt-4 rounded border border-slate-200 px-3 py-1.5 text-sm hover:bg-slate-100"
          >
            Close
          </button>
        </div>
      </Dialog>
      {comparison?.review && (
        <Suspense fallback={null}>
          <VersionComparisonModal
          original={comparison.currentIsOriginal ? session : comparison.review}
          verification={comparison.currentIsOriginal ? comparison.review : session}
          onClose={closeComparison}
          onSetVerificationNoteResolved={setComparisonNoteResolved}
          onOpenOriginalHunk={openOriginalHunk}
          onOpenVerificationHunk={openVerificationHunk}
          />
        </Suspense>
      )}

      {notesModalOpen && (
        <Suspense fallback={null}>
          <AgentPromptModal
            open={notesModalOpen}
        notes={notes}
        changedNotes={changedNotes}
        focusNoteId={focusedNoteId}
        onClose={() => {
          setNotesModalOpen(false);
          setFocusedNoteId(null);
        }}
        onOpenNote={(note) => {
          const target = ledgerIndex.allHunks.find(
            (h) => (note.content_hash && h.content_hash === note.content_hash) || (!note.content_hash && h.id === note.hunk_id)
          );
          if (target) {
            setNotesModalOpen(false);
            setFocusedNoteId(null);
            selectHunk(target.id);
            return true;
          }

          const currentFile = session.ledger.files.find(
            (file) =>
              file.rel_path === note.file_path &&
              (note.repo_id === null || file.repo_id === note.repo_id)
          );
          if (currentFile?.hunks[0]) {
            setNotesModalOpen(false);
            setFocusedNoteId(null);
            selectHunk(currentFile.hunks[0].id);
            return true;
          }

          if (!note.file_path || !isIdeHost()) return false;
          const repo =
            session.ledger.repos.find((item) => item.repo_id === note.repo_id) ??
            (session.ledger.repos.length === 1 ? session.ledger.repos[0] : null);
          if (!repo || !openInIdeEditor(repo.root, note.file_path, note.line_start ?? 1)) {
            return false;
          }
          setNotesModalOpen(false);
          setFocusedNoteId(null);
          return true;
        }}
        onToggleResolved={toggleNoteResolved}
        onDeleteNote={deleteNote}
        onResolveAll={async () => {
          await api.resolveAllNotes();
          setNotes((prev) => prev.map((n) => ({ ...n, resolved: true })));
          setChangedNotes((prev) => prev.map((n) => ({ ...n, resolved: true })));
          setSession((prev) =>
            prev
              ? {
                  ...prev,
                  notes: prev.notes.map((n) => ({ ...n, resolved: true })),
                  changed_notes: prev.changed_notes.map((n) => ({ ...n, resolved: true })),
                }
              : prev
          );
        }}
        onPreviewVerification={() => api.previewVerificationVersion()}
        onStartVerification={startVerificationVersion}
        verifyDisabled={analysisRunning}
        agentProvider={runTarget === "offline grouping" ? null : runTarget}
        onExportPrompt={async (noteIds) => (await api.exportAgentPrompt(noteIds)).prompt}
        onExportMarkdown={async () => (await api.exportMarkdown()).markdown}
        onExportPrDigest={() =>
          buildPrReviewDigest({
            title: session.title,
            plan,
            ledger: session.ledger,
            reviewedHashes,
            notes,
          })
        }
          />
        </Suspense>
      )}

      {helpOpen && (
        <Suspense fallback={null}>
          <ShortcutsDialog open={helpOpen} onClose={() => setHelpOpen(false)} />
        </Suspense>
      )}

      {fnExplainState.open && (
        <Suspense fallback={null}>
          <FunctionExplainModal
            open={fnExplainState.open}
        request={fnExplainState.request}
        loading={fnExplainState.loading}
        streamingText={fnExplainState.streamingText}
        rawText={fnExplainState.rawText}
        error={fnExplainState.error}
        onOpenInDock={() => {
          const req = fnExplainState.request;
          fnExplainAbortRef.current?.abort();
          setFnExplainState((prev) => ({ ...prev, open: false }));
          if (req) {
            setManualDockTab(null);
            setWalkthroughOpen(false);
            openExplain({
              repoId: req.repoId,
              filePath: req.filePath,
              contentHash: req.contentHash ?? "",
              startLine: req.startLine,
              endLine: req.endLine,
              selectedText: req.code,
              chapterSummary: req.chapterSummary ?? null,
              symbolName: req.symbolName,
            });
          }
        }}
        onClose={() => {
          fnExplainAbortRef.current?.abort();
          setFnExplainState((prev) => ({ ...prev, open: false }));
        }}
          />
        </Suspense>
      )}

      {api.getRepoMap && codebaseMapOpen && (
        <Suspense fallback={null}>
          <CodebaseMapDialog
          open={codebaseMapOpen}
          onClose={() => setCodebaseMapOpen(false)}
          loadMap={() => api.getRepoMap!()}
          syncIndex={api.syncIndex ? () => api.syncIndex!() : undefined}
          />
        </Suspense>
      )}

      {api.getContextHealth && contextHealthOpen && (
        <Suspense fallback={null}>
          <ContextHealthDialog
          open={contextHealthOpen}
          onClose={() => setContextHealthOpen(false)}
          loadHealth={() => api.getContextHealth!()}
          loadDrift={api.getDocDrift ? () => api.getDocDrift!() : undefined}
          onSyncContext={
            api.syncContextFromReview
              ? (targetFile) =>
                  api.syncContextFromReview!({
                    target_file: targetFile,
                    provider: provider !== "none" ? provider : undefined,
                    model: model.trim() || undefined,
                  })
              : undefined
          }
          />
        </Suspense>
      )}
      {commandPaletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={commandPaletteOpen}
            onClose={() => setCommandPaletteOpen(false)}
            items={commandPaletteItems}
          />
        </Suspense>
      )}
    </div>
  );
}

export default App;
