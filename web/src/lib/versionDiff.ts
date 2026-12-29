import type { HunkEntry, SessionResponse } from "../types/api";

export interface VersionDiffLine {
  kind: "ctx" | "add" | "del";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface PairedHunkChange {
  id: string;
  kind: "modified" | "added" | "removed";
  repoId: string;
  filePath: string;
  before: HunkEntry | null;
  after: HunkEntry | null;
  diffLines: VersionDiffLine[];
}

export interface SessionDeltaSummary {
  changedFiles: number;
  modifiedHunks: number;
  addedHunks: number;
  removedHunks: number;
  unchangedHunks: number;
  impactedNotesCount: number;
  impactedNoteIds: string[];
}

export interface NumberedLine {
  lineNo: number;
  text: string;
}

const MAX_LCS_LINES = 400;
const PAIR_DISTANCE_LIMIT = 15;
const CONTEXT_RADIUS = 2;

/**
 * Extracts resulting code lines (context + added lines) with their new-side line numbers
 * so comparing two review snapshots shows the exact edits between v1 and v2.
 */
export function extractPostSideLines(hunk: HunkEntry): NumberedLine[] {
  const out: NumberedLine[] = [];
  let lineNo = hunk.new_start;
  for (const raw of hunk.lines) {
    if (raw.startsWith("-")) continue;
    if (raw.startsWith("\\")) continue;
    const text = raw.startsWith("+") || raw.startsWith(" ") ? raw.slice(1) : raw;
    out.push({ lineNo, text });
    lineNo += 1;
  }
  return out;
}

/** Formats a single hunk's raw unified diff lines into `VersionDiffLine[]` for added/removed cards. */
export function hunkToVersionDiffLines(
  hunk: HunkEntry,
  forcedKind?: "add" | "del"
): VersionDiffLine[] {
  const out: VersionDiffLine[] = [];
  let oldLn = hunk.old_start;
  let newLn = hunk.new_start;
  for (const raw of hunk.lines) {
    if (raw.startsWith("\\")) continue;
    if (forcedKind === "add") {
      if (raw.startsWith("-")) continue;
      const text = raw.startsWith("+") || raw.startsWith(" ") ? raw.slice(1) : raw;
      out.push({ kind: "add", oldLine: null, newLine: newLn, text });
      newLn += 1;
    } else if (forcedKind === "del") {
      if (raw.startsWith("+")) continue;
      const text = raw.startsWith("-") || raw.startsWith(" ") ? raw.slice(1) : raw;
      out.push({ kind: "del", oldLine: oldLn, newLine: null, text });
      oldLn += 1;
    } else if (raw.startsWith("+")) {
      out.push({ kind: "add", oldLine: null, newLine: newLn, text: raw.slice(1) });
      newLn += 1;
    } else if (raw.startsWith("-")) {
      out.push({ kind: "del", oldLine: oldLn, newLine: null, text: raw.slice(1) });
      oldLn += 1;
    } else {
      const text = raw.startsWith(" ") ? raw.slice(1) : raw;
      out.push({ kind: "ctx", oldLine: oldLn, newLine: newLn, text });
      oldLn += 1;
      newLn += 1;
    }
  }
  return out;
}

/** Computes a crisp line-by-line diff trimmed to `contextRadius` unchanged lines around edits. */
export function diffCodeLines(
  before: NumberedLine[],
  after: NumberedLine[],
  contextRadius = CONTEXT_RADIUS
): VersionDiffLine[] {
  const m = before.length;
  const n = after.length;
  if (m === 0 && n === 0) return [];

  let start = 0;
  while (start < m && start < n && before[start].text === after[start].text) {
    start += 1;
  }
  let endB = m;
  let endA = n;
  while (
    endB > start &&
    endA > start &&
    before[endB - 1].text === after[endA - 1].text
  ) {
    endB -= 1;
    endA -= 1;
  }

  const lines: VersionDiffLine[] = [];
  for (let i = 0; i < start; i++) {
    lines.push({
      kind: "ctx",
      oldLine: before[i].lineNo,
      newLine: after[i].lineNo,
      text: before[i].text,
    });
  }

  const midB = before.slice(start, endB);
  const midA = after.slice(start, endA);

  if (midB.length === 0) {
    for (const item of midA) {
      lines.push({ kind: "add", oldLine: null, newLine: item.lineNo, text: item.text });
    }
  } else if (midA.length === 0) {
    for (const item of midB) {
      lines.push({ kind: "del", oldLine: item.lineNo, newLine: null, text: item.text });
    }
  } else if (midB.length > MAX_LCS_LINES || midA.length > MAX_LCS_LINES) {
    for (const item of midB) {
      lines.push({ kind: "del", oldLine: item.lineNo, newLine: null, text: item.text });
    }
    for (const item of midA) {
      lines.push({ kind: "add", oldLine: null, newLine: item.lineNo, text: item.text });
    }
  } else {
    const rows = midB.length;
    const cols = midA.length;
    const dp: Uint16Array[] = Array.from(
      { length: rows + 1 },
      () => new Uint16Array(cols + 1)
    );
    for (let i = rows - 1; i >= 0; i--) {
      for (let j = cols - 1; j >= 0; j--) {
        if (midB[i].text === midA[j].text) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < rows && j < cols) {
      if (midB[i].text === midA[j].text) {
        lines.push({
          kind: "ctx",
          oldLine: midB[i].lineNo,
          newLine: midA[j].lineNo,
          text: midB[i].text,
        });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        lines.push({ kind: "del", oldLine: midB[i].lineNo, newLine: null, text: midB[i].text });
        i += 1;
      } else {
        lines.push({ kind: "add", oldLine: null, newLine: midA[j].lineNo, text: midA[j].text });
        j += 1;
      }
    }
    while (i < rows) {
      lines.push({ kind: "del", oldLine: midB[i].lineNo, newLine: null, text: midB[i].text });
      i += 1;
    }
    while (j < cols) {
      lines.push({ kind: "add", oldLine: null, newLine: midA[j].lineNo, text: midA[j].text });
      j += 1;
    }
  }

  for (let i = 0; i < m - endB; i++) {
    lines.push({
      kind: "ctx",
      oldLine: before[endB + i].lineNo,
      newLine: after[endA + i].lineNo,
      text: before[endB + i].text,
    });
  }

  // Trim unchanged context outside `contextRadius` of any changed line.
  const keep = new Uint8Array(lines.length);
  let hasEdit = false;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].kind !== "ctx") {
      hasEdit = true;
      const from = Math.max(0, i - contextRadius);
      const to = Math.min(lines.length - 1, i + contextRadius);
      for (let k = from; k <= to; k++) keep[k] = 1;
    }
  }
  if (!hasEdit) return lines.slice(0, Math.min(lines.length, 6));
  return lines.filter((_, i) => keep[i] === 1);
}

