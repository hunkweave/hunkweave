import type { MouseEvent } from "react";
import type { MinimapCodeLine, MinimapSegment, MinimapStyle } from "../../lib/diff";

export interface FileMinimapProps {
  style: MinimapStyle;
  segments: MinimapSegment[];
  codeLines?: MinimapCodeLine[];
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

const CODE_BAR_FILL: Record<MinimapCodeLine["kind"], string> = {
  context: "rgba(148, 163, 184, 0.45)",
  add: "rgba(16, 185, 129, 0.78)",
  del: "rgba(244, 63, 94, 0.78)",
  modify: "rgba(14, 165, 233, 0.78)",
};

/** IDE-style file minimap supporting both compact Overview Ruler and miniature Code Minimap views. */
export function FileMinimap({
  style,
  segments,
  codeLines = [],
  viewportTopPct,
  viewportHeightPct,
  heightPx,
  onJumpToPct,
  onSelectSegment,
}: FileMinimapProps) {
  const clampedHeight = Math.max(0.08, Math.min(1, viewportHeightPct));
  const clampedTop = Math.max(0, Math.min(1 - clampedHeight, viewportTopPct));

  const handleTrackClick = (e: MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const pct = rect.height > 0 ? Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) : 0;
    onJumpToPct(pct);
  };

  const totalSvgH = Math.max(1, codeLines.length * 3);

  return (
    <div
      data-testid="file-minimap"
      data-minimap-style={style}
      role="navigation"
      aria-label="File change minimap"
      onClick={handleTrackClick}
      style={heightPx ? { height: heightPx } : undefined}
      className={`relative shrink-0 cursor-pointer select-none overflow-hidden border-l border-slate-200 bg-slate-50/90 ${
        style === "code" ? "w-16" : "w-3.5"
      }`}
    >
      {style === "code" && codeLines.length > 0 && (
        <svg
          viewBox={`0 0 60 ${totalSvgH}`}
          preserveAspectRatio="none"
          className="pointer-events-none block h-full w-full"
          aria-hidden="true"
        >
          {codeLines.map((line, idx) => {
            const x = Math.min(20, line.indent * 1.1);
            const width = Math.max(3, Math.min(52 - x, Math.max(2, line.length) * 0.65));
            return (
              <rect
                key={idx}
                x={x + 2}
                y={idx * 3 + 0.5}
                width={width}
                height={1.8}
                rx={0.5}
                fill={CODE_BAR_FILL[line.kind]}
              />
            );
          })}
        </svg>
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
          } min-h-[3px] transition-opacity ${SEGMENT_CLASS[seg.kind]}`}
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
