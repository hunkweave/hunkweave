import { describe, expect, it } from "vitest";
import { buildLedgerIndex, FALLBACK_CHAPTER_ID } from "./diff";
import { resolveSymbolReviewContext } from "./symbolReviewContext";
import type { Chapter, FileEntry, HunkEntry, HunkLedger, ReviewNote } from "../types/api";

function makeHunk(overrides: Partial<HunkEntry> = {}): HunkEntry {
  return {
    id: "h1",
    repo_id: "backend",
    file_path: "src/grader.rs",
    content_hash: "hash-1",
    header: "@@ -10,4 +10,5 @@",
    old_start: 10,
    old_count: 4,
    new_start: 10,
    new_count: 5,
    lines: [
      " let x = 1;",
      "-pub fn grade(a: &str) -> f64 {",
      "+pub fn grade(a: &str, strict: bool) -> GradeResult {",
      "+    GradeResult::from_score(a, strict)",
      " }",
    ],
    context_hint: null,
    added_lines: 2,
    removed_lines: 1,
    is_bulk_placeholder: false,
    ...overrides,
  };
}

function makeFile(overrides: Partial<FileEntry> = {}): FileEntry {
  return {
    repo_id: "backend",
    rel_path: "src/grader.rs",
    old_path: null,
    status: "modified",
    role: "source",
    noise: "hand_written",
    is_sensitive: false,
    is_binary: false,
    added_lines: 2,
    removed_lines: 1,
    bulk_summary: null,
    hunks: [makeHunk()],
    ...overrides,
  };
}

function makeLedger(files: FileEntry[]): HunkLedger {
  return {
    repos: [
      {
        repo_id: "backend",
        root: "/repo",
        branch: "main",
        range_label: "HEAD",
        stream_key: "stream-1",
        pr_url: null,
        is_readonly_cache: false,
      },
    ],
    files,
  };
}

function makeChapter(overrides: Partial<Chapter> = {}): Chapter {
  return {
    id: "ch1",
    order: 2,
    title: "Grading core",
    risk: "high",
    kind: "feature",
    summary: "Updates grading signature",
    key_decisions: [
      {
        title: "Return structured GradeResult",
        rationale: "Avoids lossy floats",
        hunk_ids: ["h1"],
      },
    ],
    hunk_ids: ["h1"],
    spec_refs: [],
    ...overrides,
  };
}

function makeNote(overrides: Partial<ReviewNote> = {}): ReviewNote {
  return {
    id: "n1",
    session_id: "s1",
    repo_stream_key: "stream-1",
    chapter_id: "ch1",
    hunk_id: "h1",
    content_hash: "hash-1",
    repo_id: "backend",
    file_path: "src/grader.rs",
    line_start: 11,
    line_end: 12,
    body: "Double check strict flag",
    severity: "suggestion",
    resolved: false,
    created_at: 1,
    ...overrides,
  };
}

describe("resolveSymbolReviewContext", () => {
  it("returns null for external or unchanged symbols", () => {
    const ledgerIndex = buildLedgerIndex(makeLedger([makeFile()]));
    expect(
      resolveSymbolReviewContext({
        hover: { sourceTarget: { repoRelPath: "src/other.rs", absPath: "/repo/src/other.rs", line: 5, column: 1 } },
        symbolWord: "grade",
        ledgerIndex,
        chapters: [makeChapter()],
        notes: [],
      })
    ).toBeNull();

    const ctxHunk = makeHunk({
      id: "h-ctx",
      old_start: 1,
      old_count: 8,
      new_start: 1,
      new_count: 8,
      lines: [
        " fn unchanged() {}",
        " let a = 1;",
        " let b = 2;",
        " let c = 3;",
        " let d = 4;",
        " let e = 5;",
        "+let f = 6;",
      ],
    });
    const ctxLedger = buildLedgerIndex(makeLedger([makeFile({ hunks: [ctxHunk] })]));
    expect(
      resolveSymbolReviewContext({
        hover: { sourceTarget: { repoRelPath: "src/grader.rs", absPath: "/repo/src/grader.rs", line: 1, column: 4 } },
        symbolWord: "unchanged",
        ledgerIndex: ctxLedger,
        chapters: [],
        notes: [],
      })
    ).toBeNull();
  });

  it("classifies added files as new with chapter order", () => {
    const addedFile = makeFile({
      status: "added",
      rel_path: "src/entities.rs",
      hunks: [
        makeHunk({
          id: "h-new",
          file_path: "src/entities.rs",
          new_start: 1,
          new_count: 3,
          old_start: 0,
          old_count: 0,
          lines: ["+pub struct Outcome {", "+    pub ok: bool,", "+}"],
        }),
      ],
    });
    const ledgerIndex = buildLedgerIndex(makeLedger([addedFile]));
    const ctx = resolveSymbolReviewContext({
      hover: { sourceTarget: { repoRelPath: "./src/entities.rs", absPath: "/repo/src/entities.rs", line: 1, column: 12 } },
      symbolWord: "Outcome",
      ledgerIndex,
      chapters: [makeChapter({ id: "ch1", order: 1, hunk_ids: ["h-new"], key_decisions: [] })],
      notes: [],
    });

    expect(ctx).not.toBeNull();
    expect(ctx?.status).toBe("new");
    expect(ctx?.chapterOrder).toBe(1);
    expect(ctx?.signatureDiff).toBeNull();
    expect(ctx?.hunkId).toBe("h-new");
  });

  it("detects modified signature diffs, unresolved note counts, and key decisions", () => {
    const ledgerIndex = buildLedgerIndex(makeLedger([makeFile()]));
    const ctx = resolveSymbolReviewContext({
      hover: { sourceTarget: { repoRelPath: "src/grader.rs", absPath: "/repo/src/grader.rs", line: 11, column: 8 } },
      symbolWord: "grade",
      ledgerIndex,
      chapters: [makeChapter()],
      notes: [
        makeNote({ id: "n-open", resolved: false }),
        makeNote({ id: "n-resolved", resolved: true }),
      ],
    });

    expect(ctx).toEqual({
      status: "modified",
      hunkId: "h1",
      filePath: "src/grader.rs",
      line: 11,
      chapterOrder: 2,
      chapterTitle: "Grading core",
      signatureDiff: {
        before: "pub fn grade(a: &str) -> f64 {",
        after: "pub fn grade(a: &str, strict: bool) -> GradeResult {",
      },
      openNotesCount: 1,
      keyDecisionTitle: "Return structured GradeResult",
    });
  });

  it("matches absPath suffix with backslashes and ignores fallback chapter number", () => {
    const ledgerIndex = buildLedgerIndex(makeLedger([makeFile()]));
    const ctx = resolveSymbolReviewContext({
      hover: { sourceTarget: { absPath: "C:\\work\\repo\\src\\grader.rs", line: 11, column: 8 } },
      symbolWord: "grade",
      ledgerIndex,
      chapters: [makeChapter({ id: FALLBACK_CHAPTER_ID, order: 1, key_decisions: [] })],
      notes: [],
    });

    expect(ctx).not.toBeNull();
    expect(ctx?.chapterOrder).toBeNull();
    expect(ctx?.keyDecisionTitle).toBeNull();
  });
});
