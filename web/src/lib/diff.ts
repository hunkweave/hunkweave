import type {
  Chapter,
  FileEntry,
  HunkEntry,
  HunkLedger,
  RepoInfo,
  ReviewPlan,
} from "../types/api";

export type DiffViewMode = "unified" | "split" | "ribbon" | "clean" | "three_way";

export interface DiffLineRow {
  kind: "context" | "add" | "del";
  oldLine: number | null;
  newLine: number | null;
  text: string;
  raw: string;
}

export interface SplitDiffPair {
  left: DiffLineRow | null;
  leftIndex: number | null;
  right: DiffLineRow | null;
  rightIndex: number | null;
}

export interface RibbonSideLine {
  row: DiffLineRow;
  rowIndex: number;
}

export interface RibbonConnector {
  id: string;
  kind: "modify" | "add" | "del" | "move";
  /** Half-open [leftStart, leftEnd) range in leftLines. */
  leftStart: number;
  leftEnd: number;
  /** Half-open [rightStart, rightEnd) range in rightLines. */
  rightStart: number;
  rightEnd: number;
}

export interface RibbonDiffModel {
  leftLines: RibbonSideLine[];
  rightLines: RibbonSideLine[];
  connectors: RibbonConnector[];
}

export type CleanReadingItem =
  | {
      kind: "line";
      row: DiffLineRow;
      rowIndex: number;
      changeKind: "unchanged" | "added" | "modified";
      replacedOldLines?: DiffLineRow[];
    }
  | {
      kind: "deleted_marker";
      id: string;
      deletedLines: DiffLineRow[];
    };

export interface WordSegment {
  text: string;
  changed: boolean;
}

function tokenizeLine(line: string): string[] {
  return line.match(/\s+|[A-Za-z0-9_]+|[^A-Za-z0-9_\s]+/g) ?? [];
}

function mergeSegments(items: WordSegment[]): WordSegment[] {
  const out: WordSegment[] = [];
  for (const item of items) {
    if (!item.text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.changed === item.changed) {
      prev.text += item.text;
    } else {
      out.push({ text: item.text, changed: item.changed });
    }
  }
  return out;
}

export function computeWordDiff(
  oldLine: string,
  newLine: string
): { oldSegments: WordSegment[]; newSegments: WordSegment[] } {
  const plainOld = [{ text: oldLine, changed: false }];
  const plainNew = [{ text: newLine, changed: false }];
  if (!oldLine || !newLine || oldLine === newLine) {
    return { oldSegments: plainOld, newSegments: plainNew };
  }
  if (oldLine.length > 400 || newLine.length > 400) {
    return { oldSegments: plainOld, newSegments: plainNew };
  }

  const a = tokenizeLine(oldLine);
  const b = tokenizeLine(newLine);
  if (a.length > 120 || b.length > 120) {
    return { oldSegments: plainOld, newSegments: plainNew };
  }

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldFlags = new Array<boolean>(a.length).fill(false);
  const newFlags = new Array<boolean>(b.length).fill(false);
  const aMidStart = prefix;
  const aMidEnd = a.length - suffix;
  const bMidStart = prefix;
  const bMidEnd = b.length - suffix;
  const m = aMidEnd - aMidStart;
  const n = bMidEnd - bMidStart;

  if (m > 0 && n > 0 && m * n <= 2500) {
    const dp = new Uint16Array((m + 1) * (n + 1));
    const width = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (a[aMidStart + i] === b[bMidStart + j]) {
          dp[i * width + j] = dp[(i + 1) * width + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * width + j];
          const right = dp[i * width + (j + 1)];
          dp[i * width + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[aMidStart + i] === b[bMidStart + j]) {
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        oldFlags[aMidStart + i] = true;
        i += 1;
      } else {
        newFlags[bMidStart + j] = true;
        j += 1;
      }
    }
    while (i < m) {
      oldFlags[aMidStart + i] = true;
      i += 1;
    }
    while (j < n) {
      newFlags[bMidStart + j] = true;
      j += 1;
    }
  } else {
    for (let i = aMidStart; i < aMidEnd; i += 1) oldFlags[i] = true;
    for (let j = bMidStart; j < bMidEnd; j += 1) newFlags[j] = true;
  }

  const unchangedChars = (toks: string[], flags: boolean[]) =>
    toks.reduce((sum, t, idx) => (!flags[idx] && t.trim() ? sum + t.trim().length : sum), 0);
  const totalChars = (toks: string[]) =>
    toks.reduce((sum, t) => (t.trim() ? sum + t.trim().length : sum), 0);

  const oldTotal = totalChars(a);
  const newTotal = totalChars(b);
  const sharedOld = unchangedChars(a, oldFlags);
  const sharedNew = unchangedChars(b, newFlags);
  // Skip noisy inline diff highlights when lines are mostly rewritten (< 30% shared non-space content).
  if (
    (oldTotal > 0 && sharedOld / oldTotal < 0.3) ||
    (newTotal > 0 && sharedNew / newTotal < 0.3)
  ) {
    return { oldSegments: plainOld, newSegments: plainNew };
  }

  return {
    oldSegments: mergeSegments(a.map((text, idx) => ({ text, changed: oldFlags[idx] }))),
    newSegments: mergeSegments(b.map((text, idx) => ({ text, changed: newFlags[idx] }))),
  };
}

