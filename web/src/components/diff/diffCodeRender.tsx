import { useEffect, useState, type RefObject } from "react";
import type { FileEntry } from "../../types/api";
import type { IdeDiagnostic } from "../../types/ideIntel";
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
  markClass?: string,
  diagnostics?: IdeDiagnostic[]
) {
  if (diagnostics && diagnostics.length > 0 && text.length > 0) {
    // Wrap diagnostic character ranges with wavy underlines while preserving Shiki token colors.
    const sorted = [...diagnostics].sort((a, b) => a.startCol - b.startCol);
    const hasWordDiff = Boolean(segments && segments.length > 0 && segments.some((s) => s.changed));
    if (!hasWordDiff) {
      const sourceTokens: HighlightedToken[] =
        tokens && tokens.length > 0 ? tokens : [{ content: text }];
      let pos = 0;
      const tokSpans = sourceTokens.map((tok) => {
        const start = pos;
        pos += tok.content.length;
        return { start, end: pos, color: tok.color };
      });
      if (pos === text.length) {
        const marks: Array<{ start: number; end: number; severity: "error" | "warning" | "info"; title: string }> =
          sorted.map((d) => {
            const firstNonWs = text.search(/\S/);
            const s = Math.max(0, Math.min(text.length - 1, d.startCol - 1));
            const rawEnd = d.endCol > d.startCol ? d.endCol - 1 : firstNonWs >= 0 && s <= firstNonWs ? text.length : Math.min(text.length, s + 1);
            return {
              start: s,
              end: Math.max(s + 1, Math.min(text.length, rawEnd)),
              severity: d.severity,
              title: d.message,
            };
          });
        const points = new Set<number>([0, text.length]);
        for (const t of tokSpans) {
          points.add(t.start);
          points.add(t.end);
        }
        for (const m of marks) {
          points.add(m.start);
          points.add(m.end);
        }
        const cuts = [...points].sort((a, b) => a - b);
        const nodes = [];
        for (let i = 0; i < cuts.length - 1; i += 1) {
          const a = cuts[i];
          const b = cuts[i + 1];
          if (b <= a) continue;
          const tok = tokSpans.find((t) => t.start <= a && t.end >= b);
          const matching = marks.filter((m) => m.start <= a && m.end >= b);
          const worst = matching.some((m) => m.severity === "error")
            ? "error"
            : matching.some((m) => m.severity === "warning")
            ? "warning"
            : null;
          const slice = text.slice(a, b);
          if (worst) {
            nodes.push(
              <span
                key={a}
                title={matching.map((m) => m.title).join("\n")}
                style={tok?.color ? { color: tok.color } : undefined}
                className={`underline decoration-wavy underline-offset-2 ${
                  worst === "error" ? "decoration-rose-500" : "decoration-amber-500"
                }`}
              >
                {slice}
              </span>
            );
          } else {
            nodes.push(
              <span key={a} style={tok?.color ? { color: tok.color } : undefined}>
                {slice}
              </span>
            );
          }
        }
        return <>{nodes}</>;
      }
    }
  }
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
