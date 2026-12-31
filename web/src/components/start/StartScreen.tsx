import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import logoUrl from "../../assets/logo.png?inline";
import { HttpError } from "../../lib/api";
import { DEMO_REVIEW_ID } from "../../lib/demoReview";
import { parseExcludeInput } from "../../lib/exclude";
import type { FolderNode } from "../../lib/fileTree";
import { startApi as defaultApi, type StartApi } from "../../lib/startApi";
import { onIdeContextFork, onIdeContextItem } from "../../lib/ideBridge";
import type { FileEntry } from "../../types/api";
import type {
  GroupItem,
  ForkContextPreview,
  PrPreview,
  PreviewFileItem,
  PreviewRequest,
  RecentReviewItem,
  RepoSummary,
  ScopeChoice,
  StartContext,
  StartOptions,
  ReviewContextItem,
  StartRequest,
} from "../../types/start";
import { AnalysisOptionsPanel } from "./AnalysisOptionsPanel";
import { ExploreCodebasePanel } from "./ExploreCodebasePanel";
import { FileDiffModal } from "./FileDiffModal";
import { GroupDialog } from "./GroupDialog";
import { PullRequests } from "./PullRequests";
import { RecentReviews } from "./RecentReviews";
import { RepoRow, emptyRow, isIncludable, isPending, scopeKey, type RowState } from "./RepoRow";
import { StartSettingsDrawer } from "./StartSettingsDrawer";
import { Dialog, Input, LoadingState, Spinner } from "../ui";
import { IconArrowRight, IconBook, IconCheck, IconClock, IconFolder, IconGitBranch, IconGitPullRequest, IconLayers, IconLock, IconSearch, IconShield, IconSliders } from "../ui/Icons";
import { CodebaseMapDialog } from "../map/CodebaseMapDialog";
import { ContextHealthDialog } from "../context/ContextHealthDialog";

const SetupDoctorDialog = lazy(() =>
  import("./SetupDoctorDialog").then((m) => ({ default: m.SetupDoctorDialog }))
);
import {
  initialAnalysis,
  matchesLocalExclude,
  message,
  resolveProvider,
  reviewUrl,
  scopeCount,
  type PathCheck,
  type PreviewResult,
} from "./startHelpers";

export interface StartScreenProps {
  api?: StartApi;
  navigate?: (url: string) => void;
}