export function computeIntralinePairs(rows: DiffLineRow[]): Map<number, WordSegment[]> {
  const result = new Map<number, WordSegment[]>();
  let i = 0;
  while (i < rows.length) {
    if (rows[i].kind === "context") {
      i += 1;
      continue;
    }
    const delIndices: number[] = [];
    while (i < rows.length && rows[i].kind === "del") {
      delIndices.push(i);
      i += 1;
    }
    const addIndices: number[] = [];
    while (i < rows.length && rows[i].kind === "add") {
      addIndices.push(i);
      i += 1;
    }
    if (delIndices.length > 0 && delIndices.length === addIndices.length) {
      for (let k = 0; k < delIndices.length; k += 1) {
        const { oldSegments, newSegments } = computeWordDiff(
          rows[delIndices[k]].text,
          rows[addIndices[k]].text
        );
        if (oldSegments.some((s) => s.changed)) {
          result.set(delIndices[k], oldSegments);
        }
        if (newSegments.some((s) => s.changed)) {
          result.set(addIndices[k], newSegments);
        }
      }
    }
  }
  return result;
}

export interface LedgerIndex {
  reposById: Map<string, RepoInfo>;
  filesByKey: Map<string, FileEntry>;
  hunksById: Map<string, { hunk: HunkEntry; file: FileEntry }>;
  allHunks: HunkEntry[];
}

export function fileKey(repoId: string, relPath: string): string {
  return `${repoId}:${relPath}`;
}

export function buildLedgerIndex(ledger: HunkLedger): LedgerIndex {
  const reposById = new Map<string, RepoInfo>();
  for (const repo of ledger.repos) {
    reposById.set(repo.repo_id, repo);
  }

  const filesByKey = new Map<string, FileEntry>();
  const hunksById = new Map<string, { hunk: HunkEntry; file: FileEntry }>();
  const allHunks: HunkEntry[] = [];

  for (const file of ledger.files) {
    filesByKey.set(fileKey(file.repo_id, file.rel_path), file);
    for (const hunk of file.hunks) {
      hunksById.set(hunk.id, { hunk, file });
      allHunks.push(hunk);
    }
  }

  return { reposById, filesByKey, hunksById, allHunks };
}

export interface ReviewOrder {
  chapters: Chapter[];
  flatHunkIds: string[];
  hunkToChapterId: Map<string, string>;
  /** True when no plan exists yet and a single synthetic "All changes" chapter is shown. */
  isFallback: boolean;
}

/**
 * Reading order for the cockpit: chapters by `order`, each chapter's hunks regrouped by file so
 * keyboard navigation matches what is on screen. Without a plan every hunk goes into one
 * synthetic chapter, so the diff is readable while analysis is still running.
 */
export function buildReviewOrder(plan: ReviewPlan | null, index: LedgerIndex): ReviewOrder {
  const hunkToChapterId = new Map<string, string>();
  const flatHunkIds: string[] = [];

  if (!plan || plan.chapters.length === 0) {
    const ids = index.allHunks.map((h) => h.id);
    if (ids.length === 0) {
      return { chapters: [], flatHunkIds, hunkToChapterId, isFallback: true };
    }
    for (const id of ids) {
      hunkToChapterId.set(id, FALLBACK_CHAPTER_ID);
      flatHunkIds.push(id);
    }
    const fallback: Chapter = {
      id: FALLBACK_CHAPTER_ID,
      order: 1,
      title: "All changes",
      risk: "low",
      kind: "feature",
      summary: "",
      key_decisions: [],
      hunk_ids: ids,
      spec_refs: [],
    };
    return { chapters: [fallback], flatHunkIds, hunkToChapterId, isFallback: true };
  }

  const sorted = [...plan.chapters].sort((a, b) => a.order - b.order);
  const chapters: Chapter[] = [];
  for (const ch of sorted) {
    const owned = ch.hunk_ids.filter((id) => index.hunksById.has(id) && !hunkToChapterId.has(id));
    for (const id of owned) hunkToChapterId.set(id, ch.id);
    const grouped = groupChapterFiles({ ...ch, hunk_ids: owned }, index.hunksById).flatMap((g) =>
      g.hunks.map((h) => h.id)
    );
    flatHunkIds.push(...grouped);
    chapters.push({ ...ch, hunk_ids: grouped });
  }

  return { chapters, flatHunkIds, hunkToChapterId, isFallback: false };
}

const DEFAULT_EDITOR_URI_TEMPLATE = "vscode://file/{abs_path}:{line}";
const ALLOWED_EDITOR_URI_SCHEMES = [
  "vscode:",
  "vscode-insiders:",
  "cursor:",
  "zed:",
  "windsurf:",
  "idea:",
  "jetbrains:",
  "pycharm:",
  "webstorm:",
  "goland:",
  "clion:",
  "rustrover:",
  "subl:",
  "atom:",
  "emacs:",
  "vim:",
  "mvim:",
  "nvim:",
  "txmt:",
  "nova:",
  "fleet:",
  "antigravity:",
] as const;

export function isSafeEditorUriTemplate(template: string): boolean {
  const trimmed = template.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  return ALLOWED_EDITOR_URI_SCHEMES.some((scheme) => lower.startsWith(scheme));
}

