import type { ResolvedTheme } from "./theme";

let lastInitializedTheme: string | null = null;

/**
 * Lazily loads Mermaid, ensures theme initialization is tracked in one shared module variable
 * (avoiding conflicting theme resets across components), and renders a strict-mode SVG string.
 */
export async function renderMermaidSvg(
  id: string,
  code: string,
  theme: ResolvedTheme
): Promise<string> {
  const mermaidModule = await import("mermaid");
  const mermaid = mermaidModule.default;
  const targetTheme = theme === "dark" ? "dark" : "default";
  if (lastInitializedTheme !== targetTheme) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: targetTheme,
    });
    lastInitializedTheme = targetTheme;
  }
  const rendered = await mermaid.render(id, code);
  return rendered.svg;
}
