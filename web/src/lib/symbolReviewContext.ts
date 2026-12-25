import { FALLBACK_CHAPTER_ID, hunkEndLine, parseHunkLines, type LedgerIndex } from "./diff";
import type { Chapter, FileEntry, HunkEntry, ReviewNote } from "../types/api";
import type { IdeHoverResponse } from "../types/ideIntel";

export interface SymbolSignatureDiff {
  before: string;
  after: string;
}

export interface SymbolReviewContext {
  status: "new" | "modified";
  hunkId: string;
  filePath: string;
  line: number;
  chapterOrder: number | null;
  chapterTitle: string | null;
  signatureDiff: SymbolSignatureDiff | null;
  openNotesCount: number;
  keyDecisionTitle: string | null;
}

export interface MicroExplainContext {
  repoId: string;
  filePath: string;
  contentHash?: string | null;
  startLine: number;
  endLine: number;
  selectedText: string;
  chapterSummary?: string | null;
  symbolName: string;
}

export type MicroExplainFn = (
  ctx: MicroExplainContext,
  opts: { onDelta: (delta: string) => void; signal: AbortSignal }
) => Promise<string | null>;

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findMatchingFile(
  ledgerIndex: LedgerIndex,
  repoRelPath: string | null | undefined,
  absPath: string | null | undefined
): FileEntry | null {
  const normRel = repoRelPath ? normalizePath(repoRelPath) : null;
  const normAbs = absPath ? normalizePath(absPath) : null;

  if (normRel) {
    for (const file of ledgerIndex.filesByKey.values()) {
      if (normalizePath(file.rel_path) === normRel) {
        return file;
      }
    }
  }

  if (normAbs) {
    for (const file of ledgerIndex.filesByKey.values()) {
      const candidate = `/${normalizePath(file.rel_path)}`;
      if (normAbs.endsWith(candidate) || normAbs === normalizePath(file.rel_path)) {
        return file;
      }
    }
  }

  return null;
}

function findMatchingHunk(file: FileEntry, line: number): HunkEntry | null {
  for (const hunk of file.hunks) {
    const end = hunkEndLine(hunk);
    if (hunk.new_start <= line + 2 && end >= line - 2) {
      return hunk;
    }
  }
  if (file.status === "added" && file.hunks.length > 0) {
    return file.hunks[0];
  }
  return null;
}

const DECL_KEYWORD_RE =
  /\b(fn|struct|enum|trait|type|const|static|mod|class|interface|function|def|func|fun|val|var|pub|export|async)\b/;

/**
 * Resolves whether the currently hovered IDE symbol points to a definition that was added
 * or modified in the active Hunkweave review, along with signature diffs and review links.
 */
export function resolveSymbolReviewContext(params: {
  hover: IdeHoverResponse | null;
  symbolWord: string;
  ledgerIndex: LedgerIndex;
  chapters: Chapter[];
  notes: ReviewNote[];
}): SymbolReviewContext | null {
  const { hover, symbolWord, ledgerIndex, chapters, notes } = params;
  const target = hover?.sourceTarget;
  if (!target || (!target.repoRelPath && !target.absPath)) return null;

  const trimmedWord = symbolWord.trim();
  if (!trimmedWord) return null;

  const file = findMatchingFile(ledgerIndex, target.repoRelPath, target.absPath);
  if (!file) return null;

  const line = target.line;
  const hunk = findMatchingHunk(file, line);
  if (!hunk) return null;

  const rows = parseHunkLines(hunk);
  const wordRe = new RegExp(`\\b${escapeRegExp(trimmedWord)}\\b`);
  const callRe = new RegExp(`\\b${escapeRegExp(trimmedWord)}\\s*\\(`);

  let status: "new" | "modified";
  if (file.status === "added") {
    status = "new";
  } else {
    const nearRows = rows.filter(
      (r) => r.newLine != null && Math.abs(r.newLine - line) <= 2
    );
    const exactOrNearChanged = nearRows.some((r) => r.kind === "add" || r.kind === "del");
    const changedSoonAfter = rows.some(
      (r) =>
        (r.kind === "add" || r.kind === "del") &&
        r.newLine != null &&
        r.newLine >= line &&
        r.newLine <= line + 3
    );

    if (!exactOrNearChanged && !changedSoonAfter) {
      const targetRow = rows.find((r) => r.newLine === line);
      if (targetRow && targetRow.kind === "context") {
        return null;
      }
      if (!targetRow) {
        return null;
      }
    }

    const addMatches = rows.some((r) => r.kind === "add" && wordRe.test(r.text));
    const delMatches = rows.some((r) => r.kind === "del" && wordRe.test(r.text));
    status = addMatches && !delMatches ? "new" : "modified";
  }

  let signatureDiff: SymbolSignatureDiff | null = null;
  if (file.status !== "added") {
    const isDeclLine = (text: string) =>
      wordRe.test(text) && (DECL_KEYWORD_RE.test(text) || callRe.test(text));
    const delDecl = rows.filter((r) => r.kind === "del" && isDeclLine(r.text));
    const addDecl = rows.filter((r) => r.kind === "add" && isDeclLine(r.text));

    if (delDecl.length > 0 && addDecl.length > 0) {
      const bestAdd = [...addDecl].sort(
        (a, b) =>
          Math.abs((a.newLine ?? line) - line) - Math.abs((b.newLine ?? line) - line)
      )[0];
      const before = delDecl[0].text.trim();
      const after = bestAdd.text.trim();
      if (before && after && before !== after) {
        signatureDiff = { before, after };
      }
    }
  }

  const matchedChapter = chapters.find((c) => c.hunk_ids.includes(hunk.id)) ?? null;
  const chapterOrder =
    matchedChapter && matchedChapter.id !== FALLBACK_CHAPTER_ID
      ? matchedChapter.order
      : null;
  const chapterTitle =
    matchedChapter && matchedChapter.id !== FALLBACK_CHAPTER_ID
      ? matchedChapter.title
      : null;

  const normFileRel = normalizePath(file.rel_path);
  const openNotesCount = notes.filter((n) => {
    if (n.resolved) return false;
    if (n.content_hash && n.content_hash === hunk.content_hash) return true;
    if (n.hunk_id && n.hunk_id === hunk.id) return true;
    if (
      n.file_path &&
      normalizePath(n.file_path) === normFileRel &&
      n.line_start != null &&
      n.line_end != null &&
      line >= n.line_start &&
      line <= n.line_end
    ) {
      return true;
    }
    return false;
  }).length;

  let keyDecisionTitle: string | null = null;
  const orderedChapters = matchedChapter
    ? [matchedChapter, ...chapters.filter((c) => c.id !== matchedChapter.id)]
    : chapters;
  for (const ch of orderedChapters) {
    const decision = ch.key_decisions.find((d) => d.hunk_ids.includes(hunk.id));
    if (decision) {
      keyDecisionTitle = decision.title;
      break;
    }
  }

  return {
    status,
    hunkId: hunk.id,
    filePath: file.rel_path,
    line,
    chapterOrder,
    chapterTitle,
    signatureDiff,
    openNotesCount,
    keyDecisionTitle,
  };
}
