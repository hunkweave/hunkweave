import { describe, expect, it } from "vitest";
import type { HunkEntry, SessionResponse } from "../types/api";
import {
  computeSessionDelta,
  diffCodeLines,
  extractPostSideLines,
  pairChangedHunks,
} from "./versionDiff";

function makeHunk(overrides: Partial<HunkEntry> = {}): HunkEntry {
  return {
    id: overrides.id ?? "h1",
    repo_id: overrides.repo_id ?? "r1",
    file_path: overrides.file_path ?? "src/auth.rs",
    header: overrides.header ?? "@@ -10,4 +10,4 @@",
    old_start: overrides.old_start ?? 10,
    old_count: overrides.old_count ?? 4,
    new_start: overrides.new_start ?? 10,
    new_count: overrides.new_count ?? 4,
    lines: overrides.lines ?? [
      " fn verify(tok: &str) -> bool {",
      "-    tok.len() > 0",
      "+    !tok.is_empty()",
      " }",
    ],
    context_hint: overrides.context_hint ?? "fn verify",
    content_hash: overrides.content_hash ?? "hash-1",
    added_lines: overrides.added_lines ?? 1,
    removed_lines: overrides.removed_lines ?? 1,
    is_bulk_placeholder: overrides.is_bulk_placeholder ?? false,
  };
}

function makeSession(hunks: HunkEntry[], reviewId = "rv-1"): SessionResponse {
  return {
    review_id: reviewId,
    title: "Test Review",
    revision: 1,
    reviewed_hashes: [],
    notes: [],
    changed_notes: [],
    plan: null,
    analysis_state: "idle",
    exclude_globs: [],
    editor_uri_template: "vscode://file/{root}/{path}:{line}",
    verification_parent: null,
    verification_versions: [],
    ledger: {
      repos: [
        {
          repo_id: "r1",
          name: "repo",
          root: "/repo",
          range_label: "HEAD",
          is_readonly_cache: false,
        },
      ],
      files: [
        {
          repo_id: "r1",
          rel_path: "src/auth.rs",
          status: "modified",
          is_binary: false,
          is_sensitive: false,
          additions: 1,
          deletions: 1,
          noise: "none",
          bulk_summary: null,
          hunks,
        },
      ],
    },
  } as unknown as SessionResponse;
}

describe("versionDiff", () => {
  it("extracts post-side lines excluding removed lines and hunk metadata", () => {
    const hunk = makeHunk({
      new_start: 10,
      lines: [
        " fn verify(tok: &str) -> bool {",
        "-    old_check(tok)",
        "+    new_check(tok)",
        "\\ No newline at end of file",
        " }",
      ],
    });
    expect(extractPostSideLines(hunk)).toEqual([
      { lineNo: 10, text: "fn verify(tok: &str) -> bool {" },
      { lineNo: 11, text: "    new_check(tok)" },
      { lineNo: 12, text: "}" },
    ]);
  });

  it("produces compact LCS line diffs with del/add/ctx entries", () => {
    const diff = diffCodeLines(
      [
        { lineNo: 1, text: "fn a() {" },
        { lineNo: 2, text: "  let x = 1;" },
        { lineNo: 3, text: "  return x;" },
        { lineNo: 4, text: "}" },
      ],
      [
        { lineNo: 1, text: "fn a() {" },
        { lineNo: 2, text: "  let x = 2;" },
        { lineNo: 3, text: "  return x;" },
        { lineNo: 4, text: "}" },
      ]
    );
    expect(diff.some((l) => l.kind === "del" && l.text === "  let x = 1;")).toBe(true);
    expect(diff.some((l) => l.kind === "add" && l.text === "  let x = 2;")).toBe(true);
    expect(diff.some((l) => l.kind === "ctx" && l.text === "fn a() {")).toBe(true);
  });

  it("pairs a 1-line edit in the same file region as modified instead of removed + added", () => {
    const before = makeSession([
      makeHunk({ id: "h1", content_hash: "h-a", lines: [" fn f() {", "+    let v = 1;", " }"] }),
      makeHunk({
        id: "h-same",
        old_start: 50,
        new_start: 50,
        content_hash: "h-same",
        lines: [" fn keep() {}"],
      }),
    ]);
    const after = makeSession([
      makeHunk({
        id: "h1-v2",
        content_hash: "h-b",
        new_start: 11,
        lines: [" fn f() {", "+    let v = 2;", " }"],
      }),
      makeHunk({
        id: "h-same-2",
        old_start: 50,
        new_start: 50,
        content_hash: "h-same",
        lines: [" fn keep() {}"],
      }),
    ]);

    const paired = pairChangedHunks(before, after);
    expect(paired.unchangedCount).toBe(1);
    expect(paired.changes).toHaveLength(1);
    expect(paired.changes[0].kind).toBe("modified");
    expect(paired.changes[0].diffLines.some((l) => l.kind === "del" && l.text.includes("let v = 1"))).toBe(
      true
    );
    expect(paired.changes[0].diffLines.some((l) => l.kind === "add" && l.text.includes("let v = 2"))).toBe(
      true
    );
  });

  it("computes session delta counts across added, removed, and modified hunks", () => {
    const prev = makeSession([
      makeHunk({ id: "h1", content_hash: "c1", new_start: 10 }),
      makeHunk({ id: "h2", content_hash: "c2", new_start: 60 }),
    ]);
    const next = makeSession([
      makeHunk({
        id: "h1",
        content_hash: "c1-mod",
        new_start: 10,
        lines: [" fn verify() {", "+    true", " }"],
      }),
      makeHunk({ id: "h3", content_hash: "c3", new_start: 120 }),
    ]);

    const delta = computeSessionDelta(prev, next);
    expect(delta.modifiedHunks).toBe(1);
    expect(delta.addedHunks).toBe(1);
    expect(delta.removedHunks).toBe(1);
    expect(delta.changedFiles).toBe(1);
  });
});
