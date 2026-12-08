import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { REVIEW_NOT_OPEN, hunkweaveApi, watchNotOpen, type HunkweaveApi } from "./lib/api";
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
import { parseExcludeInput } from "./lib/exclude";
import type {
  AnalysisProgress,
  ExplainMode,
  ExplainPayload,
  HunkEntry,
  ReviewNote,
  ReviewNoteDraft,
  ReviewPlan,
  SessionResponse,
} from "./types/api";
import { SystemMap } from "./components/map/SystemMap";
import { ChapterSidebar } from "./components/chapters/ChapterSidebar";
import { ChapterView } from "./components/chapters/ChapterView";
import { FileSummaryDrawer, type FileSummaryState } from "./components/chapters/FileSummaryDrawer";
import type { DiffViewMode } from "./components/diff/HunkViewer";
import {
  ExplainDrawer,
  type AskChatTurn,
  type ExplainRunOptions,
  type ExplainSelectionContext,
} from "./components/explain/ExplainDrawer";
import {
  applyAnalysisEvent,
  createInitialWorkflowState,
  type AnalysisWorkflowState,
} from "./components/analysis/AnalysisProgressTree";
import { AppStatusBanners } from "./components/layout/AppStatusBanners";
import { CockpitHeader } from "./components/layout/CockpitHeader";
import { SettingsDrawer, type ViewSettings } from "./components/layout/SettingsDrawer";
import { ShortcutsDialog } from "./components/layout/ShortcutsDialog";
import { AgentPromptModal } from "./components/notes/AgentPromptModal";
import { isIdeHost, notifyIdeReviewProgress } from "./lib/ideBridge";
import { renderInline } from "./lib/markdown";

export interface AppProps {
  api?: HunkweaveApi;
  onNavigateHome?: () => void;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable;
}

