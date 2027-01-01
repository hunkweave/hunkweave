import { useCallback, useEffect, useRef, useState } from "react";
import type { RevBookApi } from "../lib/api";
import { fileKey } from "../lib/diff";
import {
  isIdeHost,
  onIdeDiagnosticsChanged,
  onIdeIndexingChanged,
  queryIdeCapabilities,
  queryIdeDefinition,
  queryIdeDiagnostics,
  queryIdeFolding,
  queryIdeHover,
  queryIdeHoverLink,
  queryIdeReferences,
} from "../lib/ideBridge";
import type {
  FoldRange,
  IdeCapabilitiesResponse,
  IdeDefinitionResponse,
  IdeDiagnostic,
  IdeHoverResponse,
  IdeReferencesResponse,
} from "../types/ideIntel";

const EMPTY_CAPS: IdeCapabilitiesResponse = {
  ide: "none",
  hover: false,
  definition: false,
  folding: false,
  diagnostics: false,
  references: false,
  nativeDiffEmbed: false,
};

export interface UseCodeIntelligenceArgs {
  api: RevBookApi;
  revision?: number;
}

/**
 * Shared client-side code intelligence store:
 * - Queries IDE host capabilities once when hosted in IntelliJ/VS Code.
 * - Lazily caches per-file folding ranges (IDE folding → Rust `/folding` fallback)
 *   and IDE diagnostics (errors & warnings).
 * - Provides cached on-demand `hover`, `definition`, and `references` lookups.
 */
function normalizeRepoRootKey(repoRoot: string): string {
  return repoRoot.replace(/[\\/]+$/, "");
}

const MAX_DIAG_INDEXING_RETRIES = 3;
const DIAG_INDEXING_RETRY_MS = 2500;

