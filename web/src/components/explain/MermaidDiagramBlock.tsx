import { useEffect, useId, useState } from "react";
import { useTheme } from "../../lib/theme";
import { IconMaximize } from "../ui/Icons";
import { MermaidLightbox, buildMermaidSrcDoc } from "./MermaidLightbox";

let lastMermaidBlockTheme: string | null = null;

export interface MermaidDiagramBlockProps {
  code: string;
  title?: string;
}

/** Sandboxed Mermaid diagram renderer with Zoom lightbox and source fallback. */
export function MermaidDiagramBlock({ code, title = "Mermaid Diagram" }: MermaidDiagramBlockProps) {
  const { resolved: theme } = useTheme();
  const [svg, setSvg] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [zoomOpen, setZoomOpen] = useState(false);
  const mermaidId = useId().replace(/[^a-zA-Z0-9_-]/g, "");

  useEffect(() => {
    let cancelled = false;
    const trimmed = code.trim();
    if (!trimmed) {
      setSvg(null);
      setRenderError(null);
      return;
    }

    (async () => {
      try {
        const mermaidModule = await import("mermaid");
        const mermaid = mermaidModule.default;
        const targetMermaidTheme = theme === "dark" ? "dark" : "default";
        if (lastMermaidBlockTheme !== targetMermaidTheme) {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            theme: targetMermaidTheme,
          });
          lastMermaidBlockTheme = targetMermaidTheme;
        }
        const rendered = await mermaid.render(`hunkweave-md-mermaid-${mermaidId}`, trimmed);
        if (!cancelled) {
          setSvg(rendered.svg);
          setRenderError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setSvg(null);
          setRenderError(err instanceof Error ? err.message : "Mermaid render failed");
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [code, mermaidId, theme]);

  useEffect(() => {
    if (!svg) setZoomOpen(false);
  }, [svg]);

  return (
    <div className="my-2 overflow-hidden rounded-md border border-slate-200 bg-white">
      <div className="flex items-center justify-between gap-2 border-b border-slate-200 bg-slate-100/80 px-3 py-1">
        <span className="font-mono text-[10px] font-medium uppercase tracking-wide text-slate-600">
          mermaid
        </span>
        {svg && (
          <button
            type="button"
            onClick={() => setZoomOpen(true)}
            aria-label="Expand diagram"
            title="Open diagram in zoomable view"
            className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
          >
            <IconMaximize className="h-3 w-3" />
            <span>Zoom</span>
          </button>
        )}
      </div>

      {svg ? (
        <div className="p-2">
          <iframe
            title={title}
            sandbox=""
            referrerPolicy="no-referrer"
            srcDoc={buildMermaidSrcDoc(svg, false, theme === "dark")}
            className="h-72 w-full resize-y rounded border border-slate-200 bg-slate-50"
          />
        </div>
      ) : (
        <div className="bg-slate-50 p-3">
          {renderError && (
            <div className="mb-2 text-[11px] text-amber-800">
              Diagram preview fallback: {renderError}
            </div>
          )}
          <pre className="overflow-x-auto font-mono text-xs leading-relaxed text-slate-800">
            <code>{code}</code>
          </pre>
        </div>
      )}

      <MermaidLightbox
        open={zoomOpen && Boolean(svg)}
        svg={svg}
        title={title}
        onClose={() => setZoomOpen(false)}
      />
    </div>
  );
}