function encodeUriPathSegments(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  return normalized
    .split("/")
    .map((segment, index) => {
      if (index === 0 && /^[A-Za-z]:$/.test(segment)) {
        return segment;
      }
      return encodeURIComponent(segment);
    })
    .join("/");
}

export function buildEditorUri(
  template: string,
  repoRoot: string | undefined,
  relPath: string,
  line: number
): string {
  const safeTemplate = isSafeEditorUriTemplate(template) ? template.trim() : DEFAULT_EDITOR_URI_TEMPLATE;
  const cleanRoot = (repoRoot ?? "").replace(/\/+$/, "");
  const cleanRel = relPath.replace(/^\/+/, "");
  const absPath = cleanRoot ? `${cleanRoot}/${cleanRel}` : cleanRel;

  return safeTemplate
    .replaceAll("{abs_path}", encodeUriPathSegments(absPath))
    .replaceAll("{path}", encodeUriPathSegments(relPath))
    .replaceAll("{line}", String(Math.max(1, line)));
}

export function detectLanguageFromPath(filePath: string): string {
  const name = filePath.split("/").pop()?.toLowerCase() ?? "";
  if (name === "dockerfile") return "dockerfile";
  if (name === "cargo.toml" || name.endsWith(".toml")) return "toml";
  if (name.endsWith(".rs")) return "rust";
  if (name.endsWith(".tsx")) return "tsx";
  if (name.endsWith(".ts")) return "typescript";
  if (name.endsWith(".jsx")) return "jsx";
  if (name.endsWith(".js") || name.endsWith(".mjs") || name.endsWith(".cjs")) return "javascript";
  if (name.endsWith(".py")) return "python";
  if (name.endsWith(".go")) return "go";
  if (name.endsWith(".json")) return "json";
  if (name.endsWith(".sql")) return "sql";
  if (name.endsWith(".md")) return "markdown";
  if (name.endsWith(".html") || name.endsWith(".htm")) return "html";
  if (name.endsWith(".css")) return "css";
  if (name.endsWith(".yaml") || name.endsWith(".yml")) return "yaml";
  if (name.endsWith(".sh") || name.endsWith(".bash")) return "bash";
  return "text";
}

export function parseHunkLines(hunk: HunkEntry): DiffLineRow[] {
  let oldLine = hunk.old_start;
  let newLine = hunk.new_start;
  const rows: DiffLineRow[] = [];

  for (const raw of hunk.lines) {
    if (raw.startsWith("+")) {
      rows.push({
        kind: "add",
        oldLine: null,
        newLine,
        text: raw.slice(1),
        raw,
      });
      newLine += 1;
    } else if (raw.startsWith("-")) {
      rows.push({
        kind: "del",
        oldLine,
        newLine: null,
        text: raw.slice(1),
        raw,
      });
      oldLine += 1;
    } else if (raw.startsWith("\\")) {
      // "\ No newline at end of file" marker
      rows.push({
        kind: "context",
        oldLine: null,
        newLine: null,
        text: raw,
        raw,
      });
    } else {
      rows.push({
        kind: "context",
        oldLine,
        newLine,
        text: raw.startsWith(" ") ? raw.slice(1) : raw,
        raw,
      });
      oldLine += 1;
      newLine += 1;
    }
  }

  return rows;
}

export function buildSplitDiffPairs(rows: DiffLineRow[]): SplitDiffPair[] {
  const pairs: SplitDiffPair[] = [];
  let i = 0;

  while (i < rows.length) {
    const row = rows[i];
    if (row.kind === "context") {
      pairs.push({ left: row, leftIndex: i, right: row, rightIndex: i });
      i += 1;
      continue;
    }

    const dels: Array<{ row: DiffLineRow; index: number }> = [];
    while (i < rows.length && rows[i].kind === "del") {
      dels.push({ row: rows[i], index: i });
      i += 1;
    }
    const adds: Array<{ row: DiffLineRow; index: number }> = [];
    while (i < rows.length && rows[i].kind === "add") {
      adds.push({ row: rows[i], index: i });
      i += 1;
    }

    const maxLen = Math.max(dels.length, adds.length);
    for (let j = 0; j < maxLen; j += 1) {
      pairs.push({
        left: dels[j]?.row ?? null,
        leftIndex: dels[j]?.index ?? null,
        right: adds[j]?.row ?? null,
        rightIndex: adds[j]?.index ?? null,
      });
    }
  }

  return pairs;
}

/**
 * Builds a compact side-by-side Ribbon model with no spacer padding rows plus cross-block move detection.
 */
