import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ExplainSelectionContext } from "../components/explain/ExplainDrawer";
import type { HunkweaveApi } from "../lib/api";
import type { HydratedContextItem } from "../types/api";
import type { IdeCapabilitiesResponse, IdeDefinitionResponse } from "../types/ideIntel";

const DEFAULT_BUDGET_TOKENS = 1200;
const MAX_IDE_PROBES = 4;

const IGNORED_WORDS = new Set([
  "if", "for", "while", "match", "loop", "return", "let", "mut", "pub", "use", "mod",
  "impl", "where", "async", "await", "const", "static", "type", "struct", "enum", "trait",
  "fn", "self", "Self", "super", "crate", "true", "false", "else", "try", "catch", "new",
  "switch", "case", "default", "export", "import", "from", "class", "interface", "function",
  "def", "Option", "Result", "Some", "None", "Ok", "Err", "Vec", "String", "Box", "Arc",
  "HashMap", "HashSet", "Path", "PathBuf", "Error", "Value", "Json", "State", "Query",
  "Response", "Request", "Promise", "Array", "Object", "Map", "Set", "React", "ReactNode",
  "useState", "useEffect", "useCallback", "useMemo", "useRef", "expect", "unwrap", "clone",
]);

function isSensitiveRelPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const base = lower.split("/").pop() ?? lower;
  return (
    base === ".env" ||
    base.startsWith(".env.") ||
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.includes("id_rsa") ||
    base.includes("credentials") ||
    base.includes("secret")
  );
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function findIdeProbeTargets(
  selection: ExplainSelectionContext,
  maxTargets: number
): Array<{ symbol: string; line: number; col: number }> {
  const out: Array<{ symbol: string; line: number; col: number }> = [];
  const seen = new Set<string>();
  const lines = selection.selectedText.split(/\r?\n/);
  const re = /\b([A-Za-z_][A-Za-z0-9_]{2,})\b/g;

  for (let i = 0; i < lines.length && out.length < maxTargets; i++) {
    const lineText = lines[i];
    if (lineText.trimStart().startsWith("//") || lineText.trimStart().startsWith("#")) {
      continue;
    }
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(lineText)) !== null && out.length < maxTargets) {
      const sym = m[1];
      if (IGNORED_WORDS.has(sym) || seen.has(sym)) continue;
      const after = lineText.slice(m.index + sym.length).trimStart();
      const isCall = after.startsWith("(") && !after.startsWith("(!");
      const isPascal = /^[A-Z]/.test(sym) && /[a-z]/.test(sym);
      if (!isCall && !isPascal) continue;
      seen.add(sym);
      out.push({ symbol: sym, line: selection.startLine + i, col: m.index + 1 });
    }
  }
  return out;
}

function defToHydratedItem(
  symbol: string,
  def: IdeDefinitionResponse | null
): HydratedContextItem | null {
  const target = def?.targets?.[0];
  if (!target || !target.repoRelPath || !target.previewLines?.length) return null;
  if (isSensitiveRelPath(target.repoRelPath)) return null;
  const snippet = target.previewLines.slice(0, 20).join("\n");
  if (!snippet.trim()) return null;
  const startLine = Math.max(1, target.previewStartLine ?? target.line ?? 1);
  const endLine = startLine + Math.min(20, target.previewLines.length) - 1;
  return {
    id: `ide:${target.repoRelPath}:${startLine}:${symbol}`,
    name: symbol,
    kind: /^[A-Z]/.test(symbol) ? "type" : "fn",
    file_path: target.repoRelPath,
    start_line: startLine,
    end_line: endLine,
    source: "ide",
    snippet,
    est_tokens: estimateTokens(snippet),
  };
}

export interface UseContextHydrationArgs {
  api: HunkweaveApi;
  selection: ExplainSelectionContext | null;
  repoRoot: string | null;
  ideCapabilities: IdeCapabilitiesResponse;
  requestDefinition?: (
    repoRoot: string,
    relPath: string,
    line: number,
    col: number,
    symbol: string
  ) => Promise<IdeDefinitionResponse | null>;
}

/**
 * Hybrid cross-file context hydrator for NR-016 Phase 1:
 * merges Tier 1 (IDE LSP/PSI definition probes) with Tier 2 (local Rust AST fallback),
 * deduplicates (IDE wins), supports dropping/restoring pills and 2-hop `+ Fetch symbol`.
 */