function hunkRange(h: HunkEntry): { start: number; end: number } {
  const start = h.new_start;
  const end = start + Math.max(h.new_count - 1, 0);
  return { start, end };
}

function rangeDistance(a: HunkEntry, b: HunkEntry): number {
  const ra = hunkRange(a);
  const rb = hunkRange(b);
  if (ra.start <= rb.end && rb.start <= ra.end) return 0;
  return ra.end < rb.start ? rb.start - ra.end : ra.start - rb.end;
}

function hunkExactKey(h: HunkEntry, occurrence: number): string {
  return `${h.repo_id}\0${h.file_path}\0${h.content_hash}\0${occurrence}`;
}

/**
 * Pairs changed hunks across two sessions so a 1-line edit inside a hunk renders as a single
 * `modified` hunk with inline `-`/`+` lines instead of separate `added` + `removed` dumps.
 */
export function pairChangedHunks(
  original: SessionResponse,
  verification: SessionResponse
): { changes: PairedHunkChange[]; unchangedCount: number } {
  const beforeMap = new Map<string, HunkEntry>();
  const beforeCounts = new Map<string, number>();
  for (const file of original.ledger.files) {
    for (const hunk of file.hunks) {
      const base = `${hunk.repo_id}\0${hunk.file_path}\0${hunk.content_hash}`;
      const occ = beforeCounts.get(base) ?? 0;
      beforeCounts.set(base, occ + 1);
      beforeMap.set(hunkExactKey(hunk, occ), hunk);
    }
  }

  const afterMap = new Map<string, HunkEntry>();
  const afterCounts = new Map<string, number>();
  for (const file of verification.ledger.files) {
    for (const hunk of file.hunks) {
      const base = `${hunk.repo_id}\0${hunk.file_path}\0${hunk.content_hash}`;
      const occ = afterCounts.get(base) ?? 0;
      afterCounts.set(base, occ + 1);
      afterMap.set(hunkExactKey(hunk, occ), hunk);
    }
  }

  let unchangedCount = 0;
  const unmatchedBefore: HunkEntry[] = [];
  const unmatchedAfter: HunkEntry[] = [];

  for (const [k, hunk] of beforeMap) {
    if (afterMap.has(k)) unchangedCount += 1;
    else unmatchedBefore.push(hunk);
  }
  for (const [k, hunk] of afterMap) {
    if (!beforeMap.has(k)) unmatchedAfter.push(hunk);
  }

  // Group unmatched hunks by repo/file and greedily pair by closest overlapping range.
  const fileKeys = new Set([
    ...unmatchedBefore.map((h) => `${h.repo_id}\0${h.file_path}`),
    ...unmatchedAfter.map((h) => `${h.repo_id}\0${h.file_path}`),
  ]);

  const changes: PairedHunkChange[] = [];

  for (const fKey of fileKeys) {
    const bList = unmatchedBefore.filter((h) => `${h.repo_id}\0${h.file_path}` === fKey);
    const aList = unmatchedAfter.filter((h) => `${h.repo_id}\0${h.file_path}` === fKey);
    const usedB = new Set<number>();
    const usedA = new Set<number>();

    const candidates: Array<{ bi: number; ai: number; dist: number }> = [];
    for (let bi = 0; bi < bList.length; bi++) {
      for (let ai = 0; ai < aList.length; ai++) {
        const dist = rangeDistance(bList[bi], aList[ai]);
        if (dist <= PAIR_DISTANCE_LIMIT) {
          candidates.push({ bi, ai, dist });
        }
      }
    }
    candidates.sort((x, y) => x.dist - y.dist);

    for (const c of candidates) {
      if (usedB.has(c.bi) || usedA.has(c.ai)) continue;
      usedB.add(c.bi);
      usedA.add(c.ai);
      const before = bList[c.bi];
      const after = aList[c.ai];
      const postBefore = extractPostSideLines(before);
      const postAfter = extractPostSideLines(after);
      const lines =
        postBefore.length === 0 && before.lines.length > 0
          ? [
              ...hunkToVersionDiffLines(before, "del"),
              ...hunkToVersionDiffLines(after, "add"),
            ]
          : postAfter.length === 0 && after.lines.length > 0
          ? [
              ...hunkToVersionDiffLines(before, "del"),
              ...hunkToVersionDiffLines(after, "add"),
            ]
          : diffCodeLines(postBefore, postAfter);
      changes.push({
        id: `mod:${before.id}:${after.id}`,
        kind: "modified",
        repoId: after.repo_id,
        filePath: after.file_path,
        before,
        after,
        diffLines: lines,
      });
    }

    for (let ai = 0; ai < aList.length; ai++) {
      if (usedA.has(ai)) continue;
      const after = aList[ai];
      changes.push({
        id: `add:${after.id}`,
        kind: "added",
        repoId: after.repo_id,
        filePath: after.file_path,
        before: null,
        after,
        diffLines: hunkToVersionDiffLines(after, "add"),
      });
    }

    for (let bi = 0; bi < bList.length; bi++) {
      if (usedB.has(bi)) continue;
      const before = bList[bi];
      changes.push({
        id: `del:${before.id}`,
        kind: "removed",
        repoId: before.repo_id,
        filePath: before.file_path,
        before,
        after: null,
        diffLines: hunkToVersionDiffLines(before, "del"),
      });
    }
  }

  return { changes, unchangedCount };
}