export function buildRibbonDiffModel(rows: DiffLineRow[]): RibbonDiffModel {
  const leftLines: RibbonSideLine[] = [];
  const rightLines: RibbonSideLine[] = [];
  const connectors: RibbonConnector[] = [];

  interface PendingBlock {
    idx: number;
    leftStart: number;
    leftEnd: number;
    rightStart: number;
    rightEnd: number;
    delTexts: string[];
    addTexts: string[];
  }
  const blocks: PendingBlock[] = [];

  let i = 0;
  while (i < rows.length) {
    if (rows[i].kind === "context") {
      leftLines.push({ row: rows[i], rowIndex: i });
      rightLines.push({ row: rows[i], rowIndex: i });
      i += 1;
      continue;
    }

    const leftStart = leftLines.length;
    const rightStart = rightLines.length;
    const delTexts: string[] = [];
    const addTexts: string[] = [];

    while (i < rows.length && rows[i].kind === "del") {
      leftLines.push({ row: rows[i], rowIndex: i });
      delTexts.push(rows[i].text.trim());
      i += 1;
    }
    while (i < rows.length && rows[i].kind === "add") {
      rightLines.push({ row: rows[i], rowIndex: i });
      addTexts.push(rows[i].text.trim());
      i += 1;
    }

    blocks.push({
      idx: blocks.length,
      leftStart,
      leftEnd: leftLines.length,
      rightStart,
      rightEnd: rightLines.length,
      delTexts,
      addTexts,
    });
  }

  // Detect moved blocks: pure deletion block (>= 2 non-empty lines) matching a pure addition block elsewhere.
  const matchedDelBlocks = new Set<number>();
  const matchedAddBlocks = new Set<number>();
  const signature = (lines: string[]): string | null => {
    const nonEmpty = lines.filter((l) => l.length > 0);
    if (nonEmpty.length < 2) return null;
    return nonEmpty.join("\n");
  };

  for (const delBlock of blocks) {
    if (delBlock.addTexts.length > 0) continue;
    const delSig = signature(delBlock.delTexts);
    if (!delSig) continue;

    const addMatch = blocks.find(
      (b) =>
        b.idx !== delBlock.idx &&
        !matchedAddBlocks.has(b.idx) &&
        b.delTexts.length === 0 &&
        signature(b.addTexts) === delSig
    );
    if (addMatch) {
      matchedDelBlocks.add(delBlock.idx);
      matchedAddBlocks.add(addMatch.idx);
      connectors.push({
        id: `move-${delBlock.idx}-${addMatch.idx}`,
        kind: "move",
        leftStart: delBlock.leftStart,
        leftEnd: delBlock.leftEnd,
        rightStart: addMatch.rightStart,
        rightEnd: addMatch.rightEnd,
      });
    }
  }

  for (const b of blocks) {
    if (matchedDelBlocks.has(b.idx) || matchedAddBlocks.has(b.idx)) continue;
    const hasLeft = b.leftEnd > b.leftStart;
    const hasRight = b.rightEnd > b.rightStart;
    const kind = hasLeft && hasRight ? "modify" : hasLeft ? "del" : "add";
    connectors.push({
      id: `c-${b.idx}`,
      kind,
      leftStart: b.leftStart,
      leftEnd: b.leftEnd,
      rightStart: b.rightStart,
      rightEnd: b.rightEnd,
    });
  }

  return { leftLines, rightLines, connectors };
}

export interface ElasticScrollAnchor {
  leftStart: number;
  leftEnd: number;
  rightStart: number;
  rightEnd: number;
}

/**
 * JetBrains-style elastic scroll synchronization across asymmetric diff blocks:
 * unchanged spans scroll 1:1, while on asymmetric blocks the shorter side pauses until bottom borders align.
 */
export function computeElasticScrollTop(
  sourcePos: number,
  anchors: ElasticScrollAnchor[],
  direction: "leftToRight" | "rightToLeft"
): number {
  if (anchors.length === 0) return Math.max(0, sourcePos);

  const getSpan = (seg: ElasticScrollAnchor) =>
    direction === "leftToRight"
      ? { src0: seg.leftStart, src1: seg.leftEnd, dst0: seg.rightStart, dst1: seg.rightEnd }
      : { src0: seg.rightStart, src1: seg.rightEnd, dst0: seg.leftStart, dst1: seg.leftEnd };

  const first = getSpan(anchors[0]);
  if (sourcePos <= first.src0) return Math.max(0, first.dst0);

  let seg = getSpan(anchors[anchors.length - 1]);
  for (const candidate of anchors) {
    const s = getSpan(candidate);
    if (sourcePos <= s.src1) {
      seg = s;
      break;
    }
  }

  const srcH = seg.src1 - seg.src0;
  const dstH = seg.dst1 - seg.dst0;
  if (srcH <= 0) return Math.max(0, seg.dst0);

  const offsetInSeg = Math.max(0, Math.min(srcH, sourcePos - seg.src0));
  if (srcH === dstH) {
    return Math.max(0, seg.dst0 + offsetInSeg);
  }
  if (srcH > dstH) {
    const extra = srcH - dstH;
    if (offsetInSeg <= extra) {
      return Math.max(0, seg.dst0);
    }
    return Math.max(0, seg.dst0 + (offsetInSeg - extra));
  }
  return Math.max(0, seg.dst0 + (offsetInSeg / srcH) * dstH);
}

/**
 * Computes synchronized `(leftY, rightY)` pane offsets from a single master timeline scroll position.
 * Unchanged segments advance 1:1; asymmetric change blocks hold the shorter side until bottom borders align.
 */
