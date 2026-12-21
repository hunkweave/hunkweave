import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  REVIEW_NOT_OPEN,
  createHunkweaveApi,
  fetchReviewSession,
  hunkweaveApi,
  watchNotOpen,
  type HunkweaveApi,
} from "./lib/api";
import {
  FALLBACK_CHAPTER_ID,
  buildFocusFileList,
  buildLedgerIndex,
  buildReviewOrder,
  fileKey,
  findNextUnreviewedFocusFile,
  groupChapterFiles,
  hunkEndLine,
  isFocusFileReviewed,
  type FocusFileItem,
  type MinimapStyle,
} from "./lib/diff";
import type {
  HunkEntry,
  ReviewNote,
  ReviewNoteDraft,
  ReviewPlan,
  SessionResponse,
} from "./types/api";
import { SystemMap } from "./components/map/SystemMap";
import { ChapterSidebar } from "./components/chapters/ChapterSidebar";
import { ChapterView } from "./components/chapters/ChapterView";
import { FileSummaryDrawer } from "./components/chapters/FileSummaryDrawer";
import type { DiffViewMode } from "./components/diff/HunkViewer";
import { ExplainDrawer } from "./components/explain/ExplainDrawer";
import { AppStatusBanners } from "./components/layout/AppStatusBanners";
import { CockpitHeader } from "./components/layout/CockpitHeader";
import { VersionComparisonModal } from "./components/layout/VersionComparisonModal";
import { SettingsDrawer, type ViewSettings } from "./components/layout/SettingsDrawer";
import { ShortcutsDialog } from "./components/layout/ShortcutsDialog";
import { AgentPromptModal } from "./components/notes/AgentPromptModal";
import { Dialog } from "./components/ui/Dialog";
import { formatProgressLabel, runTargetLabel, useAnalysisStream } from "./hooks/useAnalysisStream";
import { useExplainAndChat } from "./hooks/useExplainAndChat";
import { useFileSummaries } from "./hooks/useFileSummaries";
import {
  isIdeHost,
  onIdeFocusNote,
  notifyIdeReviewNotes,
  notifyIdeReviewProgress,
  openInIdeEditor,
  type IdeFocusNote,
} from "./lib/ideBridge";
import { renderInline } from "./lib/markdown";

export { runTargetLabel };

export interface AppProps {
  api?: HunkweaveApi;
  onNavigateHome?: () => void;
  onNavigateReview?: (reviewId: string, hunkId?: string) => void;
  initialHunkId?: string | null;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable;
}

function readPref(key: string): string | null {
  try {
    return window.localStorage.getItem(`hunkweave:${key}`);
  } catch {
    return null;
  }
}

