import { describe, expect, it } from "vitest";
import {
  computeBlockFoldRanges,
  computeHiddenLines,
  computeHiddenRowIndices,
  countFoldedVisibleLines,
  filterVisibleFoldRanges,
  indexFoldRangesByStart,
  mergeFoldRanges,
} from "./folding";
import type { DiffLineRow } from "./diff";
import type { FoldRange } from "../types/ideIntel";

const sample: FoldRange[] = [
  { start_line: 1, end_line: 10, kind: "function", label: "fn run()" },
  { start_line: 3, end_line: 7, kind: "control", label: "for x in xs" },
  { start_line: 4, end_line: 6, kind: "control", label: "if x > 0" },
  { start_line: 20, end_line: 20, kind: "block", label: "invalid single line" },
];

describe("folding helpers", () => {
  it("indexes only multi-line fold ranges", () => {
    const idx = indexFoldRangesByStart(sample);
    expect(idx.size).toBe(3);
    expect(idx.get(1)?.kind).toBe("function");
    expect(idx.has(20)).toBe(false);
  });

  it("hides interior lines of collapsed blocks while preserving header lines", () => {
    const hidden = computeHiddenLines(sample, new Set([3]));
    expect(hidden.has(3)).toBe(false);
    expect(hidden.has(4)).toBe(true);
    expect(hidden.has(5)).toBe(true);
    expect(hidden.has(6)).toBe(true);
    expect(hidden.has(7)).toBe(true);
    expect(hidden.has(8)).toBe(false);
  });

  it("filters fold ranges to blocks with at least one visible interior line", () => {
    const visible = new Set([1, 2, 3, 4, 5]);
    const filtered = filterVisibleFoldRanges(sample, visible);
    expect([...filtered.keys()]).toEqual([1, 3, 4]);
    expect(countFoldedVisibleLines(sample[1], visible)).toBe(2);

    const onlyHeader = new Set([4]);
    expect(filterVisibleFoldRanges(sample, onlyHeader).size).toBe(0);
  });

  it("detects brace and multi-line signature folds plus Python indent folds", () => {
    const rustLines = [
      { lineNo: 1, text: "pub fn grade(" },
      { lineNo: 2, text: "    input: &str," },
      { lineNo: 3, text: ") -> f64 {" },
      { lineNo: 4, text: "    for ch in input.chars() {" },
      { lineNo: 5, text: "        if ch == 'a' {" },
      { lineNo: 6, text: "            return 1.0;" },
      { lineNo: 7, text: "        }" },
      { lineNo: 8, text: "    }" },
      { lineNo: 9, text: "    0.0" },
      { lineNo: 10, text: "}" },
    ];
    const rustFolds = computeBlockFoldRanges(rustLines);
    expect(rustFolds.find((f) => f.start_line === 1)).toMatchObject({
      start_line: 1,
      end_line: 10,
      kind: "function",
    });
    expect(rustFolds.find((f) => f.start_line === 4)).toMatchObject({
      start_line: 4,
      end_line: 8,
      kind: "control",
    });
    expect(rustFolds.find((f) => f.start_line === 5)).toMatchObject({
      start_line: 5,
      end_line: 7,
      kind: "control",
    });

    const pyLines = [
      { lineNo: 1, text: "def score(xs):" },
      { lineNo: 2, text: "    if xs:" },
      { lineNo: 3, text: "        return 1" },
      { lineNo: 4, text: "    return 0" },
      { lineNo: 5, text: "other = 2" },
    ];
    const pyFolds = computeBlockFoldRanges(pyLines);
    expect(pyFolds.find((f) => f.start_line === 1)?.end_line).toBe(4);
    expect(pyFolds.find((f) => f.start_line === 2)?.end_line).toBe(3);

    const merged = mergeFoldRanges(
      [{ start_line: 1, end_line: 5, kind: "function", label: "short" }],
      [{ start_line: 1, end_line: 10, kind: "function", label: "wide" }]
    );
    expect(merged[0].end_line).toBe(10);
  });

  it("hides deleted rows inside collapsed blocks without hiding lines outside", () => {
    const rows: DiffLineRow[] = [
      { kind: "context", oldLine: 1, newLine: 1, text: "fn run() {", raw: " fn run() {" },
      { kind: "del", oldLine: 2, newLine: null, text: "    old_stmt();", raw: "-    old_stmt();" },
      { kind: "add", oldLine: null, newLine: 2, text: "    new_stmt();", raw: "+    new_stmt();" },
      { kind: "context", oldLine: 3, newLine: 3, text: "}", raw: " }" },
      { kind: "del", oldLine: 4, newLine: null, text: "outside_del();", raw: "-outside_del();" },
    ];
    const hidden = computeHiddenRowIndices(
      rows,
      [{ start_line: 1, end_line: 3, kind: "function" }],
      new Set([1])
    );
    expect(hidden.has(0)).toBe(false);
    expect(hidden.has(1)).toBe(true);
    expect(hidden.has(2)).toBe(true);
    expect(hidden.has(3)).toBe(true);
    expect(hidden.has(4)).toBe(false);
  });
});
