import { describe, expect, it, vi } from "vitest";
import { extractTokenAtOffset, resolveCodeTokenAtPoint } from "./codeHitTest";

describe("codeHitTest", () => {
  it("extracts identifier token and 1-based columns", () => {
    const line = "  const result = computeTotal(items, taxRate);";
    const hit = extractTokenAtOffset(line, 20);
    expect(hit).toEqual({
      word: "computeTotal",
      startCol: 18,
      endCol: 30,
      column: 21,
    });
  });

  it("ignores keywords, numbers, punctuation, and single-char tokens", () => {
    expect(extractTokenAtOffset("if (count > 123) {", 1)).toBeNull();
    expect(extractTokenAtOffset("if (count > 123) {", 13)).toBeNull();
    expect(extractTokenAtOffset("const x = foo;", 6)).toBeNull();
    expect(extractTokenAtOffset("const x = foo;", 11)).toEqual({
      word: "foo",
      startCol: 11,
      endCol: 14,
      column: 12,
    });
  });

  it("rejects hover points in empty whitespace outside the token bounding rect", () => {
    const div = document.createElement("div");
    const text = document.createTextNode("let outcome = grade;");
    div.appendChild(text);
    document.body.appendChild(div);

    const origCaret = document.caretRangeFromPoint;
    const origRect = Range.prototype.getBoundingClientRect;
    try {
      document.caretRangeFromPoint = () => {
        const r = document.createRange();
        r.setStart(text, 16);
        r.setEnd(text, 16);
        return r;
      };
      Range.prototype.getBoundingClientRect = vi.fn(() => ({
        left: 100,
        right: 145,
        top: 20,
        bottom: 38,
        width: 45,
        height: 18,
        x: 100,
        y: 20,
        toJSON: () => ({}),
      })) as unknown as typeof Range.prototype.getBoundingClientRect;

      // Empty space far to the right of the token -> ignored!
      expect(resolveCodeTokenAtPoint(div, 320, 28, "let outcome = grade;")).toBeNull();
      // Directly over the token -> resolved!
      expect(resolveCodeTokenAtPoint(div, 120, 28, "let outcome = grade;")).toEqual({
        word: "grade",
        startCol: 15,
        endCol: 20,
        column: 17,
      });
    } finally {
      document.caretRangeFromPoint = origCaret;
      Range.prototype.getBoundingClientRect = origRect;
      div.remove();
    }
  });
});