function writePref(key: string, value: string) {
  try {
    window.localStorage.setItem(`hunkweave:${key}`, value);
  } catch {
    // Storage can be unavailable (private mode); preferences then last for the session only.
  }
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
  api: rawApi = hunkweaveApi,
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
  const [focusMode, setFocusMode] = useState(false);
  const [focusComplete, setFocusComplete] = useState(false);
  const [noteComposerOpen, setNoteComposerOpen] = useState(false);
  const [notesModalOpen, setNotesModalOpen] = useState(false);
  const [focusedNoteId, setFocusedNoteId] = useState<string | null>(null);
  const [pendingIdeNote, setPendingIdeNote] = useState<IdeFocusNote | null>(null);
  const comparisonRequestIdRef = useRef(0);
  const lastInitialHunkIdRef = useRef<string | null>(initialHunkId ?? null);
  const [helpOpen, setHelpOpen] = useState(false);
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
    currentExplainPayload,
    availableExplainModes,
    currentAskTurns,
    askSessionActive,
    syncRuntimeFromSession,
    openExplain,
    runExplain,
    closeExplain,
    sendAskMessage,
    stopAskChat,
    clearAskChat,
    abortAll: abortExplainAndChat,
  } = useExplainAndChat({
    api,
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
    onBeforeOpenSummary: () => closeExplainRef.current(),
  });
  clearSummaryRef.current = clearActiveSummary;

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
  const loadSession = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    try {
      const resp = await api.getSession();
      if (seq !== loadSeqRef.current) return;
      applySession(resp);
      sessionLoadedRef.current = true;
      setWorkingTreeChanged(false);
      setLoadError(null);
      setClosedByServer(false);
      setActionError((prev) => (prev === REVIEW_NOT_OPEN ? null : prev));
      const reloadError = reloadErrorRef.current;
      reloadErrorRef.current = null;
      if (reloadError !== null) setActionError((prev) => (prev === reloadError ? null : prev));
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      const message = err instanceof Error ? err.message : "Failed to load session";
      // Once the cockpit is up, a failed background reload must not replace it.
      if (sessionLoadedRef.current) {
        reloadErrorRef.current = message;
        setActionError(message);
      } else setLoadError(message);
    }
  }, [api, applySession]);
  loadSessionRef.current = loadSession;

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
    try {
      await api.refreshReview();
      await loadSession();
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
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Escape") {
      if (helpOpen || notesModalOpen || comparison !== null) return; // native dialogs close themselves
      if (noteComposerOpen) setNoteComposerOpen(false);
      else if (activeSummaryFile) closeSummaryDrawer();
      else if (explainOpen) closeExplain();
      return;
    }
    if (isEditableElement(event.target) || helpOpen || notesModalOpen || comparison !== null) return;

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
  useEffect(() => {
    if (!isIdeHost() || !sessionReviewId) return;
    notifyIdeReviewProgress(reviewedHunkCount, totalHunkCount, sessionReviewId);
  }, [reviewedHunkCount, totalHunkCount, sessionReviewId]);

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
    const targetApi = session?.review_id === verificationId ? api : createHunkweaveApi(verificationId);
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

  if (loadError) {
    return (
      <main className="flex h-screen items-center justify-center bg-slate-50 p-6 text-slate-900">
        <div className="max-w-md rounded-lg border border-rose-200 bg-white p-5 text-sm shadow-xs">
          <div className="font-semibold text-rose-800">Unable to load hunkweave session</div>
          <p className="mt-1 text-xs text-rose-700">{loadError}</p>
          <p className="mt-3 text-xs text-slate-600">
            If hunkweave was restarted, open the new link it printed — each run has its own access token.
            If a repository or spec file was moved, start the review again from its new location.
          </p>
        </div>
      </main>
    );
  }

  if (!session) {
    return (
      <main className="flex h-screen items-center justify-center bg-slate-50 text-sm text-slate-600">
        Loading hunkweave…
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
        viewMode={viewMode}
        onSelectViewMode={(mode) => {
          setViewMode(mode);
          writePref("view", mode);
        }}
        hasActiveFilterOrPreview={hideReviewed || markdownPreview}
        analysisRunning={analysisRunning}
        analysisError={analysisError}
        analysisChip={analysisChip}
        refreshing={refreshing}
        onRefresh={() => void handleRefresh()}
        unresolvedCount={unresolvedCount}
        onOpenNotes={() => setNotesModalOpen(true)}
        onOpenHelp={() => setHelpOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        focusMode={focusMode}
        remainingUnreviewedFiles={remainingUnreviewedFiles}
        hasStartedReview={reviewedHunkCount > 0}
        onStartOrContinueFocus={startOrContinueFocus}
        onPauseFocus={pauseFocus}
        onNavigateHome={onNavigateHome}
        verificationParent={session.verification_parent}
        verificationVersions={session.verification_versions}
        onNavigateReview={onNavigateReview}
        onCompareVersion={(reviewId) => void compareVersion(reviewId)}
      />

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
        excludeGlobsInput={excludeGlobsInput}
        onExcludeGlobsInputChange={setExcludeGlobsInput}
        analysisRunning={analysisRunning}
        analysisError={analysisError}
        analysisChip={analysisChip}
        runDisabled={analysisRunning || runTarget === null}
        runButtonLabel={runVerb(Boolean(plan))}
        onRerun={handleRerun}
        workflow={workflow}
        activityLogs={activityLogs}
      />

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
      />

      {systemMapOpen && plan && (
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
      )}

      <main
        hidden={mapFull && hasFeatureChapters}
        className={`min-h-0 flex-1 grid-cols-1 ${
          sidebarOpen ? "lg:grid-cols-[300px_minmax(0,1fr)]" : ""
        } ${mapFull && hasFeatureChapters ? "" : "grid"}`}
      >
        {sidebarOpen && (
          <div data-testid="navigation-sidebar" className="min-h-0 max-h-64 border-b border-slate-200 bg-white lg:max-h-none lg:border-b-0">
            <div className="flex h-full min-h-0 flex-col">
              {plan?.overview && activeChapterId !== FALLBACK_CHAPTER_ID && (
                <details className="border-b border-r border-slate-200 bg-slate-50/70 px-3 py-2 text-xs text-slate-700">
                  <summary className="cursor-pointer text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    Overview
                  </summary>
                  <p className="mt-1.5 leading-relaxed">{renderInline(plan.overview, "ov")}</p>
                </details>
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
                />
              </div>
            </div>
          </div>
        )}

        <ChapterView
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
          drawerOpen={explainOpen || activeSummaryFile !== null}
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
          onExplainSelection={openExplain}
          fileSummaries={fileSummaries}
          onSummarizeFile={
            api.summarizeFileStream || api.summarizeFile
              ? (r, p) => void handleSummarizeFile(r, p)
              : undefined
          }
          onLoadFileContext={(repoId, path, startLine, endLine, side) =>
            api.getFileContext({
              repo_id: repoId,
              path,
              side: side ?? "head",
              start_line: startLine,
              end_line: endLine,
            })
          }
          onLoadFullDiff={(repoId, path) => api.getFileContext({ repo_id: repoId, path, full_diff: true })}
        />
      </main>

      <FileSummaryDrawer
        open={activeSummaryFile !== null}
        repoId={activeSummaryFile?.repoId ?? null}
        filePath={activeSummaryFile?.relPath ?? null}
        state={
          activeSummaryFile
            ? fileSummaries[fileKey(activeSummaryFile.repoId, activeSummaryFile.relPath)] ?? null
            : null
        }
        startedAt={fileSummaryStartedAt}
        onRegenerate={regenerateActiveSummary}
        onClose={closeSummaryDrawer}
      />

      <ExplainDrawer
        open={explainOpen}
        selection={explainSelection}
        repoRoot={
          explainSelection
            ? (session?.ledger.repos.find((repo) => repo.repo_id === explainSelection.repoId)?.root ??
              null)
            : null
        }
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
          if (explainSelection) void sendAskMessage(explainSelection, msg);
        }}
        onStopAskChat={stopAskChat}
        onClearAskChat={() => {
          if (explainSelection) clearAskChat(explainSelection);
        }}
        onModeChange={(nextMode) => {
          setExplainMode(nextMode);
          setExplainError(null);
        }}
        onRunExplain={(modeToRun, opts) => {
          if (explainSelection) void runExplain(explainSelection, modeToRun, opts);
        }}
        onClose={closeExplain}
      />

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
        <VersionComparisonModal
          original={comparison.currentIsOriginal ? session : comparison.review}
          verification={comparison.currentIsOriginal ? comparison.review : session}
          onClose={closeComparison}
          onSetVerificationNoteResolved={setComparisonNoteResolved}
          onOpenOriginalHunk={openOriginalHunk}
          onOpenVerificationHunk={openVerificationHunk}
        />
      )}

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
      />

      <ShortcutsDialog open={helpOpen} onClose={() => setHelpOpen(false)} />
    </div>
  );
}

export default App;
