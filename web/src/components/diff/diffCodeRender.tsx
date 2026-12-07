import { useEffect, useState, type RefObject } from "react";
import type { FileEntry } from "../../types/api";
import type { WordSegment } from "../../lib/diff";
import type { HighlightedToken } from "../../lib/shiki";

export const SEVERITY_STYLES: Record<string, string> = {
  blocker: "bg-rose-50 text-rose-800 border-rose-200",
  warning: "bg-amber-50 text-amber-800 border-amber-200",
  suggestion: "bg-slate-100 text-slate-700 border-slate-200",
};

export function renderPlainTokens(text: string, tokens: HighlightedToken[] | undefined) {
  if (!tokens || tokens.length === 0) {
    return <span>{text || " "}</span>;
  }
  return (
    <>
      {tokens.map((tok, idx) => (
        <span key={idx} style={tok.color ? { color: tok.color } : undefined}>
          {tok.content}
        </span>
      ))}
    </>
  );
}

export function renderCodeContent(
  text: string,
  tokens: HighlightedToken[] | undefined,
  segments?: WordSegment[],
  markClass?: string
) {
  if (!segments || segments.length === 0 || !segments.some((s) => s.changed)) {
    return renderPlainTokens(text, tokens);
  }
  const sourceTokens: HighlightedToken[] =
    tokens && tokens.length > 0 ? tokens : [{ content: text }];

  // Walk character offsets of Shiki tokens and word-diff segments in lockstep.
  const tokSpans: Array<{ start: number; end: number; color?: string }> = [];
  let tokPos = 0;
  for (const tok of sourceTokens) {
    const start = tokPos;
    tokPos += tok.content.length;
    tokSpans.push({ start, end: tokPos, color: tok.color });
  }
  if (tokPos !== text.length) {
    // Fallback if highlighter lengths differ for any reason.
    return (
      <>
        {segments.map((seg, idx) =>
          seg.changed ? (
            <mark key={idx} className={markClass}>
              {seg.text}
            </mark>
          ) : (
            <span key={idx}>{seg.text}</span>
          )
        )}
      </>
    );
  }

  let segPos = 0;
  let tokIdx = 0;
  return (
    <>
      {segments.map((seg, segIdx) => {
        const segStart = segPos;
        const segEnd = segStart + seg.text.length;
        segPos = segEnd;
        const pieces: Array<{ text: string; color?: string }> = [];
        while (tokIdx < tokSpans.length && tokSpans[tokIdx].end <= segStart) {
          tokIdx += 1;
        }
        let cursor = segStart;
        let scanIdx = tokIdx;
        while (cursor < segEnd && scanIdx < tokSpans.length) {
          const span = tokSpans[scanIdx];
          const overlapStart = Math.max(cursor, span.start);
          const overlapEnd = Math.min(segEnd, span.end);
          if (overlapEnd > overlapStart) {
            pieces.push({ text: text.slice(overlapStart, overlapEnd), color: span.color });
            cursor = overlapEnd;
          }
          if (span.end <= segEnd) {
            scanIdx += 1;
            tokIdx = scanIdx;
          } else {
            break;
          }
        }
        if (cursor < segEnd) {
          pieces.push({ text: text.slice(cursor, segEnd) });
        }
        const inner = pieces.map((piece, pIdx) => (
          <span key={pIdx} style={piece.color ? { color: piece.color } : undefined}>
            {piece.text}
          </span>
        ));
        return seg.changed ? (
          <mark key={segIdx} className={markClass}>
            {inner}
          </mark>
        ) : (
          <span key={segIdx}>{inner}</span>
        );
      })}
    </>
  );
}

export function foldedSummaryLabel(file: FileEntry): string {
  if (file.is_binary) return "Binary file";
  if (file.noise === "generated") return "Generated file, folded";
  return "Bulk data file, folded";
}

export function lineOfNode(node: Node | null): number | null {
  const el = node instanceof Element ? node : node?.parentElement ?? null;
  const row = el?.closest("[data-line]");
  if (!row) return null;
  const value = Number(row.getAttribute("data-line"));
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Mounts children once the element is near the viewport (always, where IntersectionObserver is missing). */
export function useNearViewport(ref: RefObject<HTMLElement | null>, force: boolean): boolean {
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (near || force) return;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setNear(true);
          observer.disconnect();
        }
      },
      { rootMargin: "1200px 0px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, near, force]);
  return near || force;
}