function explainSelectionKey(ctx: ExplainSelectionContext): string {
  return `${ctx.repoId}:${ctx.filePath}:${ctx.startLine}-${ctx.endLine}:${ctx.selectedText}`;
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

function formatProgressLabel(progress: AnalysisProgress | null): string | null {
  if (!progress) return null;
  if (progress === "Synthesizing") return "Writing chapters…";
  if (progress === "Verifying") return "Verifying every hunk is accounted for…";
  if ("Stage" in progress) return progress.Stage;
  if ("BatchStarted" in progress) {
    return `Reading changes — batch ${progress.BatchStarted.index} of ${progress.BatchStarted.total}…`;
  }
  if ("BatchDone" in progress) {
    return `Finished batch ${progress.BatchDone.index} of ${progress.BatchDone.total}`;
  }
  if ("Log" in progress) return progress.Log;
  if ("Failed" in progress) return `Analysis failed: ${progress.Failed}`;
  return null;
}

/** What a Run/Re-run press will use, or null when no AI provider is available. */
export function runTargetLabel(
  strategy: string,
  provider: string,
  autoProvider: string | null | undefined
): string | null {
  if (strategy === "none") return "offline grouping";
  if (provider === "auto" || provider === "none" || !provider) return autoProvider ?? null;
  return provider;
}

export function App({ api: rawApi = hunkweaveApi, onNavigateHome }: AppProps) {
  const [closedByServer, setClosedByServer] = useState(false);
  const api = useMemo(() => watchNotOpen(rawApi, () => setClosedByServer(true)), [rawApi]);
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [plan, setPlan] = useState<ReviewPlan | null>(null);
  const [reviewedHashes, setReviewedHashes] = useState<Set<string>>(new Set());
  const [notes, setNotes] = useState<ReviewNote[]>([]);
  const [changedNotes, setChangedNotes] = useState<ReviewNote[]>([]);

  const [strategy, setStrategy] = useState<string>("digest-ai");
  const [provider, setProvider] = useState<string>("auto");
  const [model, setModel] = useState<string>("");
  const [planInfo, setPlanInfo] = useState<{ strategy: string; provider: string } | null>(null);
  const [analysisProgress, setAnalysisProgress] = useState<AnalysisProgress | null>(null);
  const [analysisRunning, setAnalysisRunning] = useState(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [activityLogs, setActivityLogs] = useState<string[]>([]);
  const [workflow, setWorkflow] = useState<AnalysisWorkflowState | null>(null);
  const [workflowExpanded, setWorkflowExpanded] = useState(true);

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
  const [excludeGlobsInput, setExcludeGlobsInput] = useState("");
  const [noteComposerOpen, setNoteComposerOpen] = useState(false);
  const [notesModalOpen, setNotesModalOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [mapFull, setMapFull] = useState(false);

  const [explainOpen, setExplainOpen] = useState(false);
  const [explainSelection, setExplainSelection] = useState<ExplainSelectionContext | null>(null);
  const [explainMode, setExplainMode] = useState<ExplainMode>("auto");
  const [explainLoading, setExplainLoading] = useState(false);
  const [explainError, setExplainError] = useState<string | null>(null);
  const [explainCache, setExplainCache] = useState<
    Record<string, Partial<Record<ExplainMode, ExplainPayload>>>
  >({});
  const [explainProgressLogs, setExplainProgressLogs] = useState<string[]>([]);
  const [explainStartedAt, setExplainStartedAt] = useState<number | null>(null);
  const [explainStreamingText, setExplainStreamingText] = useState<string>("");
  const [explainProvider, setExplainProvider] = useState<string>("auto");
  const [explainModel, setExplainModel] = useState<string>("");
  const [askChatsBySelection, setAskChatsBySelection] = useState<Record<string, AskChatTurn[]>>({});
  const [askSessionBySelection, setAskSessionBySelection] = useState<
    Record<string, { sessionId: string; provider: string; model: string }>
  >({});
  const [fileSummaries, setFileSummaries] = useState<Record<string, FileSummaryState>>({});
  const [activeSummaryFile, setActiveSummaryFile] = useState<{
    repoId: string;
    relPath: string;
  } | null>(null);
  const [fileSummaryStartedAt, setFileSummaryStartedAt] = useState<number | null>(null);

  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const streamCleanupRef = useRef<(() => void) | null>(null);
  const activityLogRef = useRef<HTMLDivElement | null>(null);
  const explainSeqRef = useRef(0);
  const explainAbortRef = useRef<AbortController | null>(null);
  const askChatSeqRef = useRef(0);
  const askChatAbortRef = useRef<AbortController | null>(null);
  const fileSummarySeqRef = useRef(0);
  const fileSummaryAbortRef = useRef<AbortController | null>(null);
  const initialHashRef = useRef<string | null>(hunkIdFromHash());
  const userNavigatedRef = useRef(initialHashRef.current !== null);
  const preFocusSidebarRef = useRef<boolean | null>(null);

  const appendActivityLog = useCallback((entry: string | null) => {
    if (!entry) return;
    setActivityLogs((prev) => {
      if (prev[prev.length - 1] === entry) return prev;
      const next = [...prev, entry];
      return next.length > 200 ? next.slice(next.length - 200) : next;
    });
  }, []);

  useEffect(() => {
    const el = activityLogRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [activityLogs]);

  const startStream = useCallback(() => {
    streamCleanupRef.current?.();
    setActivityLogs([]);
    setWorkflow(createInitialWorkflowState());
    setWorkflowExpanded(true);
    setAnalysisError(null);
    setAnalysisProgress(null);
    setAnalysisRunning(true);
    streamCleanupRef.current = api.streamAnalysis(
      (ev) => {
        if (typeof ev !== "object" || ev === null || !("Usage" in ev)) {
          setAnalysisProgress(ev);
        }
        setWorkflow((prev) => applyAnalysisEvent(prev ?? createInitialWorkflowState(), ev));
        if (typeof ev === "object" && ev !== null && "Complete" in ev) {
          const { metrics } = ev.Complete;
          appendActivityLog(
            `Analysis complete (${metrics.provider}, ${metrics.strategy}, ${(metrics.wall_ms / 1000).toFixed(1)}s)`
          );
          setPlan(ev.Complete.plan);
          setPlanInfo({ strategy: metrics.strategy, provider: metrics.provider });
          setAnalysisRunning(false);
        } else if (typeof ev === "object" && ev !== null && "Failed" in ev) {
          appendActivityLog(`Analysis failed: ${ev.Failed}`);
          setAnalysisError(ev.Failed);
          setAnalysisRunning(false);
        } else {
          appendActivityLog(formatProgressLabel(ev));
        }
      },
      (errMsg) => {
        appendActivityLog(`Stream error: ${errMsg}`);
        setAnalysisError(errMsg);
        setAnalysisRunning(false);
      }
    );
  }, [api, appendActivityLog]);

  const applySession = useCallback(
    (resp: SessionResponse) => {
      setSession(resp);
      setPlan(resp.plan);
      setReviewedHashes(new Set(resp.reviewed_hashes));
      setNotes(resp.notes);
      setChangedNotes(resp.changed_notes);
      setStrategy(resp.active_strategy || "digest-ai");
      setProvider(resp.active_provider || "auto");
      setModel(resp.active_model ?? "");
      setExplainProvider(
        resp.active_provider && resp.active_provider !== "none" ? resp.active_provider : "auto"
      );
      setExplainModel(resp.active_model ?? "");
      setExcludeGlobsInput((resp.exclude_globs ?? []).join(", "));
      setPlanInfo(
        resp.plan ? { strategy: resp.plan.strategy, provider: resp.active_provider || "" } : null
      );
      if (resp.plan) {
        streamCleanupRef.current?.();
        setAnalysisRunning(false);
      } else if (resp.analysis_state === "running" || resp.analysis_state === "failed") {
        // Follow only a running or failed analysis (the stream replays the failure); opening never starts one.
        startStream();
      } else {
        streamCleanupRef.current?.();
        setAnalysisRunning(false);
      }
    },
    [startStream]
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

  useEffect(() => {
    void loadSession();
    return () => {
      streamCleanupRef.current?.();
      explainAbortRef.current?.abort();
      askChatAbortRef.current?.abort();
    };
  }, [loadSession]);

  const [refreshing, setRefreshing] = useState(false);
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

  // Another tab may have refreshed this review; reload when its revision moved.
  const revisionRef = useRef<number | null>(null);
  revisionRef.current = session?.revision ?? null;
  useEffect(() => {
    const check = async () => {
      if (revisionRef.current === null || document.visibilityState === "hidden") return;
      try {
        const { revision } = await api.getRevision();
        if (revisionRef.current !== null && revision !== revisionRef.current) {
          await loadSession();
        }
      } catch {
        // A failed check is retried on the next tick; the session itself reports real errors.
      }
    };
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => void check(), 20_000);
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

  const openExplain = useCallback((ctx: ExplainSelectionContext) => {
    explainSeqRef.current += 1;
    explainAbortRef.current?.abort();
    setActiveSummaryFile(null);
    setExplainSelection(ctx);
    setExplainOpen(true);
    setExplainLoading(false);
    setExplainError(null);
    setExplainProgressLogs([]);
    setExplainStreamingText("");
    setExplainStartedAt(null);
  }, []);

  const runExplain = useCallback(
    async (ctx: ExplainSelectionContext, mode: ExplainMode, opts?: ExplainRunOptions) => {
      const seq = ++explainSeqRef.current;
      explainAbortRef.current?.abort();
      const abort = new AbortController();
      explainAbortRef.current = abort;

      const selKey = explainSelectionKey(ctx);
      const priorPayload = explainCache[selKey]?.[mode] ?? null;

      setExplainSelection(ctx);
      setExplainMode(mode);
      setExplainOpen(true);
      setExplainLoading(true);
      setExplainError(null);
      setExplainProgressLogs([]);
      setExplainStreamingText("");
      setExplainStartedAt(Date.now());

      const runtimeProvider =
        explainProvider && explainProvider !== "none" ? explainProvider : undefined;
      const runtimeModel = explainModel.trim() || undefined;
      const reqBody = {
        repo_id: ctx.repoId,
        file_path: ctx.filePath,
        content_hash: ctx.contentHash ?? null,
        start_line: ctx.startLine,
        end_line: ctx.endLine,
        selected_text: ctx.selectedText,
        mode,
        chapter_summary: ctx.chapterSummary ?? null,
        symbol_name: ctx.symbolName ?? null,
        ...(runtimeProvider ? { provider: runtimeProvider } : {}),
        ...(runtimeModel ? { model: runtimeModel } : {}),
        ...(opts?.question ? { question: opts.question } : {}),
        ...(opts?.followUp ? { follow_up: opts.followUp } : {}),
        ...(opts?.followUp && priorPayload?.markdown
          ? { prior_markdown: priorPayload.markdown }
          : {}),
        ...(opts?.followUp && priorPayload?.mermaid
          ? { prior_mermaid: priorPayload.mermaid }
          : {}),
        ...(opts?.followUp && priorPayload?.sanitized_html
          ? { prior_html: priorPayload.sanitized_html }
          : {}),
        ...(opts?.refresh ? { refresh: true } : {}),
      };

      try {
        const payload = api.explainSelectionStream
          ? await api.explainSelectionStream(reqBody, {
              signal: abort.signal,
              onProgress: (msg) => {
                if (seq !== explainSeqRef.current) return;
                setExplainProgressLogs((prev) =>
                  prev[prev.length - 1] === msg ? prev : [...prev, msg].slice(-80)
                );
              },
              onDelta: (delta) => {
                if (seq !== explainSeqRef.current) return;
                setExplainStreamingText((prev) => prev + delta);
              },
            })
          : await api.explainSelection(reqBody);
        if (seq === explainSeqRef.current) {
          setExplainCache((prev) => ({
            ...prev,
            [selKey]: {
              ...(prev[selKey] ?? {}),
              [mode]: payload,
            },
          }));
        }
      } catch (err) {
        if (seq === explainSeqRef.current && !(err instanceof DOMException && err.name === "AbortError")) {
          setExplainError(err instanceof Error ? err.message : "Explain failed");
        }
      } finally {
        if (seq === explainSeqRef.current) {
          setExplainLoading(false);
          setExplainStreamingText("");
        }
      }
    },
    [api, explainCache, explainProvider, explainModel]
  );

  const sendAskMessage = useCallback(
    async (ctx: ExplainSelectionContext, text: string) => {
      const selKey = explainSelectionKey(ctx);
      const trimmed = text.trim();
      if (!trimmed) return;

      const seq = ++askChatSeqRef.current;
      askChatAbortRef.current?.abort();
      const abort = new AbortController();
      askChatAbortRef.current = abort;

      const existingTurns = (askChatsBySelection[selKey] ?? []).filter(
        (t) => !t.streaming && !t.error && t.content.trim()
      );
      const nextHistory = [
        ...existingTurns.map((t) => ({ role: t.role, content: t.content })),
        { role: "user" as const, content: trimmed },
      ];

      const userTurnId = `u-${Date.now()}-${seq}`;
      const assistantTurnId = `a-${Date.now()}-${seq}`;
      const startedAt = Date.now();

      setAskChatsBySelection((prev) => ({
        ...prev,
        [selKey]: [
          ...(prev[selKey] ?? []),
          { id: userTurnId, role: "user", content: trimmed },
          {
            id: assistantTurnId,
            role: "assistant",
            content: "",
            streaming: true,
            status: "Thinking…",
            startedAt,
          },
        ],
      }));

      const runtimeProvider =
        explainProvider && explainProvider !== "none" ? explainProvider : undefined;
      const runtimeModel = explainModel.trim() || undefined;
      const providerKey = runtimeProvider ?? "auto";
      const modelKey = runtimeModel ?? "";
      const storedSession = askSessionBySelection[selKey];
      const activeSessionId =
        storedSession &&
        storedSession.provider === providerKey &&
        storedSession.model === modelKey
          ? storedSession.sessionId
          : undefined;

      try {
        if (api.askChatStream) {
          const resp = await api.askChatStream(
            {
              repo_id: ctx.repoId,
              file_path: ctx.filePath,
              content_hash: ctx.contentHash ?? null,
              start_line: ctx.startLine,
              end_line: ctx.endLine,
              selected_text: ctx.selectedText,
              chapter_summary: ctx.chapterSummary ?? null,
              symbol_name: ctx.symbolName ?? null,
              ...(runtimeProvider ? { provider: runtimeProvider } : {}),
              ...(runtimeModel ? { model: runtimeModel } : {}),
              ...(activeSessionId ? { session_id: activeSessionId } : {}),
              messages: nextHistory,
            },
            {
              signal: abort.signal,
              onProgress: (msg) => {
                if (seq !== askChatSeqRef.current) return;
                setAskChatsBySelection((prev) => ({
                  ...prev,
                  [selKey]: (prev[selKey] ?? []).map((t) =>
                    t.id === assistantTurnId ? { ...t, status: msg } : t
                  ),
                }));
              },
              onDelta: (delta) => {
                if (seq !== askChatSeqRef.current) return;
                setAskChatsBySelection((prev) => ({
                  ...prev,
                  [selKey]: (prev[selKey] ?? []).map((t) =>
                    t.id === assistantTurnId
                      ? { ...t, content: t.content + delta, status: "Streaming…" }
                      : t
                  ),
                }));
              },
            }
          );
          if (seq === askChatSeqRef.current) {
            if (resp.session_id) {
              setAskSessionBySelection((prev) => ({
                ...prev,
                [selKey]: {
                  sessionId: resp.session_id!,
                  provider: providerKey,
                  model: modelKey,
                },
              }));
            }
            setAskChatsBySelection((prev) => ({
              ...prev,
              [selKey]: (prev[selKey] ?? []).map((t) =>
                t.id === assistantTurnId
                  ? {
                      ...t,
                      content: resp.reply || t.content,
                      streaming: false,
                      status: undefined,
                      usage: resp.usage,
                      provider: resp.provider,
                      model: resp.model,
                    }
                  : t
              ),
            }));
          }
        } else {
          const fallback = await api.explainSelection({
            repo_id: ctx.repoId,
            file_path: ctx.filePath,
            content_hash: ctx.contentHash ?? null,
            start_line: ctx.startLine,
            end_line: ctx.endLine,
            selected_text: ctx.selectedText,
            mode: "ask",
            chapter_summary: ctx.chapterSummary ?? null,
            symbol_name: ctx.symbolName ?? null,
            ...(runtimeProvider ? { provider: runtimeProvider } : {}),
            ...(runtimeModel ? { model: runtimeModel } : {}),
            question: trimmed,
          });
          if (seq === askChatSeqRef.current) {
            setAskChatsBySelection((prev) => ({
              ...prev,
              [selKey]: (prev[selKey] ?? []).map((t) =>
                t.id === assistantTurnId
                  ? {
                      ...t,
                      content: fallback.markdown ?? "",
                      streaming: false,
                      status: undefined,
                      provider: runtimeProvider,
                      model: runtimeModel,
                    }
                  : t
              ),
            }));
          }
        }
      } catch (err) {
        if (seq !== askChatSeqRef.current) return;
        if (err instanceof DOMException && err.name === "AbortError") {
          setAskChatsBySelection((prev) => ({
            ...prev,
            [selKey]: (prev[selKey] ?? []).map((t) =>
              t.id === assistantTurnId
                ? { ...t, streaming: false, status: undefined }
                : t
            ),
          }));
          return;
        }
        const message = err instanceof Error ? err.message : "Chat failed";
        setAskChatsBySelection((prev) => ({
          ...prev,
          [selKey]: (prev[selKey] ?? []).map((t) =>
            t.id === assistantTurnId
              ? { ...t, streaming: false, status: undefined, error: message }
              : t
          ),
        }));
      }
    },
    [api, askChatsBySelection, askSessionBySelection, explainProvider, explainModel]
  );

  const stopAskChat = useCallback(() => {
    askChatAbortRef.current?.abort();
  }, []);

  const clearAskChat = useCallback(
    (ctx: ExplainSelectionContext) => {
      askChatAbortRef.current?.abort();
      const selKey = explainSelectionKey(ctx);
      const stored = askSessionBySelection[selKey];
      if (stored?.sessionId) {
        void api.closeAskChatSession?.(stored.sessionId).catch(() => {});
      }
      setAskChatsBySelection((prev) => {
        const next = { ...prev };
        delete next[selKey];
        return next;
      });
      setAskSessionBySelection((prev) => {
        const next = { ...prev };
        delete next[selKey];
        return next;
      });
    },
    [api, askSessionBySelection]
  );

  const handleSummarizeFile = useCallback(
    async (repoId: string, relPath: string, refresh = false) => {
      setExplainOpen(false);
      setActiveSummaryFile({ repoId, relPath });

      const key = fileKey(repoId, relPath);
      const existing = fileSummaries[key];
      if (existing?.loading) return;
      if (!refresh && existing?.summary) return;
      if (!api.summarizeFileStream && !api.summarizeFile) return;

      const seq = ++fileSummarySeqRef.current;
      fileSummaryAbortRef.current?.abort();
      const abort = new AbortController();
      fileSummaryAbortRef.current = abort;

      setFileSummaryStartedAt(Date.now());
      setFileSummaries((prev) => ({
        ...prev,
        [key]: { loading: true, status: "Starting…" },
      }));

      const runtimeProvider =
        explainProvider && explainProvider !== "none" ? explainProvider : undefined;
      const runtimeModel = explainModel.trim() || undefined;
      const reqBody = {
        repo_id: repoId,
        file_path: relPath,
        ...(runtimeProvider ? { provider: runtimeProvider } : {}),
        ...(runtimeModel ? { model: runtimeModel } : {}),
        ...(refresh ? { refresh: true } : {}),
      };
      try {
        const res = api.summarizeFileStream
          ? await api.summarizeFileStream(reqBody, {
              signal: abort.signal,
              onProgress: (msg) => {
                if (seq !== fileSummarySeqRef.current) return;
                setFileSummaries((prev) => ({
                  ...prev,
                  [key]: {
                    ...(prev[key] ?? { loading: true }),
                    loading: true,
                    status: msg,
                  },
                }));
              },
              onDelta: (delta) => {
                if (seq !== fileSummarySeqRef.current) return;
                setFileSummaries((prev) => ({
                  ...prev,
                  [key]: {
                    ...(prev[key] ?? { loading: true }),
                    loading: true,
                    summary: (prev[key]?.summary ?? "") + delta,
                    status: "Streaming…",
                  },
                }));
              },
            })
          : await api.summarizeFile!(reqBody);
        if (seq === fileSummarySeqRef.current) {
          setFileSummaries((prev) => ({
            ...prev,
            [key]: {
              loading: false,
              summary: res.summary,
              cached: res.cached,
              usage: res.usage ?? null,
            },
          }));
        }
      } catch (err) {
        if (seq !== fileSummarySeqRef.current) return;
        if (err instanceof DOMException && err.name === "AbortError") {
          setFileSummaries((prev) => ({
            ...prev,
            [key]: { ...(prev[key] ?? { loading: false }), loading: false, status: undefined },
          }));
          return;
        }
        setFileSummaries((prev) => ({
          ...prev,
          [key]: {
            loading: false,
            error: err instanceof Error ? err.message : "Failed to summarize file",
          },
        }));
      }
    },
    [api, fileSummaries, explainProvider, explainModel]
  );

  const runTarget = runTargetLabel(strategy, provider, session?.auto_provider);
  const runLabel = (verb: string) =>
    runTarget === null
      ? "No AI provider found"
      : strategy === "none"
      ? `${verb} offline grouping`
      : `${verb} with ${runTarget}`;
  const runVerb = (again: boolean) => runLabel(again ? "Re-run" : "Run");

  const handleRerun = async () => {
    if (analysisRunning) return;
    setAnalysisError(null);
    setAnalysisProgress(null);
    setActivityLogs([]);
    setWorkflow(createInitialWorkflowState());
    setAnalysisRunning(true);
    try {
      // The button names this provider, so send exactly it.
      const sentProvider = strategy === "none" ? provider : runTarget ?? provider;
      if (sentProvider !== provider) setProvider(sentProvider);
      const nextExcludes = parseExcludeInput(excludeGlobsInput);
      const currentExcludes = session?.exclude_globs ?? [];
      const excludesChanged =
        nextExcludes.length !== currentExcludes.length ||
        nextExcludes.some((p, i) => p !== currentExcludes[i]);
      const trimmedModel = model.trim();
      const initialModel = session?.active_model ?? "";
      const modelChanged = trimmedModel !== initialModel;
      const resp = await api.rerunAnalysis({
        strategy,
        provider: sentProvider,
        ...(modelChanged ? { model: trimmedModel } : {}),
        refresh: true,
        ...(excludesChanged ? { exclude_globs: nextExcludes } : {}),
      });
      if (resp.revision !== undefined && session && resp.revision !== session.revision) {
        await loadSession();
      }
      if (resp.plan) {
        setPlan(resp.plan);
        setPlanInfo({ strategy: resp.strategy, provider: resp.provider });
        setWorkflow(null);
        setAnalysisRunning(false);
      } else {
        startStream();
      }
    } catch (err) {
      setAnalysisRunning(false);
      setAnalysisError(err instanceof Error ? err.message : "Failed to rerun analysis");
    }
  };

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
      if (helpOpen || notesModalOpen) return; // native dialogs close themselves
      if (noteComposerOpen) setNoteComposerOpen(false);
      else if (activeSummaryFile) setActiveSummaryFile(null);
      else if (explainOpen) setExplainOpen(false);
      return;
    }
    if (isEditableElement(event.target) || helpOpen || notesModalOpen) return;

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

  const updateNoteEverywhere = (updated: ReviewNote) => {
    setNotes((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
    setChangedNotes((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
  };
  const toggleNoteResolved = async (noteId: string, resolved: boolean) => {
    updateNoteEverywhere(await api.updateNote(noteId, { resolved }));
  };
  const deleteNote = async (noteId: string) => {
    await api.deleteNote(noteId);
    setNotes((prev) => prev.filter((n) => n.id !== noteId));
    setChangedNotes((prev) => prev.filter((n) => n.id !== noteId));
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
        unresolvedChangedNotesCount={unresolvedChangedNotes.length}
        onOpenNotes={() => setNotesModalOpen(true)}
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
        onRegenerate={() => {
          if (activeSummaryFile) {
            void handleSummarizeFile(activeSummaryFile.repoId, activeSummaryFile.relPath, true);
          }
        }}
        onClose={() => {
          fileSummaryAbortRef.current?.abort();
          setActiveSummaryFile(null);
        }}
      />

      {(() => {
        const selKey = explainSelection ? explainSelectionKey(explainSelection) : null;
        const modesForSelection = selKey ? explainCache[selKey] : undefined;
        const currentExplainPayload = modesForSelection?.[explainMode] ?? null;
        const availableExplainModes = modesForSelection
          ? (Object.keys(modesForSelection) as ExplainMode[])
          : [];
        const currentAskTurns = selKey ? askChatsBySelection[selKey] ?? [] : [];
        const currentProviderKey =
          explainProvider && explainProvider !== "none" ? explainProvider : "auto";
        const currentModelKey = explainModel.trim();
        const storedAskSession = selKey ? askSessionBySelection[selKey] : undefined;
        const askSessionActive = Boolean(
          storedAskSession &&
            storedAskSession.provider === currentProviderKey &&
            storedAskSession.model === currentModelKey
        );
        return (
          <ExplainDrawer
            open={explainOpen}
            selection={explainSelection}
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
            onClose={() => {
              explainAbortRef.current?.abort();
              askChatAbortRef.current?.abort();
              setExplainOpen(false);
            }}
          />
        );
      })()}

      <AgentPromptModal
        open={notesModalOpen}
        notes={notes}
        changedNotes={changedNotes}
        onClose={() => setNotesModalOpen(false)}
        onOpenNote={(note) => {
          const target = ledgerIndex.allHunks.find(
            (h) => (note.content_hash && h.content_hash === note.content_hash) || (!note.content_hash && h.id === note.hunk_id)
          );
          if (!target) return false;
          setNotesModalOpen(false);
          selectHunk(target.id);
          return true;
        }}
        onToggleResolved={toggleNoteResolved}
        onDeleteNote={deleteNote}
        onResolveAll={async () => {
          await api.resolveAllNotes();
          setNotes((prev) => prev.map((n) => ({ ...n, resolved: true })));
          setChangedNotes((prev) => prev.map((n) => ({ ...n, resolved: true })));
        }}
        onExportPrompt={async (noteIds) => (await api.exportAgentPrompt(noteIds)).prompt}
        onExportMarkdown={async () => (await api.exportMarkdown()).markdown}
      />

      <ShortcutsDialog open={helpOpen} onClose={() => setHelpOpen(false)} />
    </div>
  );
}

export default App;