export function computeRibbonTimelineOffsets(
  scrollTop: number,
  segments: ElasticScrollAnchor[]
): { leftY: number; rightY: number; totalHeight: number } {
  if (segments.length === 0) {
    const y = Math.max(0, scrollTop);
    return { leftY: y, rightY: y, totalHeight: y };
  }

  let totalHeight = 0;
  const entries = segments.map((s) => {
    const lh = Math.max(0, s.leftEnd - s.leftStart);
    const rh = Math.max(0, s.rightEnd - s.rightStart);
    const th = Math.max(lh, rh);
    const t0 = totalHeight;
    totalHeight += th;
    return { s, lh, rh, th, t0 };
  });

  const clamped = Math.max(0, Math.min(totalHeight, scrollTop));
  for (const entry of entries) {
    if (clamped <= entry.t0 + entry.th || entry === entries[entries.length - 1]) {
      const dt = clamped - entry.t0;
      const leftY = entry.s.leftStart + Math.max(0, Math.min(entry.lh, dt - (entry.th - entry.lh)));
      const rightY = entry.s.rightStart + Math.max(0, Math.min(entry.rh, dt - (entry.th - entry.rh)));
      return { leftY, rightY, totalHeight };
    }
  }

  const last = entries[entries.length - 1];
  return {
    leftY: last.s.leftEnd,
    rightY: last.s.rightEnd,
    totalHeight,
  };
}

/** Maps a connector's `(leftStartPx, rightStartPx)` to its master timeline `scrollTop` offset. */
export function ribbonConnectorTimelineTop(
  connectorLeftStartPx: number,
  connectorRightStartPx: number,
  segments: ElasticScrollAnchor[]
): number {
  let t0 = 0;
  for (const s of segments) {
    const lh = Math.max(0, s.leftEnd - s.leftStart);
    const rh = Math.max(0, s.rightEnd - s.rightStart);
    const th = Math.max(lh, rh);
    if (s.leftStart === connectorLeftStartPx && s.rightStart === connectorRightStartPx) {
      return t0;
    }
    t0 += th;
  }

  t0 = 0;
  for (const s of segments) {
    const lh = Math.max(0, s.leftEnd - s.leftStart);
    const rh = Math.max(0, s.rightEnd - s.rightStart);
    const th = Math.max(lh, rh);
    if (connectorLeftStartPx >= s.leftStart && connectorLeftStartPx <= s.leftEnd) {
      return t0 + Math.max(0, th - lh) + (connectorLeftStartPx - s.leftStart);
    }
    t0 += th;
  }
  return Math.max(0, connectorLeftStartPx);
}

/** Exact master-timeline scroll position where both Left and Right panes have reached their bottoms. */
export function computeRibbonMaxScroll(
  maxLeft: number,
  maxRight: number,
  segments: ElasticScrollAnchor[]
): number {
  if (segments.length === 0) return Math.max(0, maxLeft, maxRight);

  let t0 = 0;
  let tLeftEnd = maxLeft <= 0 ? 0 : -1;
  let tRightEnd = maxRight <= 0 ? 0 : -1;

  for (const s of segments) {
    const lh = Math.max(0, s.leftEnd - s.leftStart);
    const rh = Math.max(0, s.rightEnd - s.rightStart);
    const th = Math.max(lh, rh);
    if (tLeftEnd < 0 && s.leftEnd >= maxLeft) {
      const need = Math.max(0, maxLeft - s.leftStart);
      tLeftEnd = t0 + Math.max(0, th - lh) + need;
    }
    if (tRightEnd < 0 && s.rightEnd >= maxRight) {
      const need = Math.max(0, maxRight - s.rightStart);
      tRightEnd = t0 + Math.max(0, th - rh) + need;
    }
    t0 += th;
  }

  return Math.max(0, tLeftEnd < 0 ? t0 : tLeftEnd, tRightEnd < 0 ? t0 : tRightEnd);
}

/**
 * Returns 0-based indices in `sourceLines` that are NOT matched in order against `targetLines` via LCS.
 */
