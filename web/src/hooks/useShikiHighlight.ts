import { useEffect, useState } from "react";
import type { HighlighterCore } from "shiki/core";
import { detectLanguageFromPath } from "../lib/diff";
import { ensureShikiLanguage, getShikiHighlighter } from "../lib/shiki";
import { useTheme, type ResolvedTheme } from "../lib/theme";

export interface UseShikiHighlightResult {
  highlighter: HighlighterCore | null;
  lang: string;
  theme: ResolvedTheme;
  tick: number;
}

/** Lazily loads the shared Shiki highlighter and the grammar for `filePathOrLang`. */
export function useShikiHighlight(
  filePathOrLang: string | null,
  opts?: { enabled?: boolean; isRawLang?: boolean }
): UseShikiHighlightResult {
  const enabled = opts?.enabled ?? true;
  const isRawLang = opts?.isRawLang ?? false;
  const { resolved: theme } = useTheme();
  const [highlighter, setHighlighter] = useState<HighlighterCore | null>(null);
  const [tick, setTick] = useState(0);
  const lang = !filePathOrLang
    ? "text"
    : isRawLang
      ? filePathOrLang
      : detectLanguageFromPath(filePathOrLang);

  useEffect(() => {
    if (!enabled || !filePathOrLang) return;
    let cancelled = false;
    getShikiHighlighter().then(async (hl) => {
      if (cancelled || !hl) return;
      setHighlighter((prev) => (prev === hl ? prev : hl));
      const loaded = await ensureShikiLanguage(hl, lang);
      if (!cancelled && loaded) {
        setTick((t) => t + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, filePathOrLang, lang]);

  return { highlighter, lang, theme, tick };
}