export function StartScreen({
  api = defaultApi,
  navigate = (url) => window.location.assign(url),
}: StartScreenProps) {
  const [context, setContext] = useState<StartContext | null>(null);
  const [repos, setRepos] = useState<RepoSummary[]>([]);
  const [groups, setGroups] = useState<GroupItem[]>([]);
  const [recent, setRecent] = useState<RecentReviewItem[]>([]);
  const recentQueryRef = useRef("");
  const recentRequestRef = useRef(0);
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [options, setOptions] = useState<StartOptions>({
    spec_paths: [],
    intent: null,
    strategy: "none",
    provider: null,
    model: null,
  });
  const [contextItems, setContextItems] = useState<ReviewContextItem[]>([]);
  const [forkDialog, setForkDialog] = useState<{
    reviewId: string;
    items: ReviewContextItem[];
    preview: ForkContextPreview | null;
    error: string | null;
    loading: boolean;
    starting: boolean;
    clearDraft: boolean;
    requestId: number;
  } | null>(null);
  const forkPreviewRequestRef = useRef(0);
  const [contextDraftLoaded, setContextDraftLoaded] = useState(false);
  const [contextDraftError, setContextDraftError] = useState<string | null>(null);
  const contextDraftSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [groupId, setGroupId] = useState<string | null>(null);
  const [newPath, setNewPath] = useState("");
  const [pathCheck, setPathCheck] = useState<PathCheck | null>(null);
  const [adding, setAdding] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  // Bumped to preview the same selection again after Start found it changed.
  const [previewRound, setPreviewRound] = useState(0);
  const [groupDialogOpen, setGroupDialogOpen] = useState(false);
  const [groupName, setGroupName] = useState("");
  const [groupPaths, setGroupPaths] = useState<string[]>([]);
  const [groupError, setGroupError] = useState<string | null>(null);
  const [specText, setSpecText] = useState("");
  const [excludeText, setExcludeText] = useState("");
  const [filesOpen, setFilesOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mapRepoPath, setMapRepoPath] = useState<string | null>(null);
  const [contextRepoPath, setContextRepoPath] = useState<string | null>(null);
  const [inspectTarget, setInspectTarget] = useState<{ repoId: string; relPath: string } | null>(null);
  const [inspectEntry, setInspectEntry] = useState<FileEntry | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const fileDiffCacheRef = useRef<Record<string, FileEntry>>({});
  const [prs, setPrs] = useState<PrPreview[]>([]);
  const prMode = prs.length > 0;
  const [targetTab, setTargetTab] = useState<"repos" | "prs" | "explore" | "recent">("repos");
  const [repoQuery, setRepoQuery] = useState("");
  useEffect(() => {
    if (prMode) setTargetTab("prs");
  }, [prMode]);
  const openRecentReview = recent.find((item) => item.open) ?? null;
  const visibleRepos = useMemo(() => {
    const q = repoQuery.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter(
      (r) => r.name.toLowerCase().includes(q) || (r.branch ?? "").toLowerCase().includes(q)
    );
  }, [repoQuery, repos]);
  // A repeat lookup replaces the card, so a PR that gained commits is counted again.
  const addPr = (pr: PrPreview) =>
    setPrs((list) => (list.some((p) => p.url === pr.url) ? list.map((p) => (p.url === pr.url ? pr : p)) : [...list, pr]));
  const removePr = (url: string) => setPrs((list) => list.filter((p) => p.url !== url));
  const [pickingPrs, setPickingPrs] = useState<string[]>([]);
  const pickingRef = useRef(new Set<string>());
  const inspectSeqRef = useRef(0);
  const [confirmDeleteGroupId, setConfirmDeleteGroupId] = useState<string | null>(null);
  const [doctorOpen, setDoctorOpen] = useState(false);
  const availableProviderCount = (context?.providers ?? []).filter((p) => p.available).length;
  const totalProviderCount = context?.providers.length ?? 0;
  const pickPrUrl = async (url: string) => {
    if (pickingRef.current.has(url)) return;
    pickingRef.current.add(url);
    setPickingPrs([...pickingRef.current]);
    setStartError(null);
    try {
      addPr(await api.lookupPr(url, null));
    } catch (err) {
      setStartError(message(err));
    } finally {
      pickingRef.current.delete(url);
      setPickingPrs([...pickingRef.current]);
    }
  };

  const patchRow = useCallback((path: string, patch: Partial<RowState>) => {
    setRows((prev) => ({ ...prev, [path]: { ...(prev[path] ?? emptyRow()), ...patch } }));
  }, []);

  const selectRepo = useCallback(
    async (path: string) => {
      patchRow(path, { selected: true, loading: true, error: null });
      try {
        const detail = await api.inspectRepo(path);
        patchRow(path, { detail, scope: detail.default_scope, loading: false, sizeKey: null });
      } catch (err) {
        patchRow(path, { loading: false, error: message(err) });
      }
    },
    [api, patchRow]
  );

  const loadRecent = useCallback((query: string) => {
    recentQueryRef.current = query;
    const requestId = ++recentRequestRef.current;
    api.listRecent(query).then(
      (items) => {
        if (requestId === recentRequestRef.current) setRecent(items);
      },
      (err) => {
        if (requestId === recentRequestRef.current) setStartError(message(err));
      }
    );
  }, [api]);

  const reloadRecent = useCallback(() => loadRecent(recentQueryRef.current), [loadRecent]);

  useEffect(() => {
    let alive = true;
    const recentRequestId = ++recentRequestRef.current;
    Promise.all([api.getContext(), api.listRepos(), api.listGroups(), api.listRecent()]).then(
      ([ctx, repoList, groupList, recentList]) => {
        if (!alive) return;
        setContext(ctx);
        setRepos(repoList);
        setGroups(groupList);
        if (recentRequestId === recentRequestRef.current) setRecent(recentList);
        const initialExcludes = ctx.defaults.exclude_globs ?? [];
        setOptions({ ...ctx.defaults, ...initialAnalysis(ctx) });
        setSpecText(ctx.defaults.spec_paths.join(", "));
        setExcludeText(initialExcludes.join(", "));
        if (ctx.cwd_repo) void selectRepo(ctx.cwd_repo);
      },
      (err) => alive && setLoadError(message(err))
    );
    return () => {
      alive = false;
    };
  }, [api, selectRepo]);

  const skipNextDraftSaveRef = useRef(false);

  useEffect(() => {
    let alive = true;
    api.getContextDraft().then(
      (savedItems) => {
        if (!alive) return;
        skipNextDraftSaveRef.current = true;
        setContextItems((current) => [...savedItems, ...current]);
        setContextDraftLoaded(true);
      },
      (err) => {
        if (!alive) return;
        setContextDraftError(message(err));
        setContextDraftLoaded(true);
      }
    );
    return () => {
      alive = false;
    };
  }, [api]);

  useEffect(() => {
    if (!contextDraftLoaded) return;
    if (skipNextDraftSaveRef.current) {
      skipNextDraftSaveRef.current = false;
      return;
    }
    let alive = true;
    const snapshot = [...contextItems];
    const timer = setTimeout(() => {
      const save = contextDraftSaveQueueRef.current
        .catch(() => undefined)
        .then(() => api.saveContextDraft(snapshot))
        .then(() => undefined);
      contextDraftSaveQueueRef.current = save;
      void save.then(
        () => alive && setContextDraftError(null),
        (err) => alive && setContextDraftError(message(err))
      );
    }, 300);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [api, contextDraftLoaded, contextItems]);

  useEffect(
    () => onIdeContextItem((item) => {
      setContextItems((items) => [...items, item]);
    }),
    []
  );

  // Live counts: one request per ticked repository whose scope changed, after a short pause.
  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const [path, row] of Object.entries(rows)) {
      if (!row.selected || !row.scope) continue;
      const key = scopeKey(row.scope);
      if (row.sizeKey === key) continue;
      const scope = row.scope;
      timers.push(
        setTimeout(() => {
          patchRow(path, { sizeKey: key, sizing: true, size: null, sizeError: null });
          api.previewRepo(path, scope).then(
            (size) =>
              setRows((prev) =>
                prev[path]?.sizeKey === key ? { ...prev, [path]: { ...prev[path], size, sizing: false } } : prev
              ),
            (err) =>
              setRows((prev) =>
                prev[path]?.sizeKey === key
                  ? { ...prev, [path]: { ...prev[path], sizing: false, sizeError: message(err) } }
                  : prev
              )
          );
        }, 300)
      );
    }
    return () => timers.forEach((t) => clearTimeout(t));
  }, [api, rows, patchRow]);

  const included = useMemo(
    () => repos.filter((r) => isIncludable(rows[r.path])).map((r) => r.path),
    [repos, rows]
  );
  // A PR review sets the repository rows aside, so their state does not block it.
  const busy = !prMode && Object.values(rows).some((r) => r.selected && (r.loading || isPending(r)));
  const failed = !prMode && Object.values(rows).some((r) => r.selected && Boolean(r.error || r.sizeError));
  const isAi = options.strategy !== "none";
  const providerName = resolveProvider(context, options.provider);

  const startRepos = useMemo(
    () => (prMode ? [] : included.map((path) => ({ path, scope: rows[path].scope as ScopeChoice }))),
    [prMode, included, rows]
  );
  // Like a repository row, a PR with no changed files is left out.
  const prUrls = useMemo(() => prs.filter((p) => p.files > 0).map((p) => p.url), [prs]);
  const hasTarget = prMode
    ? prUrls.length > 0
    : included.length > 0 || options.spec_paths.length > 0 || contextItems.length > 0;
  const excludeGlobs = useMemo(() => parseExcludeInput(excludeText), [excludeText]);
  const targetPreviewKey = useMemo(
    () =>
      JSON.stringify({
        repos: startRepos,
        prs: prUrls,
        spec_paths: options.spec_paths,
        context_items: contextItems,
      }),
    [startRepos, prUrls, options.spec_paths, contextItems]
  );
  // Only the collected data keys the preview; intent, provider and model are shown from local state.
  const previewKey = JSON.stringify({
    repos: startRepos,
    prs: prUrls,
    spec_paths: options.spec_paths,
    ...(contextItems.length > 0 ? { context_items: contextItems } : {}),
    ...(excludeGlobs.length > 0 ? { exclude_globs: excludeGlobs } : {}),
  } satisfies PreviewRequest);
  // Consent covers exactly what the summary showed, so AI Start needs a preview of this exact selection.
  const current = preview?.key === previewKey ? preview : null;
  const sameTargetPreview =
    preview?.targetKey === targetPreviewKey && preview.data ? preview.data : null;
  const previewUpdating = Boolean(
    sameTargetPreview && !current && (isAi || filesOpen) && hasTarget && !busy && !failed
  );
  const hasSameTargetPreviewRef = useRef(false);
  hasSameTargetPreviewRef.current = Boolean(sameTargetPreview);
  const basePreviewFiles = useMemo(
    () => current?.data?.files ?? sameTargetPreview?.files ?? [],
    [current, sameTargetPreview]
  );
  const knownRepoIds = useMemo(
    () => new Set(basePreviewFiles.map((f) => f.repo_id)),
    [basePreviewFiles]
  );
  const previewFiles = useMemo(() => {
    if (current?.data?.files) return current.data.files;
    if (!sameTargetPreview?.files) return [];
    return sameTargetPreview.files.map((file) => ({
      ...file,
      excluded: matchesLocalExclude(file, excludeGlobs, knownRepoIds),
    }));
  }, [current, sameTargetPreview, excludeGlobs, knownRepoIds]);
  const multiRepoPreview = knownRepoIds.size > 1;
  const excludedFileCount = previewFiles.filter((f) => f.excluded).length;
  const allExcluded =
    (Boolean(current?.data) &&
      (current?.data?.repos.length ?? 0) > 0 &&
      (current?.data?.repos.every((r) => r.files === 0) ?? false)) ||
    (previewFiles.length > 0 && excludedFileCount === previewFiles.length);
  const request: StartRequest = useMemo(() => {
    const base: StartRequest = {
      ...options,
      // An AI run sends exactly the provider the button names, never "auto" or null.
      provider: isAi ? providerName : options.provider,
      repos: startRepos,
      prs: prUrls,
      // A PR run must not overwrite a group's remembered options.
      group_id: prMode ? null : groupId,
      fingerprint: isAi ? current?.data?.fingerprint ?? null : null,
      ...(contextItems.length > 0 ? { context_items: contextItems } : {}),
    };
    if (excludeGlobs.length > 0) base.exclude_globs = excludeGlobs;
    else delete base.exclude_globs;
    if (!base.effort) delete base.effort;
    return base;
  }, [options, isAi, providerName, startRepos, prUrls, prMode, groupId, current, excludeGlobs, contextItems]);
  const canStart =
    hasTarget &&
    (contextDraftLoaded || contextDraftError !== null) &&
    !busy &&
    !failed &&
    !starting &&
    !allExcluded &&
    (!isAi || (providerName !== null && Boolean(current?.data)));

  // What leaves the machine, shown before the Start button that consents to it.
  useEffect(() => {
    if ((!isAi && !filesOpen) || !hasTarget || busy || failed) return;
    let alive = true;
    const req = JSON.parse(previewKey) as PreviewRequest;
    const delayMs = hasSameTargetPreviewRef.current ? 150 : 500;
    const timer = setTimeout(() => {
      api.previewStart(req).then(
        (data) => alive && setPreview({ key: previewKey, targetKey: targetPreviewKey, data }),
        (err) => alive && setPreview({ key: previewKey, targetKey: targetPreviewKey, error: message(err) })
      );
    }, delayMs);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [api, isAi, filesOpen, hasTarget, busy, failed, previewKey, targetPreviewKey, previewRound]);

  // Live check of a typed path before Add commits it.
  useEffect(() => {
    const path = newPath.trim();
    if (!path) {
      setPathCheck(null);
      return;
    }
    let alive = true;
    setPathCheck({ path, status: "checking", text: "checking…" });
    const timer = setTimeout(async () => {
      try {
        const detail = await api.inspectRepo(path);
        const head = `git repository · branch ${detail.branch ?? "detached"}`;
        try {
          const size = await api.previewRepo(path, detail.default_scope);
          if (alive) setPathCheck({ path, status: "ok", text: `${head} · ${scopeCount(detail.default_scope, size.files)}` });
        } catch (err) {
          if (alive) setPathCheck({ path, status: "error", text: `${head} · could not count changes: ${message(err)}` });
        }
      } catch (err) {
        if (alive) setPathCheck({ path, status: "error", text: message(err) });
      }
    }, 400);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [api, newPath]);

  const toggle = (path: string, selected: boolean) => {
    setGroupId(null);
    if (selected) void selectRepo(path);
    else patchRow(path, { selected: false });
  };

  const pickGroup = (group: GroupItem) => {
    setGroupId(group.id);
    setRows((prev) => {
      const next: Record<string, RowState> = {};
      for (const [path, row] of Object.entries(prev)) next[path] = { ...row, selected: false };
      return next;
  });
    group.repo_paths.forEach((path) => void selectRepo(path));
    const last = group.last_options;
    if (last) {
      const given = context?.flags_given;
      setOptions((o) => {
        const next = {
          ...o,
          spec_paths: last.spec_paths,
          strategy: given?.strategy ? o.strategy : last.strategy,
          provider: given?.provider ? o.provider : last.provider,
        };
        if (!given?.strategy && next.strategy !== "none" && !resolveProvider(context, next.provider)) next.strategy = "none";
        return next;
      });
      setSpecText(last.spec_paths.join(", "));
    }
  };

  const toggleFileExcluded = (item: PreviewFileItem) => {
    const scopedPattern = `${item.repo_id}:${item.rel_path}`;
    const candidate = multiRepoPreview ? scopedPattern : item.rel_path;
    const negPlain = `!${item.rel_path}`;
    const negScoped = `!${scopedPattern}`;
    const negRepo = `!${item.repo_id}:${item.rel_path}`;
    const negRepoAlt = `${item.repo_id}:!${item.rel_path}`;
    const exactPositive = new Set([item.rel_path, scopedPattern]);
    const negSet = new Set([negPlain, negScoped, negRepo, negRepoAlt]);

    if (item.excluded) {
      const hadExact = excludeGlobs.some((pat) => exactPositive.has(pat));
      const cleaned = excludeGlobs.filter(
        (pat) => !exactPositive.has(pat) && !negSet.has(pat)
      );
      const hasBroadPositive = cleaned.some(
        (pat) => !pat.startsWith("!") && (/[*?[\]]/.test(pat) || pat.startsWith("@"))
      );
      const next =
        !hadExact || hasBroadPositive ? [...cleaned, `!${candidate}`] : cleaned;
      setExcludeText(next.join(", "));
    } else {
      const hadNegation = excludeGlobs.some((pat) => negSet.has(pat));
      if (hadNegation) {
        const cleaned = excludeGlobs.filter((pat) => !negSet.has(pat));
        const hasBroadPositive = cleaned.some(
          (pat) => !pat.startsWith("!") && (/[*?[\]]/.test(pat) || pat.startsWith("@"))
        );
        const next = hasBroadPositive ? cleaned : [...cleaned, candidate];
        setExcludeText(next.join(", "));
      } else {
        const next = excludeGlobs.includes(candidate)
          ? excludeGlobs
          : [...excludeGlobs, candidate];
        setExcludeText(next.join(", "));
      }
    }
  };

  const toggleFolderExcluded = (folder: FolderNode<PreviewFileItem>, exclude: boolean) => {
    const folderGlob = !folder.dirPath
      ? `${folder.repoId}:**`
      : multiRepoPreview
      ? `${folder.repoId}:${folder.dirPath}/**`
      : `${folder.dirPath}/**`;
    const childPatterns = new Set<string>();
    for (const f of folder.files) {
      childPatterns.add(f.rel_path);
      childPatterns.add(`${f.repo_id}:${f.rel_path}`);
      childPatterns.add(`!${f.rel_path}`);
      childPatterns.add(`!${f.repo_id}:${f.rel_path}`);
      childPatterns.add(`${f.repo_id}:!${f.rel_path}`);
    }
    const ownGlobs = new Set<string>([
      folderGlob,
      folder.dirPath ? `${folder.dirPath}/**` : "**",
      folder.dirPath ? `${folder.repoId}:${folder.dirPath}/**` : `${folder.repoId}:**`,
      `!${folderGlob}`,
      folder.dirPath ? `!${folder.dirPath}/**` : "!**",
      folder.dirPath ? `!${folder.repoId}:${folder.dirPath}/**` : `!${folder.repoId}:**`,
      folder.dirPath ? `${folder.repoId}:!${folder.dirPath}/**` : `${folder.repoId}:!**`,
    ]);
    const cleaned = excludeGlobs.filter(
      (pat) => !childPatterns.has(pat) && !ownGlobs.has(pat)
    );

    const enclosingGlobs = new Set<string>(["**", `${folder.repoId}:**`]);
    if (folder.dirPath) {
      const parts = folder.dirPath.split("/");
      for (let i = 1; i < parts.length; i += 1) {
        const parent = parts.slice(0, i).join("/");
        enclosingGlobs.add(`${parent}/**`);
        enclosingGlobs.add(`${folder.repoId}:${parent}/**`);
      }
    }
    const coveredByParent = cleaned.some(
      (pat) => enclosingGlobs.has(pat) || pat.startsWith("@")
    );

    if (exclude) {
      const next = coveredByParent ? cleaned : [...cleaned, folderGlob];
      setExcludeText(next.join(", "));
    } else {
      const next = coveredByParent ? [...cleaned, `!${folderGlob}`] : cleaned;
      setExcludeText(next.join(", "));
    }
  };

  const onlyFileExcluded = (item: PreviewFileItem) => {
    const candidate = multiRepoPreview ? `${item.repo_id}:${item.rel_path}` : item.rel_path;
    setExcludeText(`**, !${candidate}`);
  };

  const setAllFilesExcluded = (excludeAll: boolean) => {
    setExcludeText(excludeAll ? "**" : "");
  };

  const inspectFile = useCallback(
    async (file: PreviewFileItem) => {
      const seq = ++inspectSeqRef.current;
      setInspectTarget({ repoId: file.repo_id, relPath: file.rel_path });
      setInspectError(null);
      const cacheKey = `${targetPreviewKey}::${file.repo_id}:${file.rel_path}`;
      const cached = fileDiffCacheRef.current[cacheKey];
      if (cached) {
        setInspectEntry(cached);
        setInspectLoading(false);
        return;
      }
      setInspectEntry(null);
      if (!api.previewFileDiff) {
        setInspectError("File diff inspection is not available.");
        setInspectLoading(false);
        return;
      }
      setInspectLoading(true);
      try {
        const resp = await api.previewFileDiff({
          repos: startRepos,
          prs: prUrls,
          repo_id: file.repo_id,
          rel_path: file.rel_path,
        });
        fileDiffCacheRef.current[cacheKey] = resp.file;
        if (seq !== inspectSeqRef.current) return;
        setInspectEntry(resp.file);
      } catch (err) {
        if (seq !== inspectSeqRef.current) return;
        setInspectError(message(err));
      } finally {
        if (seq === inspectSeqRef.current) {
          setInspectLoading(false);
        }
      }
    },
    [api, targetPreviewKey, startRepos, prUrls]
  );

  const inspectingPreviewFile = useMemo(() => {
    if (!inspectTarget) return null;
    return (
      previewFiles.find(
        (f) => f.repo_id === inspectTarget.repoId && f.rel_path === inspectTarget.relPath
      ) ?? null
    );
  }, [inspectTarget, previewFiles]);

  const pathOk = pathCheck?.status === "ok" && pathCheck.path === newPath.trim();
  const addRepo = async () => {
    const path = newPath.trim();
    if (!pathOk || adding) return;
    setAdding(true);
    try {
      const repo = await api.addRepo(path);
      setRepos((prev) => (prev.some((r) => r.path === repo.path) ? prev : [...prev, repo]));
      setNewPath("");
      void selectRepo(repo.path);
    } catch (err) {
      setPathCheck({ path, status: "error", text: message(err) });
    } finally {
      setAdding(false);
    }
  };

  const forgetRepo = async (path: string) => {
    setStartError(null);
    try {
      await api.forgetRepo(path);
      setRepos((prev) => prev.filter((r) => r.path !== path));
      setRows((prev) => {
        const next = { ...prev };
        delete next[path];
        return next;
      });
      setGroups(await api.listGroups());
    } catch (err) {
      setStartError(message(err));
    }
  };

  const start = async () => {
    setStarting(true);
    setStartError(null);
    try {
      const { review_id } = await api.start(request);
      if (contextDraftLoaded) {
        skipNextDraftSaveRef.current = true;
        setContextItems([]);
        try {
          await contextDraftSaveQueueRef.current.catch(() => undefined);
          await api.saveContextDraft([]);
        } catch {
          // Best-effort draft cleanup must not block opening the created review.
        }
      }
      navigate(reviewUrl(review_id));
      const reqId = ++recentRequestRef.current;
      api.listRecent(recentQueryRef.current).then(
        (items) => {
          if (reqId === recentRequestRef.current) setRecent(items);
        },
        () => {}
      );
      setStarting(false);
    } catch (err) {
      // Another 409 (an analysis already running) is reported as it is.
      if (err instanceof HttpError && err.status === 409 && err.message === "changed since preview") {
        setPreview(null);
        setPreviewRound((n) => n + 1);
        setStartError("The selection changed since the summary was shown. Check the new summary and start again.");
      } else {
        setStartError(message(err));
      }
      setStarting(false);
    }
  };

  const previewContextFork = useCallback(async (
    reviewId: string,
    items: ReviewContextItem[],
    clearDraft: boolean
  ) => {
    if (items.length === 0) return;
    const requestId = ++forkPreviewRequestRef.current;
    setForkDialog({
      reviewId,
      items: [...items],
      preview: null,
      error: null,
      loading: true,
      starting: false,
      clearDraft,
      requestId,
    });
    try {
      const preview = await api.previewContextFork(reviewId, items);
      setForkDialog((current) =>
        current?.requestId === requestId
          ? { ...current, preview, loading: false }
          : current
      );
    } catch (err) {
      setForkDialog((current) =>
        current?.requestId === requestId
          ? { ...current, error: message(err), loading: false }
          : current
      );
    }
  }, [api]);

  useEffect(
    () => onIdeContextFork(({ reviewId, item }) => {
      void previewContextFork(reviewId, [item], false);
    }),
    [previewContextFork]
  );

  const startContextFork = async () => {
    const preview = forkDialog?.preview;
    if (!forkDialog || !preview) return;
    const current = forkDialog;
    setForkDialog({ ...current, starting: true, error: null });
    try {
      const { review_id } = await api.startContextFork(
        current.reviewId,
        current.items,
        preview.preview.fingerprint
      );
      if (current.clearDraft) {
        skipNextDraftSaveRef.current = true;
        setContextItems([]);
        try {
          await contextDraftSaveQueueRef.current.catch(() => undefined);
          await api.saveContextDraft([]);
        } catch {
          // Best-effort draft cleanup must not block opening the created review version.
        }
      }
      navigate(reviewUrl(review_id));
      setForkDialog(null);
      const reqId = ++recentRequestRef.current;
      api.listRecent(recentQueryRef.current).then(
        (items) => {
          if (reqId === recentRequestRef.current) setRecent(items);
        },
        () => {}
      );
    } catch (err) {
      setForkDialog((dialog) =>
        dialog?.requestId === current.requestId
          ? { ...dialog, starting: false, error: message(err) }
          : dialog
      );
    }
  };

  const resume = async (id: string) => {
    setStartError(null);
    try {
      await api.refreshReview(id);
      navigate(reviewUrl(id));
    } catch (err) {
      setStartError(message(err));
    }
  };

  const closeReview = async (id: string) => {
    setStartError(null);
    try {
      await api.closeReview(id);
      reloadRecent();
    } catch (err) {
      setStartError(message(err));
    }
  };

  const renameRecent = async (id: string, title: string) => {
    setStartError(null);
    try {
      await api.renameRecent(id, title);
      reloadRecent();
    } catch (err) {
      setStartError(message(err));
    }
  };

  const deleteRecent = async (id: string) => {
    setStartError(null);
    try {
      await api.deleteRecent(id);
      reloadRecent();
    } catch (err) {
      setStartError(message(err));
    }
  };

  const closeGroupDialog = () => {
    setGroupDialogOpen(false);
    setGroupError(null);
  };

  const saveGroup = async () => {
    setGroupError(null);
    try {
      const group = await api.createGroup(groupName, groupPaths);
      setGroups((prev) => [...prev, group].sort((a, b) => a.name.localeCompare(b.name)));
      setGroupDialogOpen(false);
      setGroupName("");
      setGroupPaths([]);
    } catch (err) {
      setGroupError(message(err));
    }
  };

  const deleteGroup = async (group: GroupItem) => {
    setConfirmDeleteGroupId(null);
    setStartError(null);
    try {
      await api.deleteGroup(group.id);
      setGroups((prev) => prev.filter((g) => g.id !== group.id));
      if (groupId === group.id) setGroupId(null);
    } catch (err) {
      setStartError(message(err));
    }
  };

  const startRef = useRef<() => void>(() => {});
  startRef.current = () => {
    if (canStart) void start();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.defaultPrevented) return;
      const active = document.activeElement;
      const idle = (el: unknown) => el == null || el === document.body || el === document;
      if (!idle(active) || !idle(e.target)) return;
      startRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const startLabel = isAi
    ? providerName
      ? `Start review and send to ${providerName}`
      : "No AI provider found"
    : "Start review (offline)";

  return (
    <main className="flex min-h-screen flex-col bg-slate-50 text-slate-900">
      <header className="sticky top-0 z-20 flex items-center justify-between gap-3 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-4 py-1.5 shadow-2xs">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-slate-200 bg-slate-50">
            <img src={logoUrl} alt="" className="h-5 w-5" />
          </span>
          <span className="font-mono text-xs font-semibold text-slate-900">hunkweave</span>
          <span className="text-slate-300" aria-hidden="true">/</span>
          <h1 className="truncate text-sm font-semibold text-slate-900">
            What do you want to review?
          </h1>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            aria-label="Try Demo Review"
            title="Explore an interactive multi-file demo review with zero setup"
            onClick={() => navigate(`/r/${DEMO_REVIEW_ID}`)}
            className="inline-flex h-7 items-center gap-1.5 rounded border border-[var(--hw-accent)]/40 bg-[var(--hw-accent-soft)] px-2.5 text-xs font-medium text-[var(--hw-accent-text)] hover:border-[var(--hw-accent)]"
          >
            <IconLayers className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Try Demo</span>
          </button>

          <button
            type="button"
            aria-label="Setup Doctor"
            title="Check Offline AST, AI CLIs, and IDE Bridge readiness"
            onClick={() => setDoctorOpen(true)}
            className="inline-flex h-7 items-center gap-1.5 rounded border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
          >
            <IconShield className="h-3.5 w-3.5 text-emerald-600" />
            <span className="hidden md:inline">
              {totalProviderCount > 0 && availableProviderCount > 0
                ? `${availableProviderCount}/${totalProviderCount} AI · Doctor`
                : "Offline Ready · Doctor"}
            </span>
          </button>

          <button
            type="button"
            aria-label="Settings"
            title="Settings & appearance"
            onClick={() => setSettingsOpen(true)}
            className="inline-flex h-7 items-center gap-1.5 rounded border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
          >
            <IconSliders className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Settings</span>
          </button>
        </div>
      </header>

      {openRecentReview && (
        <div
          data-testid="open-review-strip"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-accent-soft)] px-4 py-1.5 text-xs text-[var(--hw-accent-text)]"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Spinner size="xs" className="text-[var(--hw-accent-text)]" />
            <span className="truncate">
              Open review: <strong className="font-semibold">{openRecentReview.title}</strong>
              {openRecentReview.total != null && (
                <span className="ml-1.5 font-mono text-[11px] opacity-85">
                  ({openRecentReview.reviewed ?? 0}/{openRecentReview.total} reviewed)
                </span>
              )}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setTargetTab("recent")}
              className="rounded px-2 py-0.5 text-[11px] font-medium hover:bg-[var(--hw-card)]/60"
            >
              All recent ({recent.length})
            </button>
            <button
              type="button"
              aria-label="Resume open review"
              onClick={() => void resume(openRecentReview.id)}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--hw-accent)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)]"
            >
              <span>Continue</span>
              <IconArrowRight className="h-3 w-3" />
            </button>
          </div>
        </div>
      )}

      <div className="mx-auto w-full max-w-[1440px] flex-1 space-y-4 px-5 py-4">
        {loadError && (
          <div role="alert" className="rounded border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
            {loadError}
          </div>
        )}

        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
          <div className="min-w-0 space-y-3">
            <div className="flex flex-wrap items-center gap-1 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-chrome)] p-1 shadow-2xs" role="tablist" aria-label="Review source">
              <button
                type="button"
                role="tab"
                aria-selected={targetTab === "repos"}
                onClick={() => setTargetTab("repos")}
                className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  targetTab === "repos"
                    ? "bg-[var(--hw-card)] text-[var(--hw-accent-text)] shadow-2xs ring-1 ring-[var(--hw-border)]"
                    : "text-slate-600 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
                }`}
              >
                <IconFolder className="h-3.5 w-3.5" />
                <span>Repositories</span>
                <span className="rounded-full bg-[var(--hw-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
                  {repos.length}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={targetTab === "prs"}
                onClick={() => setTargetTab("prs")}
                className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  targetTab === "prs"
                    ? "bg-[var(--hw-card)] text-[var(--hw-accent-text)] shadow-2xs ring-1 ring-[var(--hw-border)]"
                    : "text-slate-600 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
                }`}
              >
                <IconGitPullRequest className="h-3.5 w-3.5" />
                <span>Pull requests</span>
                {prs.length > 0 && (
                  <span className="rounded-full bg-[var(--hw-accent-soft)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--hw-accent-text)]">
                    {prs.length}
                  </span>
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={targetTab === "explore"}
                onClick={() => setTargetTab("explore")}
                className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  targetTab === "explore"
                    ? "bg-[var(--hw-card)] text-[var(--hw-accent-text)] shadow-2xs ring-1 ring-[var(--hw-border)]"
                    : "text-slate-600 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
                }`}
              >
                <IconGitBranch className="h-3.5 w-3.5" />
                <span>Explore</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={targetTab === "recent"}
                onClick={() => setTargetTab("recent")}
                className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  targetTab === "recent"
                    ? "bg-[var(--hw-card)] text-[var(--hw-accent-text)] shadow-2xs ring-1 ring-[var(--hw-border)]"
                    : "text-slate-600 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
                }`}
              >
                <IconClock className="h-3.5 w-3.5" />
                <span>Recent</span>
                <span className="rounded-full bg-[var(--hw-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
                  {recent.length}
                </span>
                {openRecentReview && (
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 rounded-full bg-[var(--hw-accent)]"
                  />
                )}
              </button>
            </div>

            <section
              aria-label="Repositories"
              hidden={targetTab !== "repos"}
              className="space-y-2.5 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-4 shadow-2xs"
            >
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Repositories</h2>
                {repos.some((r) => !r.missing) && (
                  <div className="flex items-center gap-1">
                    {api.getRepoMap && (
                      <button
                        type="button"
                        onClick={() => {
                          const selected = Object.entries(rows).find(([p, st]) => st.selected && repos.some((r) => r.path === p && !r.missing))?.[0];
                          const fallback = repos.find((r) => !r.missing)?.path ?? null;
                          setMapRepoPath(selected ?? fallback);
                        }}
                        title="Explore Living Codebase Map"
                        className="inline-flex items-center gap-1 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-[var(--hw-subtle)]"
                      >
                        <IconGitBranch className="h-3 w-3 text-[var(--hw-accent-text)]" />
                        <span>Explore map</span>
                      </button>
                    )}
                    {api.getContextHealth && (
                      <button
                        type="button"
                        onClick={() => {
                          const selected = Object.entries(rows).find(([p, st]) => st.selected && repos.some((r) => r.path === p && !r.missing))?.[0];
                          const fallback = repos.find((r) => !r.missing)?.path ?? null;
                          setContextRepoPath(selected ?? fallback);
                        }}
                        title="Check Context Health & Docs Coverage"
                        className="inline-flex items-center gap-1 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-[var(--hw-subtle)]"
                      >
                        <IconBook className="h-3 w-3 text-[var(--hw-accent-text)]" />
                        <span>Context</span>
                      </button>
                    )}
                  </div>
                )}
                <span className="ml-auto flex flex-wrap items-center gap-1.5 text-xs">
                  {groups.map((g) => (
                    <span
                      key={g.id}
                      className={`inline-flex items-center rounded border ${
                        groupId === g.id ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)]" : "border-[var(--hw-border)] bg-[var(--hw-card)]"
                      }`}
                    >
                      <button type="button" onClick={() => pickGroup(g)} className="px-2 py-0.5 text-slate-800">
                        {g.name}
                      </button>
                      {confirmDeleteGroupId === g.id ? (
                        <span className="inline-flex items-center gap-1 border-l border-[var(--hw-border)] px-1.5 text-[11px]">
                          <span className="text-rose-700">Delete?</span>
                          <button
                            type="button"
                            aria-label={`Confirm delete group ${g.name}`}
                            onClick={() => void deleteGroup(g)}
                            className="rounded px-1 font-medium text-rose-700 hover:bg-rose-50"
                          >
                            Yes
                          </button>
                          <button
                            type="button"
                            aria-label={`Cancel delete group ${g.name}`}
                            onClick={() => setConfirmDeleteGroupId(null)}
                            className="rounded px-1 text-slate-500 hover:bg-slate-100"
                          >
                            No
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          aria-label={`Delete group ${g.name}`}
                          onClick={() => setConfirmDeleteGroupId(g.id)}
                          className="px-1 text-slate-400 hover:text-rose-700"
                        >
                          ×
                        </button>
                      )}
                    </span>
                  ))}
                  <button
                    type="button"
                    onClick={() => setGroupDialogOpen(true)}
                    disabled={repos.length === 0}
                    className="rounded border border-dashed border-slate-300 bg-white px-2 py-0.5 text-slate-600 hover:border-slate-400 hover:text-slate-900 disabled:opacity-40"
                  >
                    + Group
                  </button>
                </span>
              </div>

              {prMode && (
                <p className="text-xs text-amber-800">Reviewing pull requests — repository selections are set aside.</p>
              )}
              {repos.length >= 5 && (
                <Input
                  type="search"
                  aria-label="Filter repositories"
                  placeholder={`Filter ${repos.length} repositories…`}
                  value={repoQuery}
                  onChange={(e) => setRepoQuery(e.target.value)}
                  startIcon={<IconSearch className="h-3.5 w-3.5" />}
                  wrapperClassName="w-full"
                />
              )}

              <ul className="max-h-[58vh] space-y-1.5 overflow-y-auto">
                {visibleRepos.map((repo) => (
                  <RepoRow
                    key={repo.path}
                    repo={repo}
                    row={rows[repo.path]}
                    onToggle={(selected) => toggle(repo.path, selected)}
                    onScope={(scope) =>
                      patchRow(repo.path, { scope, size: null, sizeKey: null, sizing: false, sizeError: null })
                    }
                    onForget={() => void forgetRepo(repo.path)}
                    disabled={prMode}
                    onShowPrs={repo.missing ? undefined : () => api.listOpenPrs(repo.path)}
                    onPickPr={(url) => void pickPrUrl(url)}
                    onListCommits={
                      api.listRepoCommits
                        ? (opts) => api.listRepoCommits!(repo.path, opts)
                        : undefined
                    }
                    pickingPrs={pickingPrs}
                  />
                ))}
                {visibleRepos.length === 0 && repoQuery.trim() && (
                  <li className="rounded border border-dashed border-[var(--hw-border)] py-4 text-center text-xs text-slate-500">
                    No repositories match &ldquo;{repoQuery}&rdquo;.
                  </li>
                )}
              </ul>

              {context !== null && repos.length === 0 && (
                <div
                  data-testid="empty-repos-welcome"
                  className="rounded-lg border border-dashed border-[var(--hw-border-strong)] bg-[var(--hw-subtle)] p-4 text-xs text-slate-700"
                >
                  <div className="font-semibold text-slate-900">
                    Start reviewing in seconds — no AI setup required
                  </div>
                  <p className="mt-1 leading-relaxed text-slate-600">
                    Add a local Git repository below, or try the interactive demo. Offline AST
                    grouping, Ribbon/Split/Clean diffs, and Review Notes work out of the box.
                  </p>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => navigate(`/r/${DEMO_REVIEW_ID}`)}
                      className="inline-flex items-center gap-1.5 rounded-md bg-[var(--hw-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)]"
                    >
                      <IconLayers className="h-3.5 w-3.5" />
                      <span>Try Demo Review</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDoctorOpen(true)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-[var(--hw-subtle)]"
                    >
                      <IconShield className="h-3.5 w-3.5 text-emerald-600" />
                      <span>Open Setup Doctor</span>
                    </button>
                  </div>
                </div>
              )}

              <form
                className="flex flex-wrap items-center gap-2 pt-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  void addRepo();
                }}
              >
                <Input
                  aria-label="Repository path"
                  mono
                  value={newPath}
                  onChange={(e) => setNewPath(e.target.value)}
                  placeholder="/path/to/repository"
                  className="flex-1"
                />
                <button
                  type="submit"
                  disabled={!pathOk || adding}
                  className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-40"
                >
                  Add repository
                </button>
                {pathCheck && (
                  <span
                    data-testid="add-check"
                    className={`w-full text-xs ${
                      pathCheck.status === "ok"
                        ? "text-emerald-700"
                        : pathCheck.status === "error"
                        ? "text-rose-700"
                        : "text-slate-500"
                    }`}
                  >
                    {pathCheck.status === "ok" ? (
                      <span className="inline-flex items-center gap-1">
                        <IconCheck className="h-3.5 w-3.5" />
                        <span>{pathCheck.text}</span>
                      </span>
                    ) : (
                      pathCheck.text
                    )}
                  </span>
                )}
              </form>
            </section>

            <div
              hidden={targetTab !== "prs"}
              className="rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-4 shadow-2xs"
            >
              <PullRequests api={api} prs={prs} repos={repos} onAdd={addPr} onRemove={removePr} />
            </div>

            <div hidden={targetTab !== "explore"}>
              <ExploreCodebasePanel
                api={api}
                repos={repos}
                onOpenedReview={(id) => {
                  navigate(reviewUrl(id));
                  reloadRecent();
                }}
              />
            </div>

            <div hidden={targetTab !== "recent"}>
              <RecentReviews
                items={recent}
                onResume={(id) => void resume(id)}
                onClose={(id) => void closeReview(id)}
                canForkWithContext={contextItems.length > 0}
                onForkWithContext={(id) => void previewContextFork(id, contextItems, true)}
                onSearch={loadRecent}
                onRename={(id, title) => void renameRecent(id, title)}
                onDelete={(id) => void deleteRecent(id)}
              />
            </div>
          </div>

          <div className="min-w-0 space-y-4">
            {(contextItems.length > 0 || contextDraftError) && (
              <section aria-label="Added context" className="space-y-2 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-accent-soft)] p-4">
                <h2 className="text-sm font-semibold text-slate-900">Added context</h2>
                <p className="text-xs text-slate-600">Editor selections are captured from the current buffer, including unsaved edits.</p>
                {contextDraftError && (
                  <p role="alert" className="text-xs text-rose-700">
                    Saved context could not be synchronized: {contextDraftError}
                  </p>
                )}
                <ul className="space-y-2">
                  {contextItems.map((item, index) => (
                    <li key={`${item.name}-${index}`} className="rounded border border-[var(--hw-border)] bg-[var(--hw-card)] p-2">
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="truncate font-mono text-xs text-slate-800">{item.name}</span>
                        <button
                          type="button"
                          aria-label={`Remove context ${item.name}`}
                          onClick={() => setContextItems((items) => items.filter((_, i) => i !== index))}
                          className="text-xs text-slate-500 hover:text-rose-700"
                        >
                          Remove
                        </button>
                      </div>
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words text-[11px] text-slate-600">{item.content}</pre>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <AnalysisOptionsPanel
              context={context}
              options={options}
              onUpdateOptions={setOptions}
              isAi={isAi}
              providerName={providerName}
              current={current}
              sameTargetPreview={sameTargetPreview}
              hasTarget={hasTarget}
              allExcluded={allExcluded}
              excludeText={excludeText}
              onExcludeTextChange={setExcludeText}
              excludeGlobs={excludeGlobs}
              filesOpen={filesOpen}
              onToggleFilesOpen={() => setFilesOpen((v) => !v)}
              busy={busy}
              failed={failed}
              previewFiles={previewFiles}
              excludedFileCount={excludedFileCount}
              previewUpdating={previewUpdating}
              multiRepoPreview={multiRepoPreview}
              onToggleFileExcluded={toggleFileExcluded}
              onToggleFolderExcluded={toggleFolderExcluded}
              onOnlyFile={onlyFileExcluded}
              onSetAllExcluded={setAllFilesExcluded}
              onInspectFile={(file) => void inspectFile(file)}
              specText={specText}
              onSpecTextChange={setSpecText}
              fetchModels={api.getProviderModels}
            />
          </div>
        </div>

        <div className="sticky bottom-3 z-10 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-chrome)]/95 px-4 py-2.5 shadow-md backdrop-blur-xs">
          {startError ? (
            <span role="alert" className="min-w-0 flex-1 text-xs text-rose-700">
              {startError}
            </span>
          ) : (
            <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-xs text-slate-600">
              {isAi ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                  <IconLock className="h-3 w-3" />
                  <span>Sensitive files shielded</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--hw-border)] bg-[var(--hw-subtle)] px-2 py-0.5 text-[11px] font-medium text-slate-700">
                  <IconShield className="h-3 w-3" />
                  <span>100% local · offline</span>
                </span>
              )}
            </span>
          )}
          <button
            type="button"
            onClick={() => void start()}
            disabled={!canStart}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-[var(--hw-accent)] px-4 py-1.5 text-sm font-semibold text-[var(--hw-accent-btn-text)] transition hover:opacity-90 disabled:opacity-40"
          >
            <span>{starting ? "Starting…" : startLabel}</span>
            {!starting && <IconArrowRight className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      <StartSettingsDrawer open={settingsOpen} onClose={() => setSettingsOpen(false)} />

      <GroupDialog
        open={groupDialogOpen}
        repos={repos}
        groupName={groupName}
        groupPaths={groupPaths}
        groupError={groupError}
        onNameChange={setGroupName}
        onPathsChange={setGroupPaths}
        onSave={() => void saveGroup()}
        onClose={closeGroupDialog}
      />

      <FileDiffModal
        open={inspectTarget !== null}
        previewFile={inspectingPreviewFile}
        fileEntry={inspectEntry}
        loading={inspectLoading}
        error={inspectError}
        multiRepo={multiRepoPreview}
        onToggleExcluded={toggleFileExcluded}
        onClose={() => {
          setInspectTarget(null);
          setInspectEntry(null);
          setInspectError(null);
        }}
      />

      <Dialog
        open={forkDialog !== null}
        label="Create a review version with context"
        onClose={() => {
          if (!forkDialog?.starting) setForkDialog(null);
        }}
        className="w-full max-w-lg rounded-lg border border-slate-200 bg-white p-0 shadow-xl"
      >
        {forkDialog && (
          <section
            aria-labelledby="context-fork-title"
            className="w-full space-y-4 bg-white p-5"
          >
            <div>
              <h2 id="context-fork-title" className="text-base font-semibold text-slate-900">
                Create a review version with context
              </h2>
              <p className="mt-1 text-xs text-slate-600">
                This keeps the open review&apos;s exact diff snapshot. Working-tree changes made since it was collected will not be included.
              </p>
            </div>
            {forkDialog.loading && <LoadingState label="Preparing snapshot preview…" inline />}
            {forkDialog.error && <p role="alert" className="text-sm text-rose-700">{forkDialog.error}</p>}
            {forkDialog.preview && (
              <>
                <p className="text-sm font-medium text-slate-800">{forkDialog.preview.title}</p>
                <div className="rounded border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
                  <p>
                    {forkDialog.preview.preview.send.handwritten_files} changed files ·{" "}
                    {forkDialog.preview.preview.commit_subjects} commit subjects ·{" "}
                    {forkDialog.preview.preview.spec_names.length} context items
                  </p>
                  <p className="mt-1">
                    Strategy: {forkDialog.preview.strategy === "none" ? "offline" : forkDialog.preview.strategy}
                  </p>
                  <ul className="mt-2 max-h-32 list-disc space-y-1 overflow-auto pl-5">
                    {forkDialog.items.map((item, index) => <li key={`${item.name}-${index}`}>{item.name}</li>)}
                  </ul>
                </div>
                {forkDialog.preview.strategy !== "none" && (
                  <p className="text-xs text-amber-800">Creating this version will send the previewed snapshot and context to the configured AI provider.</p>
                )}
              </>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={forkDialog.starting}
                onClick={() => setForkDialog(null)}
                className="rounded border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!forkDialog.preview || forkDialog.loading || forkDialog.starting}
                onClick={() => void startContextFork()}
                className="rounded-md bg-[var(--hw-accent)] px-3 py-1.5 text-sm font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-40"
              >
                {forkDialog.starting
                  ? "Creating…"
                  : forkDialog.preview?.strategy === "none"
                    ? "Create version"
                    : "Create version & analyze"}
              </button>
            </div>
          </section>
        )}
      </Dialog>

      {api.getRepoMap && mapRepoPath && (
        <CodebaseMapDialog
          open={true}
          onClose={() => setMapRepoPath(null)}
          loadMap={() => api.getRepoMap!(mapRepoPath)}
        />
      )}

      {api.getContextHealth && contextRepoPath && (
        <ContextHealthDialog
          open={true}
          onClose={() => setContextRepoPath(null)}
          loadHealth={() => api.getContextHealth!(contextRepoPath)}
        />
      )}

      {doctorOpen && (
        <Suspense fallback={null}>
          <SetupDoctorDialog
            open={doctorOpen}
            onClose={() => setDoctorOpen(false)}
            context={context}
            repoCount={repos.length}
          />
        </Suspense>
      )}
    </main>
  );
}