export function computeChangedLineIndices(
  sourceLines: string[],
  targetLines: string[]
): Set<number> {
  const m = sourceLines.length;
  const n = targetLines.length;
  const changed = new Set<number>();
  if (m === 0) return changed;

  let prefix = 0;
  while (prefix < m && prefix < n && sourceLines[prefix] === targetLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < m - prefix &&
    suffix < n - prefix &&
    sourceLines[m - 1 - suffix] === targetLines[n - 1 - suffix]
  ) {
    suffix += 1;
  }

  const sm = m - prefix - suffix;
  const tn = n - prefix - suffix;
  if (sm <= 0) return changed;
  if (tn <= 0) {
    for (let i = 0; i < sm; i += 1) changed.add(prefix + i);
    return changed;
  }

  if (sm * tn <= 160_000) {
    const cols = tn + 1;
    const dp = new Int32Array((sm + 1) * cols);
    for (let i = sm - 1; i >= 0; i -= 1) {
      const a = sourceLines[prefix + i];
      const rowOff = i * cols;
      const nextOff = (i + 1) * cols;
      for (let j = tn - 1; j >= 0; j -= 1) {
        if (a === targetLines[prefix + j]) {
          dp[rowOff + j] = 1 + dp[nextOff + j + 1];
        } else {
          const down = dp[nextOff + j];
          const right = dp[rowOff + j + 1];
          dp[rowOff + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < sm && j < tn) {
      if (sourceLines[prefix + i] === targetLines[prefix + j]) {
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        changed.add(prefix + i);
        i += 1;
      } else {
        j += 1;
      }
    }
    while (i < sm) {
      changed.add(prefix + i);
      i += 1;
    }
    return changed;
  }

  const remainingCounts = new Map<string, number>();
  for (let j = 0; j < tn; j += 1) {
    const line = targetLines[prefix + j];
    remainingCounts.set(line, (remainingCounts.get(line) ?? 0) + 1);
  }
  for (let i = 0; i < sm; i += 1) {
    const line = sourceLines[prefix + i];
    const count = remainingCounts.get(line) ?? 0;
    if (count > 0) {
      remainingCounts.set(line, count - 1);
    } else {
      changed.add(prefix + i);
    }
  }
  return changed;
}

/**
 * Stitches a file's hunks with optional full-file Before/After lines into one continuous row stream.
 */
export function buildContinuousFileRows(
  hunks: HunkEntry[],
  oldFileLines?: string[] | null,
  newFileLines?: string[] | null
): DiffLineRow[] {
  const ordered = [...hunks]
    .filter((h) => !h.is_bulk_placeholder && h.header !== "@@ meta @@")
    .sort((a, b) => a.new_start - b.new_start || a.old_start - b.old_start);

  const out: DiffLineRow[] = [];
  let nextOldLine = 1;
  let nextNewLine = 1;

  for (const hunk of ordered) {
    const parsed = parseHunkLines(hunk);
    if (parsed.length === 0) continue;

    const firstWithOld = parsed.find((r) => r.oldLine !== null)?.oldLine;
    const firstWithNew = parsed.find((r) => r.newLine !== null)?.newLine;
    const hunkFirstOld = firstWithOld ?? hunk.old_start + 1;
    const hunkFirstNew = firstWithNew ?? hunk.new_start + 1;

    const gapCount = Math.max(0, Math.min(hunkFirstOld - nextOldLine, hunkFirstNew - nextNewLine));
    for (let k = 0; k < gapCount; k += 1) {
      const oldLn = nextOldLine + k;
      const newLn = nextNewLine + k;
      const text = newFileLines?.[newLn - 1] ?? oldFileLines?.[oldLn - 1];
      if (text === undefined) break;
      out.push({
        kind: "context",
        oldLine: oldLn,
        newLine: newLn,
        text,
        raw: ` ${text}`,
      });
    }
    if (out.length > 0) {
      const last = out[out.length - 1];
      if (last.oldLine !== null) nextOldLine = Math.max(nextOldLine, last.oldLine + 1);
      if (last.newLine !== null) nextNewLine = Math.max(nextNewLine, last.newLine + 1);
    }

    for (const row of parsed) {
      if (row.kind === "context") {
        if (
          (row.oldLine !== null && row.oldLine < nextOldLine) ||
          (row.newLine !== null && row.newLine < nextNewLine)
        ) {
          continue;
        }
        out.push(row);
        if (row.oldLine !== null) nextOldLine = Math.max(nextOldLine, row.oldLine + 1);
        if (row.newLine !== null) nextNewLine = Math.max(nextNewLine, row.newLine + 1);
      } else if (row.kind === "del") {
        out.push(row);
        if (row.oldLine !== null) nextOldLine = Math.max(nextOldLine, row.oldLine + 1);
      } else {
        out.push(row);
        if (row.newLine !== null) nextNewLine = Math.max(nextNewLine, row.newLine + 1);
      }
    }
  }

  if (newFileLines && newFileLines.length > 0) {
    while (nextNewLine <= newFileLines.length) {
      const text = newFileLines[nextNewLine - 1];
      out.push({
        kind: "context",
        oldLine: nextOldLine,
        newLine: nextNewLine,
        text,
        raw: ` ${text}`,
      });
      nextOldLine += 1;
      nextNewLine += 1;
    }
  }

  return out;
}

export interface RibbonFoldRegion {
  id: string;
  hiddenCount: number;
  startOld: number | null;
  endOld: number | null;
  startNew: number | null;
  endNew: number | null;
}

/**
 * Collapses long runs of unchanged context rows down to `contextLines` around changes,
 * recording symmetrical fold markers keyed by visible row index (or `visibleRows.length` for EOF).
 */
export function foldUnchangedDiffRows(
  rows: DiffLineRow[],
  expandedFoldIds: ReadonlySet<string>,
  contextLines = 3
): { visibleRows: DiffLineRow[]; foldsBeforeRow: Map<number, RibbonFoldRegion> } {
  const visibleRows: DiffLineRow[] = [];
  const foldsBeforeRow = new Map<number, RibbonFoldRegion>();

  let i = 0;
  while (i < rows.length) {
    if (rows[i].kind !== "context") {
      visibleRows.push(rows[i]);
      i += 1;
      continue;
    }

    const runStart = i;
    while (i < rows.length && rows[i].kind === "context") {
      i += 1;
    }
    const runEnd = i;
    const runLen = runEnd - runStart;

    const hasChangeBefore = runStart > 0;
    const hasChangeAfter = runEnd < rows.length;
    const keepStart = hasChangeBefore ? Math.min(contextLines, runLen) : 0;
    const keepEnd = hasChangeAfter ? Math.min(contextLines, runLen - keepStart) : 0;
    const hiddenStart = runStart + keepStart;
    const hiddenEnd = runEnd - keepEnd;
    const hiddenCount = hiddenEnd - hiddenStart;

    if (hiddenCount < 3) {
      for (let k = runStart; k < runEnd; k += 1) visibleRows.push(rows[k]);
      continue;
    }

    const firstHidden = rows[hiddenStart];
    const lastHidden = rows[hiddenEnd - 1];
    const foldId = `fold-${firstHidden.newLine ?? firstHidden.oldLine ?? hiddenStart}`;

    if (expandedFoldIds.has(foldId)) {
      for (let k = runStart; k < runEnd; k += 1) visibleRows.push(rows[k]);
      continue;
    }

    for (let k = runStart; k < hiddenStart; k += 1) {
      visibleRows.push(rows[k]);
    }
    foldsBeforeRow.set(visibleRows.length, {
      id: foldId,
      hiddenCount,
      startOld: firstHidden.oldLine,
      endOld: lastHidden.oldLine,
      startNew: firstHidden.newLine,
      endNew: lastHidden.newLine,
    });
    for (let k = hiddenEnd; k < runEnd; k += 1) {
      visibleRows.push(rows[k]);
    }
  }

  return { visibleRows, foldsBeforeRow };
}

export type MinimapStyle = "ruler" | "code";

export interface MinimapSegment {
  id: string;
  hunkId: string;
  kind: "add" | "del" | "modify" | "move";
  topPct: number;
  heightPct: number;
  label: string;
}

export interface MinimapCodeLine {
  indent: number;
  length: number;
  kind: "context" | "add" | "del" | "modify";
  text?: string;
}

export interface FileMinimapModel {
  segments: MinimapSegment[];
  codeLines: MinimapCodeLine[];
  totalLines: number;
}

/** Builds normalized `[0..1]` change bands and downsampled line geometry for the file minimap. */
export function buildFileMinimapModel(
  hunks: HunkEntry[],
  totalLines?: number | null
): FileMinimapModel {
  const ordered = [...hunks]
    .filter((h) => !h.is_bulk_placeholder && !isMetaHunk(h))
    .sort((a, b) => a.new_start - b.new_start || a.old_start - b.old_start);

  const maxLine = Math.max(
    totalLines ?? 0,
    ...ordered.map((h) => hunkEndLine(h)),
    1
  );

  const segments: MinimapSegment[] = [];
  const rawCodeLines: MinimapCodeLine[] = [];

  for (const hunk of ordered) {
    const rows = parseHunkLines(hunk);
    const ribbon = buildRibbonDiffModel(rows);
    const title = hunkTitle(hunk);

    for (const c of ribbon.connectors) {
      const firstRight = ribbon.rightLines[c.rightStart]?.row;
      const lastRight = ribbon.rightLines[Math.max(c.rightStart, c.rightEnd - 1)]?.row;
      const firstLeft = ribbon.leftLines[c.leftStart]?.row;
      const lastLeft = ribbon.leftLines[Math.max(c.leftStart, c.leftEnd - 1)]?.row;

      const startLine =
        firstRight?.newLine ?? firstLeft?.oldLine ?? hunk.new_start;
      const endLine =
        lastRight?.newLine ?? lastLeft?.oldLine ?? Math.max(startLine, hunkEndLine(hunk));
      const spanLines = Math.max(1, endLine - startLine + 1);

      const topPct = Math.max(0, Math.min(0.98, (startLine - 1) / maxLine));
      const heightPct = Math.max(0.015, Math.min(1 - topPct, spanLines / maxLine));

      segments.push({
        id: `${hunk.id}:${c.id}`,
        hunkId: hunk.id,
        kind: c.kind,
        topPct,
        heightPct,
        label: title,
      });
    }

    for (let idx = 0; idx < rows.length; idx += 1) {
      const r = rows[idx];
      const indentMatch = /^(\s*)/.exec(r.text);
      const indent = indentMatch ? indentMatch[1].length : 0;
      const length = r.text.trimEnd().length;
      const kind: MinimapCodeLine["kind"] =
        r.kind === "add"
          ? rows[idx - 1]?.kind === "del"
            ? "modify"
            : "add"
          : r.kind === "del"
          ? "del"
          : "context";
      rawCodeLines.push({ indent, length, kind, text: r.text.slice(0, 96) });
    }
  }

  const MAX_CODE_LINES = 1500;
  let codeLines = rawCodeLines;
  if (rawCodeLines.length > MAX_CODE_LINES) {
    const step = rawCodeLines.length / MAX_CODE_LINES;
    codeLines = [];
    for (let i = 0; i < MAX_CODE_LINES; i += 1) {
      codeLines.push(rawCodeLines[Math.floor(i * step)]);
    }
  }

  return { segments, codeLines, totalLines: maxLine };
}

/**
 * Builds a clean final-code reading view: only final lines plus compact inline markers for deleted/replaced code.
 */
export function buildCleanReadingModel(rows: DiffLineRow[]): CleanReadingItem[] {
  const items: CleanReadingItem[] = [];
  let i = 0;
  let markerIdx = 0;

  while (i < rows.length) {
    const row = rows[i];
    if (row.kind === "context") {
      items.push({ kind: "line", row, rowIndex: i, changeKind: "unchanged" });
      i += 1;
      continue;
    }

    const dels: DiffLineRow[] = [];
    while (i < rows.length && rows[i].kind === "del") {
      dels.push(rows[i]);
      i += 1;
    }

    const adds: Array<{ row: DiffLineRow; rowIndex: number }> = [];
    while (i < rows.length && rows[i].kind === "add") {
      adds.push({ row: rows[i], rowIndex: i });
      i += 1;
    }

    if (adds.length > 0) {
      const changeKind = dels.length > 0 ? "modified" : "added";
      adds.forEach((entry, idx) => {
        items.push({
          kind: "line",
          row: entry.row,
          rowIndex: entry.rowIndex,
          changeKind,
          ...(idx === 0 && dels.length > 0 ? { replacedOldLines: dels } : {}),
        });
      });
    } else if (dels.length > 0) {
      items.push({
        kind: "deleted_marker",
        id: `del-${markerIdx++}`,
        deletedLines: dels,
      });
    }
  }

  return items;
}

export const FALLBACK_CHAPTER_ID = "__all_changes__";

export function hunkEndLine(hunk: HunkEntry): number {
  return Math.max(hunk.new_start, hunk.new_start + Math.max(1, hunk.new_count) - 1);
}

export function splitPath(relPath: string): { dir: string; name: string } {
  const idx = relPath.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: relPath };
  return { dir: relPath.slice(0, idx + 1), name: relPath.slice(idx + 1) };
}

/** Placeholder hunk the ledger adds for files with no content hunks (rename, mode change, empty file). */
export function isMetaHunk(hunk: HunkEntry): boolean {
  return hunk.header === "@@ meta @@";
}

/** Human label for a hunk: the enclosing symbol when git reported one, else its line range. */
export function hunkTitle(hunk: HunkEntry): string {
  const hint = hunk.context_hint?.trim();
  if (hint) return hint;
  if (hunk.is_bulk_placeholder) return "Folded file";
  if (isMetaHunk(hunk)) return "No content change";
  return `Lines ${hunk.new_start}–${hunkEndLine(hunk)}`;
}

/** `file.rs:88` reference used wherever a raw hunk id would otherwise be shown. */
export function hunkRefLabel(file: FileEntry, hunk: HunkEntry): string {
  const { name } = splitPath(file.rel_path);
  return hunk.is_bulk_placeholder ? name : `${name}:${hunk.new_start}`;
}

export interface ChapterFileGroup {
  key: string;
  file: FileEntry;
  hunks: HunkEntry[];
}

/** Groups a chapter's hunks by file, keeping the chapter's own hunk order. */
export function groupChapterFiles(
  chapter: Chapter,
  hunksById: Map<string, { hunk: HunkEntry; file: FileEntry }>
): ChapterFileGroup[] {
  const groups = new Map<string, ChapterFileGroup>();
  for (const hunkId of chapter.hunk_ids) {
    const match = hunksById.get(hunkId);
    if (!match) continue;
    const key = fileKey(match.file.repo_id, match.file.rel_path);
    let group = groups.get(key);
    if (!group) {
      group = { key, file: match.file, hunks: [] };
      groups.set(key, group);
    }
    group.hunks.push(match.hunk);
  }
  return Array.from(groups.values());
}

export interface FocusFileItem {
  chapterId: string;
  chapterOrder: number;
  chapterTitle: string;
  fileKey: string;
  file: FileEntry;
  hunks: HunkEntry[];
  indexInChapter: number;
  chapterFileCount: number;
}

/** Builds the flat ordered file list across all chapters for Focused Review Mode. */
export function buildFocusFileList(
  chapters: Chapter[],
  hunksById: Map<string, { hunk: HunkEntry; file: FileEntry }>,
  fileSort: "review" | "alpha"
): FocusFileItem[] {
  const items: FocusFileItem[] = [];
  for (const ch of chapters) {
    const raw = groupChapterFiles(ch, hunksById);
    const ordered =
      fileSort === "alpha" ? [...raw].sort((a, b) => a.key.localeCompare(b.key)) : raw;
    ordered.forEach((group, idx) => {
      items.push({
        chapterId: ch.id,
        chapterOrder: ch.order,
        chapterTitle: ch.title,
        fileKey: group.key,
        file: group.file,
        hunks: group.hunks,
        indexInChapter: idx,
        chapterFileCount: ordered.length,
      });
    });
  }
  return items;
}

export function isFocusFileReviewed(
  item: FocusFileItem,
  reviewedHashes: ReadonlySet<string>
): boolean {
  return item.hunks.length > 0 && item.hunks.every((h) => reviewedHashes.has(h.content_hash));
}

export function findNextUnreviewedFocusFile(
  items: FocusFileItem[],
  fromIndex: number,
  reviewedHashes: ReadonlySet<string>,
  wrap = false
): FocusFileItem | null {
  if (items.length === 0) return null;
  const start = Math.max(0, fromIndex + 1);
  for (let i = start; i < items.length; i += 1) {
    if (!isFocusFileReviewed(items[i], reviewedHashes)) return items[i];
  }
  if (wrap) {
    const end = Math.min(items.length, Math.max(0, fromIndex));
    for (let i = 0; i < end; i += 1) {
      if (!isFocusFileReviewed(items[i], reviewedHashes)) return items[i];
    }
  }
  return null;
}

export function findPrevUnreviewedFocusFile(
  items: FocusFileItem[],
  fromIndex: number,
  reviewedHashes: ReadonlySet<string>
): FocusFileItem | null {
  for (let i = Math.min(items.length - 1, fromIndex - 1); i >= 0; i -= 1) {
    if (!isFocusFileReviewed(items[i], reviewedHashes)) return items[i];
  }
  return null;
}
