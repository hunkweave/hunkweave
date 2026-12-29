import { useCallback, useRef, useState } from "react";
import type { HunkweaveApi } from "../lib/api";
import type { FileEntry } from "../types/api";
import type { IdeReferencesResponse } from "../types/ideIntel";
import {
  AUTO_DOCK_THRESHOLD,
  buildUsageItemsFromBlast,
  buildUsageItemsFromIde,
  type UsageMatchItem,
  type UsagesFilter,
  type UsagesPlacement,
} from "../components/diff/UsagesPanel";

export interface UsagesAnchor {
  repoId: string | null;
  filePath: string;
  hunkId: string | null;
  line: number;
}

export interface OpenUsagesArgs {
  repoId: string | null;
  repoRoot: string | null;
  filePath: string;
  hunkId?: string | null;
  line: number;
  column?: number;
  symbol: string;
}

export interface UseUsagesPanelArgs {
  api: HunkweaveApi;
  ledgerFiles: FileEntry[];
  ideReferencesSupported: boolean;
  requestIdeReferences: (
    repoRoot: string,
    filePath: string,
    line: number,
    column: number
  ) => Promise<IdeReferencesResponse | null>;
}

/** Manages unified Hybrid Usages state shared across all diff views, Walkthrough, and AI Dock. */
export function useUsagesPanel({
  api,
  ledgerFiles,
  ideReferencesSupported,
  requestIdeReferences,
}: UseUsagesPanelArgs) {
  const [open, setOpen] = useState(false);
  const [symbol, setSymbol] = useState("");
  const [source, setSource] = useState<"ide" | "ast">("ide");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [matches, setMatches] = useState<UsageMatchItem[]>([]);
  const [anchor, setAnchor] = useState<UsagesAnchor | null>(null);
  const [placement, setPlacementState] = useState<UsagesPlacement>("inline");
  const [filter, setFilter] = useState<UsagesFilter>("all");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const reqSeqRef = useRef(0);
  const userChosePlacementRef = useRef(false);

  const setPlacement = useCallback((next: UsagesPlacement) => {
    userChosePlacementRef.current = true;
    setPlacementState(next);
  }, []);

  const closeUsages = useCallback(() => {
    reqSeqRef.current += 1;
    setOpen(false);
    setLoading(false);
  }, []);

  const openUsages = useCallback(
    async ({
      repoId,
      repoRoot,
      filePath,
      hunkId = null,
      line,
      column = 1,
      symbol: rawSymbol,
    }: OpenUsagesArgs) => {
      const seq = ++reqSeqRef.current;
      userChosePlacementRef.current = false;
      setOpen(true);
      setSymbol(rawSymbol);
      setAnchor({ repoId, filePath, hunkId, line });
      setLoading(true);
      setError(null);
      setTruncated(false);
      setFilter("all");
      setSearch("");
      setSelectedId(null);

      try {
        if (repoRoot && ideReferencesSupported) {
          const ideRes = await requestIdeReferences(repoRoot, filePath, line, column);
          if (seq !== reqSeqRef.current) return;
          if (ideRes) {
            const items = buildUsageItemsFromIde(ideRes, ledgerFiles, repoId);
            setSource("ide");
            setMatches(items);
            setTruncated(Boolean(ideRes.truncated));
            setSelectedId(items[0]?.id ?? null);
            if (!userChosePlacementRef.current && items.length > AUTO_DOCK_THRESHOLD) {
              setPlacementState("right");
            }
            setLoading(false);
            return;
          }
        }
        if (repoId && api.getCallSites) {
          const blast = await api.getCallSites({
            repo_id: repoId,
            file_path: filePath,
            symbol: rawSymbol,
          });
          if (seq !== reqSeqRef.current) return;
          const items = buildUsageItemsFromBlast(blast, ledgerFiles, repoId);
          setSource("ast");
          setSymbol(blast.symbol || rawSymbol);
          setMatches(items);
          setTruncated(Boolean(blast.truncated));
          setSelectedId(items[0]?.id ?? null);
          if (!userChosePlacementRef.current && items.length > AUTO_DOCK_THRESHOLD) {
            setPlacementState("right");
          }
          setLoading(false);
          return;
        }
        setSource("ide");
        setMatches([]);
        setLoading(false);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        setError(err instanceof Error ? err.message : "Failed to load usages");
        setLoading(false);
      }
    },
    [api, ideReferencesSupported, ledgerFiles, requestIdeReferences]
  );

  return {
    open,
    symbol,
    source,
    loading,
    error,
    truncated,
    matches,
    anchor,
    placement,
    filter,
    search,
    selectedId,
    setPlacement,
    setFilter,
    setSearch,
    setSelectedId,
    openUsages,
    closeUsages,
  };
}
