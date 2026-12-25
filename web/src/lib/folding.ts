import type { DiffLineRow } from "./diff";
import type { FoldRange } from "../types/ideIntel";

/** Indexes fold ranges by 1-based `start_line`, keeping the widest span when duplicates exist. */
export function indexFoldRangesByStart(ranges: FoldRange[] | undefined): Map<number, FoldRange> {
  const map = new Map<number, FoldRange>();
  if (!ranges) return map;
  for (const r of ranges) {
    if (r.start_line > 0 && r.end_line > r.start_line) {
      const existing = map.get(r.start_line);
      if (!existing || r.end_line - r.start_line > existing.end_line - existing.start_line) {
        map.set(r.start_line, r);
      }
    }
  }
  return map;
}

/**
 * Returns the set of 1-based line numbers hidden inside currently collapsed fold ranges.
 * The `start_line` itself stays visible so the user sees the block header and expand pill.
 */
export function computeHiddenLines(
  ranges: FoldRange[] | undefined,
  collapsedStarts: Set<number> | undefined
): Set<number> {
  const hidden = new Set<number>();
  if (!ranges || !collapsedStarts || collapsedStarts.size === 0) return hidden;
  for (const r of ranges) {
    if (!collapsedStarts.has(r.start_line)) continue;
    for (let line = r.start_line + 1; line <= r.end_line; line += 1) {
      hidden.add(line);
    }
  }
  return hidden;
}

/**
 * Returns row indices to hide in unified diff rows when their enclosing block is collapsed.
 * Tracks the active `newLine` so deleted rows (`newLine == null`) inside collapsed ranges are also hidden.
 */
export function computeHiddenRowIndices(
  rows: DiffLineRow[],
  ranges: FoldRange[] | undefined,
  collapsedStarts: Set<number> | undefined
): Set<number> {
  const hiddenIndices = new Set<number>();
  if (!ranges || !collapsedStarts || collapsedStarts.size === 0) return hiddenIndices;

  const activeCollapsed = ranges.filter((r) => collapsedStarts.has(r.start_line));
  if (activeCollapsed.length === 0) return hiddenIndices;

  let currentNewLine: number | null = null;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.newLine != null) {
      currentNewLine = row.newLine;
      for (const r of activeCollapsed) {
        if (row.newLine > r.start_line && row.newLine <= r.end_line) {
          hiddenIndices.add(i);
          break;
        }
      }
    } else if (currentNewLine != null) {
      // Hide deleted rows whose preceding newLine falls strictly inside a collapsed range.
      for (const r of activeCollapsed) {
        if (currentNewLine >= r.start_line && currentNewLine < r.end_line) {
          hiddenIndices.add(i);
          break;
        }
      }
    }
  }
  return hiddenIndices;
}

/**
 * Filters fold ranges to those whose `start_line` AND at least one interior line
 * are present in `visibleLines`, keeping the widest range per `start_line`.
 */
export function filterVisibleFoldRanges(
  ranges: FoldRange[] | undefined,
  visibleLines: Set<number>
): Map<number, FoldRange> {
  const map = new Map<number, FoldRange>();
  if (!ranges || ranges.length === 0 || visibleLines.size === 0) return map;
  for (const r of ranges) {
    if (r.end_line <= r.start_line || !visibleLines.has(r.start_line)) continue;
    let hasInterior = false;
    for (let line = r.start_line + 1; line <= r.end_line; line += 1) {
      if (visibleLines.has(line)) {
        hasInterior = true;
        break;
      }
    }
    if (!hasInterior) continue;
    const existing = map.get(r.start_line);
    if (!existing || r.end_line - r.start_line > existing.end_line - existing.start_line) {
      map.set(r.start_line, r);
    }
  }
  return map;
}

/** Counts how many lines inside `visibleLines` are hidden by a specific collapsed range. */
export function countFoldedVisibleLines(
  range: FoldRange,
  visibleLines: Set<number>
): number {
  let count = 0;
  for (let line = range.start_line + 1; line <= range.end_line; line += 1) {
    if (visibleLines.has(line)) count += 1;
  }
  return count;
}

const DECL_START_RE =
  /^(?:(?:pub(?:\([^)]*\))?|export|default|async|override|private|protected|public|suspend|static|unsafe|extern)\s+)*(fn|function|def|fun|func|struct|enum|trait|impl|class|interface|if|else\s+if|for|while|loop|match|switch|try|catch|finally)\b/;