/** Computes a concise delta summary shown after an in-place Refresh Diff. */
export function computeSessionDelta(
  before: SessionResponse,
  after: SessionResponse
): SessionDeltaSummary {
  const { changes, unchangedCount } = pairChangedHunks(before, after);
  const changedFileSet = new Set(changes.map((c) => `${c.repoId}\0${c.filePath}`));
  const modifiedHunks = changes.filter((c) => c.kind === "modified").length;
  const addedHunks = changes.filter((c) => c.kind === "added").length;
  const removedHunks = changes.filter((c) => c.kind === "removed").length;

  const prevChangedIds = new Set(before.changed_notes.map((n) => n.origin_note_id ?? n.id));
  const impacted = new Set<string>();
  for (const n of after.changed_notes) {
    const key = n.origin_note_id ?? n.id;
    if (!prevChangedIds.has(key)) impacted.add(key);
  }
  for (const n of [...after.notes, ...after.changed_notes]) {
    if (n.resolved || !n.file_path) continue;
    const matchKey = `${n.repo_id ?? ""}\0${n.file_path}`;
    const touched = n.repo_id
      ? changedFileSet.has(matchKey)
      : changes.some((c) => c.filePath === n.file_path);
    if (touched) impacted.add(n.origin_note_id ?? n.id);
  }

  return {
    changedFiles: changedFileSet.size,
    modifiedHunks,
    addedHunks,
    removedHunks,
    unchangedHunks: unchangedCount,
    impactedNotesCount: impacted.size,
    impactedNoteIds: [...impacted],
  };
}
