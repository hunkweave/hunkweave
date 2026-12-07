import { describe, expect, it } from "vitest";
import type { HunkEntry } from "../types/api";
import {
  buildCleanReadingModel,
  buildContinuousFileRows,
  buildEditorUri,
  buildFileMinimapModel,
  buildFocusFileList,
  buildRibbonDiffModel,
  buildSplitDiffPairs,
  computeChangedLineIndices,
  computeElasticScrollTop,
  computeIntralinePairs,
  computeRibbonMaxScroll,
  computeRibbonTimelineOffsets,
  detectLanguageFromPath,
  findNextUnreviewedFocusFile,
  findPrevUnreviewedFocusFile,
  foldUnchangedDiffRows,
  isSafeEditorUriTemplate,
  parseHunkLines,
  type DiffLineRow,
  type ElasticScrollAnchor,
} from "./diff";

describe("diff utilities", () => {
  const sampleHunk: HunkEntry = {
    id: "h1",
    content_hash: "hash-1",
    repo_id: "backend",
    file_path: "src/lib.rs",
    old_start: 10,
    old_count: 3,
    new_start: 10,
    new_count: 3,
    header: "@@ -10,3 +10,3 @@",
    context_hint: null,
    added_lines: 1,
    removed_lines: 1,
    is_bulk_placeholder: false,
    lines: [
      " let x = 1;",
      "-let timeout = 5000;",
      "+let timeout = 15000;",
      " println!(\"{timeout}\");",
    ],
  };

  it("parses unified hunk lines, builds split pairs, and computes intraline diffs", () => {
    const rows = parseHunkLines(sampleHunk);
    expect(rows.map((r) => r.kind)).toEqual(["context", "del", "add", "context"]);
    expect(rows[1].oldLine).toBe(11);
    expect(rows[1].newLine).toBeNull();
    expect(rows[2].oldLine).toBeNull();
    expect(rows[2].newLine).toBe(11);

    const pairs = buildSplitDiffPairs(rows);
    expect(pairs).toHaveLength(3);
    expect(pairs[1].left?.text).toBe("let timeout = 5000;");
    expect(pairs[1].right?.text).toBe("let timeout = 15000;");

    const intraline = computeIntralinePairs(rows);
    expect(intraline.get(1)?.some((s) => s.changed && s.text === "5000")).toBe(true);
    expect(intraline.get(2)?.some((s) => s.changed && s.text === "15000")).toBe(true);
  });

  it("detects languages from file paths and sanitizes editor URIs", () => {
    expect(detectLanguageFromPath("crates/core/src/lib.rs")).toBe("rust");
    expect(detectLanguageFromPath("web/src/App.tsx")).toBe("tsx");
    expect(detectLanguageFromPath("Dockerfile")).toBe("dockerfile");

    expect(isSafeEditorUriTemplate("vscode://file/{abs_path}:{line}")).toBe(true);
    expect(isSafeEditorUriTemplate("javascript:alert(1)")).toBe(false);
    expect(buildEditorUri("zed://file{abs_path}:{line}", "/repo", "a/b c.ts", 4)).toBe(
      "zed://file/repo/a/b%20c.ts:4"
    );
  });

  it("builds compact Ribbon model with move detection and Clean reading model", () => {
    const moveHunk: HunkEntry = {
      ...sampleHunk,
      old_start: 1,
      old_count: 6,
      new_start: 1,
      new_count: 6,
      lines: [
        "-fn moved_helper() {",
        "-  return 1;",
        "-}",
        " fn caller() {",
        "+fn moved_helper() {",
        "+  return 1;",
        "+}",
        " }",
      ],
    };

    const rows = parseHunkLines(moveHunk);
    const ribbon = buildRibbonDiffModel(rows);
    expect(ribbon.leftLines).toHaveLength(5);
    expect(ribbon.rightLines).toHaveLength(5);
    expect(ribbon.connectors).toHaveLength(1);
    expect(ribbon.connectors[0].kind).toBe("move");
    expect(ribbon.connectors[0].leftStart).toBe(0);
    expect(ribbon.connectors[0].leftEnd).toBe(3);
    expect(ribbon.connectors[0].rightStart).toBe(1);
    expect(ribbon.connectors[0].rightEnd).toBe(4);

    const clean = buildCleanReadingModel(rows);
    expect(clean[0]).toMatchObject({ kind: "deleted_marker" });
    expect(clean.filter((item) => item.kind === "line")).toHaveLength(5);

    const modRows = parseHunkLines(sampleHunk);
    const cleanMod = buildCleanReadingModel(modRows);
    const modifiedLine = cleanMod.find(
      (item) => item.kind === "line" && item.changeKind === "modified"
    );
    expect(modifiedLine).toBeDefined();
    if (modifiedLine?.kind === "line") {
      expect(modifiedLine.replacedOldLines?.[0].text).toBe("let timeout = 5000;");
    }
  });

  it("computes JetBrains-style elastic scroll sync holding the shorter side until bottom borders match", () => {
    // 100px unchanged -> pure addition on right (left 0px height, right +200px height) -> 100px unchanged
    const anchors: ElasticScrollAnchor[] = [
      { leftStart: 0, leftEnd: 100, rightStart: 0, rightEnd: 100 },
      { leftStart: 100, leftEnd: 100, rightStart: 100, rightEnd: 300 },
      { leftStart: 100, leftEnd: 200, rightStart: 300, rightEnd: 400 },
    ];

    // Before block: 1:1
    expect(computeElasticScrollTop(60, anchors, "rightToLeft")).toBe(60);
    // Inside pure addition on Right [100..300]: Left holds at 100 while Right scrolls!
    expect(computeElasticScrollTop(150, anchors, "rightToLeft")).toBe(100);
    expect(computeElasticScrollTop(290, anchors, "rightToLeft")).toBe(100);
    // Bottom border synced at (right=300, left=100), then resumes 1:1 afterward:
    expect(computeElasticScrollTop(350, anchors, "rightToLeft")).toBe(150);

    // Asymmetric modification: left 40px -> right 140px (extra 100px on right).
    const modAnchors: ElasticScrollAnchor[] = [
      { leftStart: 0, leftEnd: 100, rightStart: 0, rightEnd: 100 },
      { leftStart: 100, leftEnd: 140, rightStart: 100, rightEnd: 240 },
      { leftStart: 140, leftEnd: 240, rightStart: 240, rightEnd: 340 },
    ];
    // For the first 100px of extra height on Right [100..200], Left holds at 100.
    expect(computeElasticScrollTop(180, modAnchors, "rightToLeft")).toBe(100);
    // Last 40px [200..240] scrolls Left [100..140] 1:1 so bottom borders match at (240 <-> 140)!
    expect(computeElasticScrollTop(220, modAnchors, "rightToLeft")).toBe(120);
    expect(computeElasticScrollTop(240, modAnchors, "rightToLeft")).toBe(140);
  });

  it("stitches multiple hunks and full-file context into continuous rows without duplicates", () => {
    const h1: HunkEntry = {
      ...sampleHunk,
      id: "h1",
      old_start: 2,
      old_count: 1,
      new_start: 2,
      new_count: 1,
      lines: ["-b_old", "+b_new"],
    };
    const h2: HunkEntry = {
      ...sampleHunk,
      id: "h2",
      old_start: 4,
      old_count: 1,
      new_start: 4,
      new_count: 1,
      lines: ["-d_old", "+d_new"],
    };

    const rows = buildContinuousFileRows(
      [h2, h1],
      ["a", "b_old", "c", "d_old", "e"],
      ["a", "b_new", "c", "d_new", "e"]
    );
    expect(rows.map((r) => `${r.kind}:${r.text}`)).toEqual([
      "context:a",
      "del:b_old",
      "add:b_new",
      "context:c",
      "del:d_old",
      "add:d_new",
      "context:e",
    ]);
  });

  it("computes single-timeline leftY/rightY offsets with shorter-side hold and bottom-border sync", () => {
    // 100px unchanged -> 40px vs 200px modify -> 100px unchanged (total timeline = 400px)
    const segs: ElasticScrollAnchor[] = [
      { leftStart: 0, leftEnd: 100, rightStart: 0, rightEnd: 100 },
      { leftStart: 100, leftEnd: 140, rightStart: 100, rightEnd: 300 },
      { leftStart: 140, leftEnd: 240, rightStart: 300, rightEnd: 400 },
    ];
    // Before asymmetric block: 1:1
    expect(computeRibbonTimelineOffsets(60, segs)).toEqual({ leftY: 60, rightY: 60, totalHeight: 400 });
    // First 160px inside asymmetric block: shorter Left holds at 100 while Right scrolls!
    expect(computeRibbonTimelineOffsets(200, segs)).toEqual({ leftY: 100, rightY: 200, totalHeight: 400 });
    // Remaining 40px of asymmetric block: both scroll 1:1 until bottom borders match at (140, 300)!
    expect(computeRibbonTimelineOffsets(280, segs)).toEqual({ leftY: 120, rightY: 280, totalHeight: 400 });
    expect(computeRibbonTimelineOffsets(300, segs)).toEqual({ leftY: 140, rightY: 300, totalHeight: 400 });
    // Resumes 1:1 together afterward:
    expect(computeRibbonTimelineOffsets(350, segs)).toEqual({ leftY: 190, rightY: 350, totalHeight: 400 });

    // Pure deletion on Left (Left 150px taller than Right) holds shorter Right at bottom of segment until synced:
    const delSegs: ElasticScrollAnchor[] = [
      { leftStart: 0, leftEnd: 100, rightStart: 0, rightEnd: 100 },
      { leftStart: 100, leftEnd: 250, rightStart: 100, rightEnd: 100 },
      { leftStart: 250, leftEnd: 350, rightStart: 100, rightEnd: 200 },
    ];
    expect(computeRibbonTimelineOffsets(180, delSegs)).toEqual({ leftY: 180, rightY: 100, totalHeight: 350 });
    expect(computeRibbonTimelineOffsets(300, delSegs)).toEqual({ leftY: 300, rightY: 150, totalHeight: 350 });
    expect(computeRibbonMaxScroll(100, 150, delSegs)).toBe(300);
  });

  it("matches unchanged lines via LCS so inserted lines do not falsely mark shifted lines changed", () => {
    const headLines = ["line 1", "line 2", "line 3", "committed only"];
    const resultLines = ["inserted line", "line 1", "line 2", "line 3", "working only"];

    const changed = computeChangedLineIndices(headLines, resultLines);
    expect(Array.from(changed)).toEqual([3]);
  });

  it("folds long unchanged context runs in Ribbon mode and restores them when expanded", () => {
    const mkCtx = (n: number): DiffLineRow => ({
      kind: "context",
      oldLine: n,
      newLine: n,
      text: `line ${n}`,
      raw: ` line ${n}`,
    });
    const rows: DiffLineRow[] = [
      ...Array.from({ length: 10 }, (_, idx) => mkCtx(idx + 1)),
      { kind: "add", oldLine: null, newLine: 11, text: "added()", raw: "+added()" },
      ...Array.from({ length: 10 }, (_, idx) => mkCtx(idx + 12)),
    ];

    const collapsed = foldUnchangedDiffRows(rows, new Set());
    expect(collapsed.foldsBeforeRow.size).toBe(2);
    const foldIds = Array.from(collapsed.foldsBeforeRow.values()).map((f) => f.id);
    expect(foldIds[0]).toBe("fold-1");
    expect(collapsed.foldsBeforeRow.get(0)?.hiddenCount).toBe(7);

    const expandedFirst = foldUnchangedDiffRows(rows, new Set([foldIds[0]]));
    expect(expandedFirst.foldsBeforeRow.size).toBe(1);
    expect(expandedFirst.visibleRows.length).toBeGreaterThan(collapsed.visibleRows.length);
  });

  it("builds normalized ruler segments and miniature code lines for the file minimap", () => {
    const addHunk: HunkEntry = {
      ...sampleHunk,
      id: "h-add",
      old_start: 20,
      old_count: 1,
      new_start: 20,
      new_count: 3,
      lines: ["   fn helper() {", "+    do_work();", "+    return 1;"],
    };
    const model = buildFileMinimapModel([sampleHunk, addHunk], 40);
    expect(model.totalLines).toBe(40);
    expect(model.segments).toHaveLength(2);
    expect(model.segments[0]).toMatchObject({ hunkId: "h1", kind: "modify" });
    expect(model.segments[1]).toMatchObject({ hunkId: "h-add", kind: "add" });
    expect(model.segments[0].topPct).toBeGreaterThanOrEqual(0);
    expect(model.segments[1].topPct).toBeGreaterThan(model.segments[0].topPct);
    expect(model.codeLines.some((l) => l.kind === "modify")).toBe(true);
    expect(model.codeLines.some((l) => l.kind === "add")).toBe(true);
  });

  it("builds flat focus file list across chapters and navigates unreviewed-only vs all", () => {
    const f1 = {
      repo_id: "backend",
      rel_path: "src/a.rs",
      old_path: null,
      status: "modified" as const,
      role: "source" as const,
      noise: "hand_written" as const,
      is_sensitive: false,
      is_binary: false,
      added_lines: 1,
      removed_lines: 0,
      bulk_summary: null,
      hunks: [{ ...sampleHunk, id: "h1", content_hash: "c1", file_path: "src/a.rs" }],
    };
    const f2 = {
      ...f1,
      rel_path: "src/b.rs",
      hunks: [{ ...sampleHunk, id: "h2", content_hash: "c2", file_path: "src/b.rs" }],
    };
    const f3 = {
      ...f1,
      rel_path: "src/c.rs",
      hunks: [{ ...sampleHunk, id: "h3", content_hash: "c3", file_path: "src/c.rs" }],
    };
    const hunksById = new Map([
      ["h1", { hunk: f1.hunks[0], file: f1 }],
      ["h2", { hunk: f2.hunks[0], file: f2 }],
      ["h3", { hunk: f3.hunks[0], file: f3 }],
    ]);
    const chapters = [
      {
        id: "ch1",
        order: 1,
        title: "One",
        risk: "low" as const,
        kind: "feature" as const,
        summary: "",
        key_decisions: [],
        hunk_ids: ["h1", "h2"],
        spec_refs: [],
      },
      {
        id: "ch2",
        order: 2,
        title: "Two",
        risk: "low" as const,
        kind: "feature" as const,
        summary: "",
        key_decisions: [],
        hunk_ids: ["h3"],
        spec_refs: [],
      },
    ];

    const list = buildFocusFileList(chapters, hunksById, "review");
    expect(list.map((i) => i.file.rel_path)).toEqual(["src/a.rs", "src/b.rs", "src/c.rs"]);
    // With b.rs reviewed, unreviewed-only skips from a.rs directly to c.rs (and back to a.rs).
    const reviewed = new Set(["c2"]);
    expect(findNextUnreviewedFocusFile(list, 0, reviewed)?.file.rel_path).toBe("src/c.rs");
    expect(findPrevUnreviewedFocusFile(list, 2, reviewed)?.file.rel_path).toBe("src/a.rs");
  });
});
