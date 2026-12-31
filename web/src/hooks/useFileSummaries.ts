import { useCallback, useEffect, useRef, useState } from "react";
import type { AiUsage, ExplainDepth } from "../types/api";

export interface FileSummaryState {
  loading: boolean;
  summary?: string;
  status?: string;
  cached?: boolean;
  usage?: AiUsage | null;
  error?: string;
}

import type { HunkweaveApi } from "../lib/api";
import { fileKey } from "../lib/diff";
export interface UseFileSummariesArgs {
  api: HunkweaveApi;
  explainProvider: string;
  explainModel: string;
  explainEffort?: string;
  depth?: ExplainDepth;
  onBeforeOpenSummary: () => void;
}

/** Manages on-demand per-file AI summaries and streaming drawer state. */
export function useFileSummaries({
  api,
  explainProvider,
  explainModel,
  explainEffort = "",
  depth = "guided",
  onBeforeOpenSummary,
}: UseFileSummariesArgs) {
  const [fileSummaries, setFileSummaries] = useState<Record<string, FileSummaryState>>({});
  const [activeSummaryFile, setActiveSummaryFile] = useState<{
    repoId: string;
    relPath: string;
  } | null>(null);
  const [fileSummaryStartedAt, setFileSummaryStartedAt] = useState<number | null>(null);

  const fileSummarySeqRef = useRef(0);
  const fileSummaryAbortRef = useRef<AbortController | null>(null);
  const fileSummariesRef = useRef(fileSummaries);
  fileSummariesRef.current = fileSummaries;

  useEffect(() => {
    return () => {
      fileSummaryAbortRef.current?.abort();
    };
  }, []);

  const handleSummarizeFile = useCallback(
    async (repoId: string, relPath: string, refresh = false) => {
      onBeforeOpenSummary();
      setActiveSummaryFile({ repoId, relPath });

      const key = fileKey(repoId, relPath);
      const existing = fileSummariesRef.current[key];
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
      const runtimeEffort = explainEffort.trim() || undefined;
      const reqBody = {
        repo_id: repoId,
        file_path: relPath,
        ...(runtimeProvider ? { provider: runtimeProvider } : {}),
        ...(runtimeModel ? { model: runtimeModel } : {}),
        ...(runtimeEffort ? { effort: runtimeEffort } : {}),
        ...(refresh ? { refresh: true } : {}),
        depth,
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
    [api, depth, explainEffort, explainModel, explainProvider, onBeforeOpenSummary]
  );

  const closeSummaryDrawer = useCallback(() => {
    fileSummaryAbortRef.current?.abort();
    setActiveSummaryFile(null);
  }, []);

  const clearActiveSummary = useCallback(() => {
    setActiveSummaryFile(null);
  }, []);

  const regenerateActiveSummary = useCallback(() => {
    if (activeSummaryFile) {
      void handleSummarizeFile(activeSummaryFile.repoId, activeSummaryFile.relPath, true);
    }
  }, [activeSummaryFile, handleSummarizeFile]);

  return {
    fileSummaries,
    activeSummaryFile,
    fileSummaryStartedAt,
    handleSummarizeFile,
    regenerateActiveSummary,
    closeSummaryDrawer,
    clearActiveSummary,
  };
}