const PY_HEADER_RE = /^(?:async\s+)?(def|class|if|elif|else|for|while|try|except|finally|with)\b.*:\s*$/;

function classifyHeader(trimmed: string): FoldRange["kind"] {
  if (/^(?:(?:pub(?:\([^)]*\))?|export|default|async|override|private|protected|public|suspend|static|unsafe|extern)\s+)*(struct|enum|trait|impl|class|interface)\b/.test(trimmed)) {
    return "class";
  }
  if (/^(?:(?:pub(?:\([^)]*\))?|export|default|async|override|private|protected|public|suspend|static|unsafe|extern)\s+)*(fn|function|def|fun|func)\b/.test(trimmed)) {
    return "function";
  }
  if (/^(if|else|elif|for|while|loop|match|switch|try|catch|finally|with)\b/.test(trimmed)) {
    return "control";
  }
  return "block";
}

function stripStringsAndLineComment(text: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      if (ch === "\\" && next) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && next === "/") break;
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Lightweight client-side block fold detector covering brace languages (Rust/TS/JS/Go/Java/Kotlin)
 * and Python indentation blocks, snapping multi-line signatures to the declaration header line.
 */
export function computeBlockFoldRanges(
  lines: Array<{ lineNo: number; text: string }>
): FoldRange[] {
  if (lines.length < 2) return [];
  const results: FoldRange[] = [];
  const braceStack: Array<{ startLine: number; label: string; kind: FoldRange["kind"] }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const { lineNo, text } = lines[i];
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
      continue;
    }

    const clean = stripStringsAndLineComment(text);
    const opens = (clean.match(/\{/g) ?? []).length;
    const closes = (clean.match(/\}/g) ?? []).length;

    if (opens > closes) {
      let headerLine = lineNo;
      let headerText = trimmed;
      if (/^(\{|\)|->|where\b)/.test(trimmed)) {
        for (let k = i - 1; k >= Math.max(0, i - 6); k -= 1) {
          const prevTrim = lines[k].text.trim();
          if (DECL_START_RE.test(prevTrim)) {
            headerLine = lines[k].lineNo;
            headerText = prevTrim;
            break;
          }
        }
      }
      const kind = classifyHeader(headerText);
      const count = opens - closes;
      for (let c = 0; c < count; c += 1) {
        braceStack.push({
          startLine: headerLine,
          label: headerText.slice(0, 60),
          kind,
        });
      }
    } else if (closes > opens) {
      const count = closes - opens;
      for (let c = 0; c < count; c += 1) {
        const opened = braceStack.pop();
        if (opened && lineNo > opened.startLine) {
          results.push({
            start_line: opened.startLine,
            end_line: lineNo,
            kind: opened.kind,
            label: opened.label,
          });
        }
      }
    } else if (PY_HEADER_RE.test(trimmed)) {
      const baseIndent = text.search(/\S/);
      if (baseIndent >= 0) {
        let lastBodyLine = lineNo;
        for (let k = i + 1; k < lines.length; k += 1) {
          const bodyTrim = lines[k].text.trim();
          if (!bodyTrim || bodyTrim.startsWith("#")) continue;
          const bodyIndent = lines[k].text.search(/\S/);
          if (bodyIndent > baseIndent) {
            lastBodyLine = lines[k].lineNo;
          } else {
            break;
          }
        }
        if (lastBodyLine > lineNo) {
          results.push({
            start_line: lineNo,
            end_line: lastBodyLine,
            kind: classifyHeader(trimmed),
            label: trimmed.slice(0, 60),
          });
        }
      }
    }
  }

  return mergeFoldRanges(undefined, results);
}

/** Merges primary (IDE/AST) fold ranges with fallback client ranges, keeping the widest span per `start_line`. */
export function mergeFoldRanges(
  primary: FoldRange[] | undefined,
  fallback: FoldRange[]
): FoldRange[] {
  const best = new Map<number, FoldRange>();
  const add = (r: FoldRange) => {
    if (r.start_line <= 0 || r.end_line <= r.start_line) return;
    const existing = best.get(r.start_line);
    if (!existing || r.end_line - r.start_line > existing.end_line - existing.start_line) {
      best.set(r.start_line, r);
    }
  };
  for (const r of primary ?? []) add(r);
  for (const r of fallback) add(r);
  return [...best.values()].sort((a, b) => a.start_line - b.start_line);
}
