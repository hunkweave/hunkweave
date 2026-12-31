import { useCallback, useEffect, useRef, useState } from "react";
import {
  applyAnalysisEvent,
  createInitialWorkflowState,
  type AnalysisWorkflowState,
} from "../components/analysis/AnalysisProgressTree";
import type { HunkweaveApi } from "../lib/api";
import { parseExcludeInput } from "../lib/exclude";
import type { AnalysisProgress, ReviewPlan, SessionResponse } from "../types/api";

export function formatProgressLabel(progress: AnalysisProgress | null): string | null {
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

export interface UseAnalysisStreamArgs {
  api: HunkweaveApi;
  session: SessionResponse | null;
  setPlan: (plan: ReviewPlan | null) => void;
  loadSession: () => Promise<void>;
}

/** Manages review analysis configuration, SSE progress streaming, workflow state, and re-runs. */
export function useAnalysisStream({ api, session, setPlan, loadSession }: UseAnalysisStreamArgs) {
  const [strategy, setStrategy] = useState<string>("digest-ai");
  const [provider, setProvider] = useState<string>("auto");
  const [model, setModel] = useState<string>("");
  const [effort, setEffort] = useState<string>("");
  const [planInfo, setPlanInfo] = useState<{ strategy: string; provider: string } | null>(null);
  const [excludeGlobsInput, setExcludeGlobsInput] = useState("");
  const [analysisProgress, setAnalysisProgress] = useState<AnalysisProgress | null>(null);
  const [analysisRunning, setAnalysisRunning] = useState(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [activityLogs, setActivityLogs] = useState<string[]>([]);
  const [workflow, setWorkflow] = useState<AnalysisWorkflowState | null>(null);
  const [workflowExpanded, setWorkflowExpanded] = useState(true);

  const streamCleanupRef = useRef<(() => void) | null>(null);
  const activityLogRef = useRef<HTMLDivElement | null>(null);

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

  const stopStream = useCallback(() => {
    streamCleanupRef.current?.();
  }, []);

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
  }, [api, appendActivityLog, setPlan]);

  const syncAnalysisFromSession = useCallback(
    (resp: SessionResponse) => {
      setStrategy(resp.active_strategy || "digest-ai");
      setProvider(resp.active_provider || "auto");
      setModel(resp.active_model ?? "");
      setEffort(resp.active_effort ?? "");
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

  const runTarget = runTargetLabel(strategy, provider, session?.auto_provider);

  const handleRerun = useCallback(async () => {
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
      const trimmedEffort = effort.trim();
      const initialEffort = session?.active_effort ?? "";
      const effortChanged = trimmedEffort !== initialEffort;
      const resp = await api.rerunAnalysis({
        strategy,
        provider: sentProvider,
        ...(modelChanged ? { model: trimmedModel } : {}),
        ...(effortChanged ? { effort: trimmedEffort || "auto" } : {}),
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
  }, [
    analysisRunning,
    api,
    effort,
    excludeGlobsInput,
    loadSession,
    model,
    provider,
    runTarget,
    session,
    setPlan,
    startStream,
    strategy,
  ]);

  return {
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
    startStream,
    stopStream,
    syncAnalysisFromSession,
    handleRerun,
  };
}
