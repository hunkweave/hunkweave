import { useEffect, useMemo, useRef, useState } from "react";
import { useTheme } from "../../lib/theme";
import { IconMinimize } from "../ui/Icons";

export function buildMermaidSrcDoc(svg: string, fitBox = false, dark = false): string {
  const svgRule = fitBox
    ? "svg{width:100%;height:100%;max-width:none;}"
    : "svg{max-width:100%;height:auto;}";
  const bodyLayout = fitBox ? "align-items:center;height:100vh;box-sizing:border-box;" : "align-items:flex-start;";
  const bg = dark ? "#0f172a" : "#f8fafc";
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;"><style>html,body{margin:0;padding:8px;background:${bg};display:flex;justify-content:center;${bodyLayout}}${svgRule}</style></head><body>${svg}</body></html>`;
}

function parseSvgSize(svg: string): { width: number; height: number } {
  const vb = /viewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i.exec(svg);
  if (vb) {
    const w = Number(vb[1]);
    const h = Number(vb[2]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      const scale = Math.max(1, Math.min(2, 920 / w));
      return {
        width: Math.round(Math.max(640, Math.min(1400, w * scale))),
        height: Math.round(Math.max(420, Math.min(900, h * scale))),
      };
    }
  }
  return { width: 920, height: 620 };
}

export interface MermaidLightboxProps {
  open: boolean;
  svg: string | null;
  title?: string;
  onClose: () => void;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 100) / 100));
}

/** Full-screen zoomable and pannable lightbox viewer for Mermaid SVG diagrams inside a zero-capability iframe. */
export function MermaidLightbox({ open, svg, title, onClose }: MermaidLightboxProps) {
  const { resolved: theme } = useTheme();
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(
    null
  );

  useEffect(() => {
    if (!open) return;
    const el = canvasRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.15 : -0.15;
      setZoom((z) => clampZoom(z + delta));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [open, svg]);

  useEffect(() => {
    if (open) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
      setDragging(false);
      dragRef.current = null;
    }
  }, [open, svg]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  const dims = useMemo(() => (svg ? parseSvgSize(svg) : { width: 920, height: 620 }), [svg]);

  if (!open || !svg) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Mermaid diagram viewer"
      data-testid="mermaid-lightbox"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex flex-col bg-slate-950/75 p-4 backdrop-blur-[1px]"
    >
      <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-3 rounded-t-lg border border-b-0 border-slate-200 bg-white px-4 py-2.5 shadow-sm">
        <div className="min-w-0">
          <div className="truncate text-xs font-semibold text-slate-900">
            {title || "Mermaid Diagram"}
          </div>
          <div className="text-[11px] text-slate-500">
            Scroll to zoom · Drag canvas to pan
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 text-xs">
          <button
            type="button"
            aria-label="Zoom out"
            title="Zoom out"
            disabled={zoom <= MIN_ZOOM}
            onClick={() => setZoom((z) => clampZoom(z - ZOOM_STEP))}
            className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-300 bg-white font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-40"
          >
            −
          </button>
          <span
            data-testid="mermaid-zoom-level"
            className="w-12 text-center font-mono text-[11px] font-medium text-slate-700"
          >
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            aria-label="Zoom in"
            title="Zoom in"
            disabled={zoom >= MAX_ZOOM}
            onClick={() => setZoom((z) => clampZoom(z + ZOOM_STEP))}
            className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-300 bg-white font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-40"
          >
            +
          </button>
          <button
            type="button"
            aria-label="Reset zoom"
            title="Reset zoom & position (100%)"
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
            className="h-7 rounded border border-slate-300 bg-white px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
          >
            Reset
          </button>
          <button
            type="button"
            aria-label="Close diagram viewer"
            onClick={onClose}
            className="ml-1 inline-flex h-7 items-center gap-1 rounded border border-slate-300 bg-white px-2.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
          >
            <IconMinimize className="h-3.5 w-3.5" />
            <span>Close</span>
          </button>
        </div>
      </div>

      <div
        ref={canvasRef}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture?.(e.pointerId);
          dragRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origX: pan.x,
            origY: pan.y,
          };
          setDragging(true);
        }}
        onPointerMove={(e) => {
          const drag = dragRef.current;
          if (!drag) return;
          setPan({
            x: drag.origX + (e.clientX - drag.startX),
            y: drag.origY + (e.clientY - drag.startY),
          });
        }}
        onPointerUp={(e) => {
          e.currentTarget.releasePointerCapture?.(e.pointerId);
          dragRef.current = null;
          setDragging(false);
        }}
        onPointerCancel={(e) => {
          e.currentTarget.releasePointerCapture?.(e.pointerId);
          dragRef.current = null;
          setDragging(false);
        }}
        className={`relative mx-auto flex min-h-0 w-full max-w-6xl flex-1 select-none items-center justify-center overflow-hidden rounded-b-lg border border-slate-200 bg-slate-50 shadow-2xl ${
          dragging ? "cursor-grabbing" : "cursor-grab"
        }`}
      >
        <div
          style={{
            width: `${dims.width}px`,
            height: `${dims.height}px`,
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: "center center",
          }}
          className="rounded border border-slate-200 bg-slate-50 shadow-sm transition-transform duration-75 ease-out"
        >
          <iframe
            title="Zoomed Mermaid diagram"
            sandbox=""
            referrerPolicy="no-referrer"
            srcDoc={buildMermaidSrcDoc(svg, true, theme === "dark")}
            className="pointer-events-none h-full w-full rounded bg-slate-50"
          />
        </div>
      </div>
    </div>
  );
}
