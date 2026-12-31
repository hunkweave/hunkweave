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
  const hasWordDiff = Boolean(segments && segments.length > 0 && segments.some((s) => s.changed));
  const hasDiagnostics = Boolean(diagnostics && diagnostics.length > 0 && text.length > 0);

  if (!hasWordDiff && !hasDiagnostics) {
    return renderPlainTokens(text, tokens);
  }

  // Build Shiki token spans (fall back to a single unstyled span if lengths diverge).
  const sourceTokens: HighlightedToken[] =
    tokens && tokens.length > 0 ? tokens : [{ content: text }];
  let tokPos = 0;
  let tokSpans = sourceTokens.map((tok) => {
    const start = tokPos;
    tokPos += tok.content.length;
    return { start, end: tokPos, color: tok.color };
  });
  if (tokPos !== text.length) {
    tokSpans = [{ start: 0, end: text.length, color: undefined }];
  }

  // Build word-diff spans when present and length-aligned.
  let segSpans: Array<{ start: number; end: number; changed: boolean }> = [
    { start: 0, end: text.length, changed: false },
  ];
  if (hasWordDiff && segments) {
    let segPos = 0;
    const mapped = segments.map((seg) => {
      const start = segPos;
      segPos += seg.text.length;
      return { start, end: segPos, changed: seg.changed };
    });
    if (segPos === text.length) {
      segSpans = mapped;
    }
  }

  // Build diagnostic underline & semantic tag spans (clamped 1-based columns -> 0-based [start, end)).
  const diagMarks: Array<{
    start: number;
    end: number;
    severity: "error" | "warning" | "info";
    title: string;
    unnecessary: boolean;
    deprecated: boolean;
  }> = [];
  if (hasDiagnostics && diagnostics) {
    const firstNonWs = text.search(/\S/);
    for (const d of [...diagnostics].sort((a, b) => a.startCol - b.startCol)) {
      const s = Math.max(0, Math.min(text.length - 1, d.startCol - 1));
      const rawEnd =
        d.endCol > d.startCol
          ? d.endCol - 1
          : firstNonWs >= 0 && s <= firstNonWs
          ? text.length
          : Math.min(text.length, s + 1);
      diagMarks.push({
        start: s,
        end: Math.max(s + 1, Math.min(text.length, rawEnd)),
        severity: d.severity,
        title: d.message,
        unnecessary: Boolean(d.tags?.includes("unnecessary")),
        deprecated: Boolean(d.tags?.includes("deprecated")),
      });
    }
  }

  // Fast path: unchanged code with diagnostics off-aligned -> keep word-diff marks intact.
  const points = new Set<number>([0, text.length]);
  for (const t of tokSpans) {
    points.add(t.start);
    points.add(t.end);
  }
  for (const s of segSpans) {
    points.add(s.start);
    points.add(s.end);
  }
  for (const m of diagMarks) {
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
    const inChanged = segSpans.some((s) => s.changed && s.start <= a && s.end >= b);
    const matching = diagMarks.filter((m) => m.start <= a && m.end >= b);
    const worst = matching.some((m) => m.severity === "error")
      ? "error"
      : matching.some((m) => m.severity === "warning")
      ? "warning"
      : matching.length > 0
      ? "info"
      : null;
    const isUnnecessary = matching.some((m) => m.unnecessary);
    const isDeprecated = matching.some((m) => m.deprecated);
    const slice = text.slice(a, b);
    const diagClasses: string[] = [];
    if (isUnnecessary) {
      diagClasses.push("opacity-50");
    }
    if (isDeprecated) {
      diagClasses.push("line-through decoration-amber-500/70");
    }
    if (worst === "error") {
      diagClasses.push("underline decoration-wavy underline-offset-2 decoration-rose-500");
    } else if (worst === "warning") {
      diagClasses.push("underline decoration-wavy underline-offset-2 decoration-amber-500");
    } else if (worst === "info" && !isUnnecessary && !isDeprecated) {
      diagClasses.push("underline decoration-wavy underline-offset-2 decoration-sky-500");
    }
    const diagClass = diagClasses.join(" ");
    const combinedClass = [inChanged ? markClass : "", diagClass].filter(Boolean).join(" ") || undefined;
    const title = matching.length > 0 ? matching.map((m) => m.title).join("\n") : undefined;
    const style = tok?.color ? { color: tok.color } : undefined;
    if (inChanged) {
      nodes.push(
        <mark
          key={a}
          title={title}
          data-diag-severity={worst ?? undefined}
          data-diag-unnecessary={isUnnecessary ? "true" : undefined}
          data-diag-deprecated={isDeprecated ? "true" : undefined}
          style={style}
          className={combinedClass}
        >
          {slice}
        </mark>
      );
    } else {
      nodes.push(
        <span
          key={a}
          title={title}
          data-diag-severity={worst ?? undefined}
          data-diag-unnecessary={isUnnecessary ? "true" : undefined}
          data-diag-deprecated={isDeprecated ? "true" : undefined}
          style={style}
          className={combinedClass}
        >
          {slice}
        </span>
      );
    }
  }
  return <>{nodes}</>;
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
