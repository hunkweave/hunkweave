import type { HighlighterCore } from "shiki/core";
import { getResolvedTheme, type ResolvedTheme } from "./theme";

let highlighterPromise: Promise<HighlighterCore | null> | null = null;
const pendingLangLoads = new Map<string, Promise<boolean>>();

type LangLoader = () => Promise<{ default: Parameters<HighlighterCore["loadLanguage"]>[0] }>;

const LANG_LOADERS: Record<string, LangLoader> = {
  rust: () => import("shiki/langs/rust.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  bash: () => import("shiki/langs/bash.mjs"),
  go: () => import("shiki/langs/go.mjs"),
};

export async function getShikiHighlighter(): Promise<HighlighterCore | null> {
  if (typeof window === "undefined") {
    return null;
  }
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      try {
        const [
          { createHighlighterCore },
          { createJavaScriptRegexEngine },
          githubLight,
          githubDark,
        ] = await Promise.all([
          import("shiki/core"),
          import("shiki/engine/javascript"),
          import("shiki/themes/github-light.mjs"),
          import("shiki/themes/github-dark.mjs"),
        ]);

        return await createHighlighterCore({
          themes: [githubLight.default, githubDark.default],
          langs: [],
          engine: createJavaScriptRegexEngine({ forgiving: true }),
        });
      } catch {
        highlighterPromise = null;
        return null;
      }
    })();
  }
  return highlighterPromise;
}

export async function ensureShikiLanguage(
  highlighter: HighlighterCore | null,
  lang: string
): Promise<boolean> {
  if (!highlighter || !lang || lang === "text") {
    return false;
  }
  if (highlighter.getLoadedLanguages().includes(lang)) {
    return true;
  }
  const loader = LANG_LOADERS[lang];
  if (!loader || typeof highlighter.loadLanguage !== "function") {
    return false;
  }
  const inflight = pendingLangLoads.get(lang);
  if (inflight) {
    return inflight;
  }
  const promise = (async () => {
    try {
      const mod = await loader();
      await highlighter.loadLanguage(mod.default);
      return true;
    } catch {
      return false;
    } finally {
      pendingLangLoads.delete(lang);
    }
  })();
  pendingLangLoads.set(lang, promise);
  return promise;
}

export interface HighlightedToken {
  content: string;
  color?: string;
}

export function highlightLinesSync(
  highlighter: HighlighterCore | null,
  lines: string[],
  lang: string,
  theme?: ResolvedTheme
): HighlightedToken[][] | null {
  if (!highlighter || lines.length === 0 || lang === "text") {
    return null;
  }
  const shikiTheme = (theme ?? getResolvedTheme()) === "dark" ? "github-dark" : "github-light";
  try {
    const loadedLangs = highlighter.getLoadedLanguages();
    if (!loadedLangs.includes(lang)) {
      return null;
    }
    const result = highlighter.codeToTokens(lines.join("\n"), {
      lang,
      theme: shikiTheme,
    });
    return result.tokens.map((lineTokens) =>
      lineTokens.map((t) => ({
        content: t.content,
        color: t.color,
      }))
    );
  } catch {
    return null;
  }
}
