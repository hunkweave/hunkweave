import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import type { MinimapCodeLine, MinimapSegment, MinimapStyle } from "../../lib/diff";
import { useTheme } from "../../lib/theme";

export interface MinimapDiagnosticTick {
  id: string;
  line: number;
  topPct: number;
  severity: "error" | "warning" | "info";
  message: string;
}

export interface FileMinimapProps {
  style: MinimapStyle;
  segments: MinimapSegment[];
  codeLines?: MinimapCodeLine[];
  diagnosticTicks?: MinimapDiagnosticTick[];
  viewportTopPct: number;
  viewportHeightPct: number;
  heightPx?: number;
  onJumpToPct: (pct: number) => void;
  onSelectSegment?: (seg: MinimapSegment) => void;
}

const SEGMENT_CLASS: Record<MinimapSegment["kind"], string> = {
  add: "bg-emerald-500 hover:bg-emerald-600",
  del: "bg-rose-500 hover:bg-rose-600",
  modify: "bg-sky-500 hover:bg-sky-600",
  move: "bg-violet-500 hover:bg-violet-600",
};

const CODE_WIDTH_PX = 80;

/** IDE-style file minimap with HiDPI canvas real-code preview, Overview Ruler, and drag-to-scrub. */
export function FileMinimap({
  style,
  segments,
  codeLines = [],
  diagnosticTicks = [],
  viewportTopPct,
  viewportHeightPct,
  heightPx,
  onJumpToPct,
  onSelectSegment,
}: FileMinimapProps) {
  const { resolved: theme } = useTheme();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const draggingRef = useRef(false);
  const draggedMovedRef = useRef(false);

  const clampedHeight = Math.max(0.08, Math.min(1, viewportHeightPct));
  const clampedTop = Math.max(0, Math.min(1 - clampedHeight, viewportTopPct));

  useEffect(() => {
    if (style !== "code" || codeLines.length === 0) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext?.("2d");
    if (!ctx) return;

    const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);
    const cssW = CODE_WIDTH_PX;
    const cssH = Math.max(120, heightPx ?? Math.min(600, codeLines.length * 3));

    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const isDark = theme === "dark";
    const rowBg: Record<Exclude<MinimapCodeLine["kind"], "context">, string> = isDark
      ? {
          add: "rgba(16, 185, 129, 0.20)",
          del: "rgba(244, 63, 94, 0.20)",
          modify: "rgba(56, 189, 248, 0.18)",
        }
      : {
          add: "rgba(16, 185, 129, 0.14)",
          del: "rgba(244, 63, 94, 0.14)",
          modify: "rgba(14, 165, 233, 0.14)",
        };
    const textColor: Record<MinimapCodeLine["kind"], string> = isDark
      ? {
          context: "rgba(203, 213, 225, 0.72)",
          add: "rgba(110, 231, 183, 0.92)",
          del: "rgba(253, 164, 175, 0.92)",
          modify: "rgba(125, 211, 252, 0.92)",
        }
      : {
          context: "rgba(71, 85, 105, 0.72)",
          add: "rgba(4, 120, 87, 0.90)",
          del: "rgba(190, 18, 60, 0.90)",
          modify: "rgba(3, 105, 161, 0.90)",
        };

    const lineStep = Math.max(1.8, Math.min(4.2, cssH / Math.max(1, codeLines.length)));
    const fontSize = Math.max(2.2, Math.min(3.8, lineStep * 0.88));
    ctx.font = `${fontSize}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
    ctx.textBaseline = "top";

    const maxVisibleLines = Math.ceil(cssH / lineStep);
    const count = Math.min(codeLines.length, maxVisibleLines);
    const stride = codeLines.length > count ? codeLines.length / count : 1;

    for (let i = 0; i < count; i += 1) {
      const line = codeLines[Math.floor(i * stride)];
      const y = i * lineStep;

      if (line.kind !== "context") {
        ctx.fillStyle = rowBg[line.kind];
        ctx.fillRect(0, y, cssW, lineStep);
      }

      if (line.text && line.text.trim().length > 0) {
        ctx.fillStyle = textColor[line.kind];
        ctx.fillText(line.text, 3, y + (lineStep - fontSize) * 0.5, cssW - 10);
      } else if (line.length > 0) {
        const x = 3 + Math.min(24, line.indent * 1.1);
        const w = Math.max(3, Math.min(cssW - 11 - x, line.length * 0.7));
        ctx.fillStyle = textColor[line.kind];
        ctx.fillRect(x, y + lineStep * 0.25, w, Math.max(1.2, lineStep * 0.5));
      }
    }
  }, [style, codeLines, heightPx, theme]);

  const pctFromClientY = (el: HTMLDivElement, clientY: number): number => {
    if (!Number.isFinite(clientY)) return 0;
    const rect = el.getBoundingClientRect();
    return rect.height > 0 ? Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)) : 0;
  };

  const handleTrackClick = (e: MouseEvent<HTMLDivElement>) => {
    if (draggedMovedRef.current) {
      draggedMovedRef.current = false;
      return;
    }
    onJumpToPct(pctFromClientY(e.currentTarget, e.clientY));
  };

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement | null)?.closest("button")) return;
    draggingRef.current = true;
    draggedMovedRef.current = false;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    onJumpToPct(pctFromClientY(e.currentTarget, e.clientY));
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggedMovedRef.current = true;
    onJumpToPct(pctFromClientY(e.currentTarget, e.clientY));
  };

  const stopDragging = () => {
    draggingRef.current = false;
  };

  return (
    <div
      data-testid="file-minimap"
      data-minimap-style={style}
      role="navigation"
      aria-label="File change minimap"
      onClick={handleTrackClick}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={stopDragging}
      onPointerCancel={stopDragging}
      style={heightPx ? { height: heightPx } : undefined}
      className={`relative shrink-0 cursor-ns-resize select-none overflow-hidden border-l border-slate-200 bg-slate-50/90 ${
        style === "code" ? "w-20" : "w-3.5"
      }`}
    >
      {style === "code" && codeLines.length > 0 && (
        <canvas
          ref={canvasRef}
          data-testid="minimap-code-canvas"
          className="pointer-events-none block h-full w-full"
          aria-hidden="true"
        />
      )}

      {/* Colored change markers */}
      {segments.map((seg) => (
        <button
          key={seg.id}
          type="button"
          title={`${seg.label} (${seg.kind})`}
          aria-label={`Jump to ${seg.label}`}
          onClick={(e) => {
            e.stopPropagation();
            if (onSelectSegment) onSelectSegment(seg);
            else onJumpToPct(seg.topPct);
          }}
          style={{
            top: `${(seg.topPct * 100).toFixed(2)}%`,
            height: `${Math.max(1.5, seg.heightPct * 100).toFixed(2)}%`,
          }}
          className={`absolute ${
            style === "code" ? "right-0.5 w-1.5 rounded-xs" : "inset-x-0.5 rounded-[1px]"
          } min-h-[3px] cursor-pointer transition-opacity ${SEGMENT_CLASS[seg.kind]}`}
        />
      ))}

      {/* Clickable IDE diagnostic ticks */}
      {diagnosticTicks.map((tick) => (
        <button
          key={tick.id}
          type="button"
          data-testid="minimap-diag-tick"
          data-severity={tick.severity}
          title={`Line ${tick.line}: ${tick.message}`}
          aria-label={`Jump to ${tick.severity} at line ${tick.line}`}
          onClick={(e) => {
            e.stopPropagation();
            onJumpToPct(tick.topPct);
          }}
          style={{ top: `${(Math.max(0, Math.min(1, tick.topPct)) * 100).toFixed(2)}%` }}
          className={`absolute z-10 h-[3px] cursor-pointer rounded-[1px] ${
            style === "code" ? "left-0.5 w-2" : "inset-x-0"
          } ${
            tick.severity === "error"
              ? "bg-rose-600 hover:bg-rose-700"
              : tick.severity === "warning"
              ? "bg-amber-500 hover:bg-amber-600"
              : "bg-sky-500 hover:bg-sky-600"
          }`}
        />
      ))}

      {/* Translucent visible viewport lens */}
      <div
        data-testid="minimap-viewport"
        aria-hidden="true"
        style={{
          top: `${(clampedTop * 100).toFixed(2)}%`,
          height: `${(clampedHeight * 100).toFixed(2)}%`,
        }}
        className="pointer-events-none absolute inset-x-0 border-y border-slate-400/50 bg-slate-400/20"
      />
    </div>
  );
}