export function useCodeIntelligence({ api, revision = 0 }: UseCodeIntelligenceArgs) {
  const [capabilities, setCapabilities] = useState<IdeCapabilitiesResponse>(EMPTY_CAPS);
  const [capsLoaded, setCapsLoaded] = useState(false);
  const [ideIndexing, setIdeIndexing] = useState(false);
  const [foldRangesByFile, setFoldRangesByFile] = useState<
    Record<string, { ranges: FoldRange[]; source: "ide" | "ast" | "heuristic" }>
  >({});
  const [diagnosticsByFile, setDiagnosticsByFile] = useState<Record<string, IdeDiagnostic[]>>({});

  const attemptedFoldRef = useRef<Set<string>>(new Set());
  const attemptedDiagRef = useRef<Set<string>>(new Set());
  const fileKeysByPathRef = useRef<Map<string, Set<string>>>(new Map());
  const diagRetryCountRef = useRef<Map<string, number>>(new Map());
  const diagRetryTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const prevFoldCapRef = useRef(capabilities.folding);
  const prevDiagCapRef = useRef(capabilities.diagnostics);
  const hoverCacheRef = useRef<Map<string, IdeHoverResponse>>(new Map());
  const defCacheRef = useRef<Map<string, IdeDefinitionResponse>>(new Map());
  const refCacheRef = useRef<Map<string, IdeReferencesResponse>>(new Map());
  const prevRevisionRef = useRef(revision);

  const clearDiagRetryTimers = useCallback(() => {
    for (const timer of diagRetryTimersRef.current.values()) clearTimeout(timer);
    diagRetryTimersRef.current.clear();
  }, []);

  useEffect(() => {
    return () => {
      clearDiagRetryTimers();
    };
  }, [clearDiagRetryTimers]);

  // Reset caches when the review snapshot revision changes.
  useEffect(() => {
    if (prevRevisionRef.current === revision) return;
    prevRevisionRef.current = revision;
    clearDiagRetryTimers();
    setFoldRangesByFile({});
    setDiagnosticsByFile({});
    attemptedFoldRef.current.clear();
    attemptedDiagRef.current.clear();
    fileKeysByPathRef.current.clear();
    diagRetryCountRef.current.clear();
    hoverCacheRef.current.clear();
    defCacheRef.current.clear();
    refCacheRef.current.clear();
  }, [revision, clearDiagRetryTimers]);

  // Apply live diagnostic pushes from VS Code / JetBrains into diagnosticsByFile.
  useEffect(() => {
    if (!isIdeHost()) return;
    return onIdeDiagnosticsChanged((event) => {
      if (typeof event.indexing === "boolean") {
        setIdeIndexing(event.indexing);
        if (!event.indexing) {
          hoverCacheRef.current.clear();
          defCacheRef.current.clear();
          refCacheRef.current.clear();
        }
      }
      const pathKey = `${normalizeRepoRootKey(event.repoRoot)}::${event.relPath}`;
      const matchedKeys = fileKeysByPathRef.current.get(pathKey);
      if (!matchedKeys || matchedKeys.size === 0) return;
      if (!event.indexing) {
        for (const k of matchedKeys) {
          const timer = diagRetryTimersRef.current.get(k);
          if (timer) {
            clearTimeout(timer);
            diagRetryTimersRef.current.delete(k);
          }
          diagRetryCountRef.current.delete(k);
        }
      }
      setDiagnosticsByFile((prev) => {
        const next = { ...prev };
        for (const k of matchedKeys) {
          next[k] = event.diagnostics ?? [];
        }
        return next;
      });
    });
  }, []);

  // Track live IDE indexing (dumb mode) push events and clear stale caches when ready.
  useEffect(() => {
    if (!isIdeHost()) return;
    return onIdeIndexingChanged((indexing) => {
      setIdeIndexing(indexing);
      if (!indexing) {
        hoverCacheRef.current.clear();
        defCacheRef.current.clear();
        refCacheRef.current.clear();
      }
    });
  }, []);

  // Retry folding/diagnostics once if the host later reports those capabilities enabled.
  useEffect(() => {
    if (!prevFoldCapRef.current && capabilities.folding) {
      attemptedFoldRef.current.clear();
    }
    prevFoldCapRef.current = capabilities.folding;
    if (!prevDiagCapRef.current && capabilities.diagnostics) {
      attemptedDiagRef.current.clear();
    }
    prevDiagCapRef.current = capabilities.diagnostics;
  }, [capabilities.folding, capabilities.diagnostics]);

  useEffect(() => {
    if (!isIdeHost()) {
      setCapsLoaded(true);
      return;
    }
    let cancelled = false;
    queryIdeCapabilities({ timeoutMs: 2500 }).then(
      (res) => {
        if (cancelled) return;
        setCapabilities(res ?? EMPTY_CAPS);
        setIdeIndexing(Boolean(res?.indexing));
        setCapsLoaded(true);
      },
      () => {
        if (cancelled) return;
        setCapabilities(EMPTY_CAPS);
        setCapsLoaded(true);
      }
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const loadFileIntel = useCallback(
    (
      repoId: string,
      repoRoot: string | null | undefined,
      relPath: string,
      opts?: { skipDiagnostics?: boolean }
    ) => {
      if (!capsLoaded) return;
      const key = fileKey(repoId, relPath);
      const reqRev = prevRevisionRef.current;

      if (!attemptedFoldRef.current.has(key)) {
        attemptedFoldRef.current.add(key);
        const fetchAstFallback = () => {
          if (!api.getFileFolding) return;
          api
            .getFileFolding({ repo_id: repoId, file_path: relPath })
            .then((res) => {
              if (prevRevisionRef.current !== reqRev) return;
              setFoldRangesByFile((prev) => ({
                ...prev,
                [key]: {
                  ranges: res.ranges ?? [],
                  source: res.source === "ast" ? "ast" : "heuristic",
                },
              }));
            })
            .catch(() => {
              // Non-fatal: keep key marked attempted so failed files don't retry infinitely.
            });
        };

        if (capabilities.folding && repoRoot) {
          queryIdeFolding(repoRoot, relPath, { timeoutMs: 4000 })
            .then((res) => {
              if (prevRevisionRef.current !== reqRev) return;
              if (res && res.ranges.length > 0) {
                setFoldRangesByFile((prev) => ({
                  ...prev,
                  [key]: { ranges: res.ranges, source: "ide" },
                }));
              } else {
                fetchAstFallback();
              }
            })
            .catch(() => {
              if (prevRevisionRef.current !== reqRev) return;
              fetchAstFallback();
            });
        } else {
          fetchAstFallback();
        }
      }

      if (
        !opts?.skipDiagnostics &&
        capabilities.diagnostics &&
        repoRoot &&
        !attemptedDiagRef.current.has(key)
      ) {
        attemptedDiagRef.current.add(key);
        const pathKey = `${normalizeRepoRootKey(repoRoot)}::${relPath}`;
        let keySet = fileKeysByPathRef.current.get(pathKey);
        if (!keySet) {
          keySet = new Set();
          fileKeysByPathRef.current.set(pathKey, keySet);
        }
        keySet.add(key);

        const fetchDiagnostics = () => {
          queryIdeDiagnostics(repoRoot, relPath, { timeoutMs: 3000 })
            .then((res) => {
              if (prevRevisionRef.current !== reqRev) return;
              if (res) {
                setDiagnosticsByFile((prev) => ({
                  ...prev,
                  [key]: res.diagnostics ?? [],
                }));
                if (typeof res.indexing === "boolean") {
                  setIdeIndexing(res.indexing);
                }
                if (res.indexing) {
                  const retries = diagRetryCountRef.current.get(key) ?? 0;
                  if (retries < MAX_DIAG_INDEXING_RETRIES) {
                    diagRetryCountRef.current.set(key, retries + 1);
                    const prevTimer = diagRetryTimersRef.current.get(key);
                    if (prevTimer) clearTimeout(prevTimer);
                    const timer = setTimeout(() => {
                      diagRetryTimersRef.current.delete(key);
                      if (prevRevisionRef.current !== reqRev) return;
                      fetchDiagnostics();
                    }, DIAG_INDEXING_RETRY_MS);
                    diagRetryTimersRef.current.set(key, timer);
                  }
                } else {
                  diagRetryCountRef.current.delete(key);
                }
              }
            })
            .catch(() => {
              // Non-fatal: keep key marked attempted so failed files don't retry infinitely.
            });
        };
        fetchDiagnostics();
      }
    },
    [api, capabilities.diagnostics, capabilities.folding, capsLoaded]
  );

  const requestHover = useCallback(
    async (
      repoRoot: string,
      relPath: string,
      line: number,
      column: number
    ): Promise<IdeHoverResponse | null> => {
      if (!capabilities.hover) return null;
      const cacheKey = `${repoRoot}:${relPath}:${line}:${column}:${revision}`;
      const hit = hoverCacheRef.current.get(cacheKey);
      if (hit) return hit;
      const res = await queryIdeHover(repoRoot, relPath, line, column, { timeoutMs: 2500 }).catch(
        () => null
      );
      if (res?.indexing) {
        setIdeIndexing(true);
      } else if (res) {
        hoverCacheRef.current.set(cacheKey, res);
      }
      return res;
    },
    [capabilities.hover, revision]
  );

  const requestHoverLink = useCallback(
    async (
      repoRoot: string,
      relPath: string,
      line: number,
      column: number,
      link: string
    ): Promise<IdeHoverResponse | null> => {
      if (!capabilities.hover) return null;
      const cacheKey = `link:${repoRoot}:${relPath}:${line}:${column}:${link}:${revision}`;
      const hit = hoverCacheRef.current.get(cacheKey);
      if (hit) return hit;
      const res = await queryIdeHoverLink(repoRoot, relPath, line, column, link, {
        timeoutMs: 3000,
      }).catch(() => null);
      if (res?.indexing) {
        setIdeIndexing(true);
      } else if (res) {
        hoverCacheRef.current.set(cacheKey, res);
      }
      return res;
    },
    [capabilities.hover, revision]
  );

  const requestDefinition = useCallback(
    async (
      repoRoot: string,
      relPath: string,
      line: number,
      column: number
    ): Promise<IdeDefinitionResponse | null> => {
      if (!capabilities.definition) return null;
      const cacheKey = `${repoRoot}:${relPath}:${line}:${column}:${revision}`;
      const hit = defCacheRef.current.get(cacheKey);
      if (hit) return hit;
      const res = await queryIdeDefinition(repoRoot, relPath, line, column, {
        timeoutMs: 3000,
      }).catch(() => null);
      if (res?.indexing) {
        setIdeIndexing(true);
      } else if (res) {
        defCacheRef.current.set(cacheKey, res);
      }
      return res;
    },
    [capabilities.definition, revision]
  );

  const requestReferences = useCallback(
    async (
      repoRoot: string,
      relPath: string,
      line: number,
      column: number
    ): Promise<IdeReferencesResponse | null> => {
      if (!capabilities.references) return null;
      const cacheKey = `${repoRoot}:${relPath}:${line}:${column}:${revision}`;
      const hit = refCacheRef.current.get(cacheKey);
      if (hit) return hit;
      const res = await queryIdeReferences(repoRoot, relPath, line, column, {
        timeoutMs: 4500,
      }).catch(() => null);
      if (res?.indexing) {
        setIdeIndexing(true);
      } else if (res) {
        refCacheRef.current.set(cacheKey, res);
      }
      return res;
    },
    [capabilities.references, revision]
  );

  return {
    capabilities,
    ideIndexing,
    foldRangesByFile,
    diagnosticsByFile,
    loadFileIntel,
    requestHover,
    requestHoverLink,
    requestDefinition,
    requestReferences,
  };
}