export function useContextHydration({
  api,
  selection,
  repoRoot,
  ideCapabilities,
  requestDefinition,
}: UseContextHydrationArgs) {
  const [rawPills, setRawPills] = useState<HydratedContextItem[]>([]);
  const [droppedIds, setDroppedIds] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(false);
  const [fetchingSymbol, setFetchingSymbol] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [skippedSensitive, setSkippedSensitive] = useState(0);
  const [budgetTokens, setBudgetTokens] = useState(DEFAULT_BUDGET_TOKENS);

  const seqRef = useRef(0);
  const selKey = selection
    ? `${selection.repoId}:${selection.filePath}:${selection.startLine}-${selection.endLine}:${selection.selectedText.slice(0, 200)}`
    : null;

  useEffect(() => {
    const seq = ++seqRef.current;
    setDroppedIds(new Set());
    setFetchError(null);
    if (!selection || !selection.selectedText.trim()) {
      setRawPills([]);
      setSkippedSensitive(0);
      setLoading(false);
      return;
    }

    setLoading(true);
    const astPromise = api.hydrateContext
      ? api
          .hydrateContext({
            repo_id: selection.repoId,
            file_path: selection.filePath,
            selected_text: selection.selectedText,
            budget_tokens: DEFAULT_BUDGET_TOKENS,
          })
          .catch(() => null)
      : Promise.resolve(null);

    const idePromise =
      ideCapabilities.definition && repoRoot && requestDefinition
        ? (async () => {
            const targets = findIdeProbeTargets(selection, MAX_IDE_PROBES);
            const results = await Promise.all(
              targets.map(async (t) => {
                try {
                  const res = await requestDefinition(
                    repoRoot,
                    selection.filePath,
                    t.line,
                    t.col,
                    t.symbol
                  );
                  const item = defToHydratedItem(t.symbol, res);
                  if (item && item.file_path === selection.filePath) return null;
                  return item;
                } catch {
                  return null;
                }
              })
            );
            return results.filter((x): x is HydratedContextItem => x !== null);
          })()
        : Promise.resolve([] as HydratedContextItem[]);

    void Promise.all([idePromise, astPromise]).then(([ideItems, astRes]) => {
      if (seq !== seqRef.current) return;
      const merged: HydratedContextItem[] = [];
      const seenNames = new Set<string>();
      for (const item of ideItems) {
        if (!seenNames.has(item.name)) {
          seenNames.add(item.name);
          merged.push(item);
        }
      }
      for (const item of astRes?.symbols ?? []) {
        if (!seenNames.has(item.name)) {
          seenNames.add(item.name);
          merged.push(item);
        }
      }
      // Enforce budget cap after merging.
      const cap = astRes?.budget_tokens ?? DEFAULT_BUDGET_TOKENS;
      const bounded: HydratedContextItem[] = [];
      let used = 0;
      for (const item of merged) {
        if (used + item.est_tokens > cap && bounded.length > 0) continue;
        used += item.est_tokens;
        bounded.push(item);
      }
      setRawPills(bounded);
      setSkippedSensitive(astRes?.skipped_sensitive ?? 0);
      setBudgetTokens(cap);
      setLoading(false);
    });
  }, [api, ideCapabilities.definition, repoRoot, requestDefinition, selKey]);

  const activePills = useMemo(
    () => rawPills.filter((p) => !droppedIds.has(p.id)),
    [rawPills, droppedIds]
  );
  const droppedPills = useMemo(
    () => rawPills.filter((p) => droppedIds.has(p.id)),
    [rawPills, droppedIds]
  );
  const usedTokens = useMemo(
    () => activePills.reduce((sum, p) => sum + (p.est_tokens || 0), 0),
    [activePills]
  );

  const dropPill = useCallback((id: string) => {
    setDroppedIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const restoreAll = useCallback(() => {
    setDroppedIds(new Set());
  }, []);

  const fetchSymbol = useCallback(
    async (query: string) => {
      const trimmed = query.trim();
      if (!trimmed || !selection || !api.hydrateContext) return;
      setFetchingSymbol(true);
      setFetchError(null);
      try {
        const res = await api.hydrateContext({
          repo_id: selection.repoId,
          file_path: selection.filePath,
          selected_text: selection.selectedText,
          symbol_query: trimmed,
          exclude_ids: rawPills.map((p) => p.id),
          budget_tokens: budgetTokens,
        });
        if (res.skipped_sensitive > 0) {
          setSkippedSensitive((prev) => Math.max(prev, res.skipped_sensitive));
        }
        const added = res.symbols[0];
        if (!added) {
          setFetchError(`No definition found for "${trimmed}".`);
          return;
        }
        setRawPills((prev) =>
          prev.some((p) => p.id === added.id || p.name === added.name) ? prev : [...prev, added]
        );
        setDroppedIds((prev) => {
          if (!prev.has(added.id)) return prev;
          const next = new Set(prev);
          next.delete(added.id);
          return next;
        });
      } catch (err) {
        setFetchError(err instanceof Error ? err.message : "Failed to fetch symbol");
      } finally {
        setFetchingSymbol(false);
      }
    },
    [api, budgetTokens, rawPills, selection]
  );

  return {
    activePills,
    droppedPills,
    loading,
    fetchingSymbol,
    fetchError,
    skippedSensitive,
    budgetTokens,
    usedTokens,
    dropPill,
    restoreAll,
    fetchSymbol,
  };
}
