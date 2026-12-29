import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderCodeContent } from "./diffCodeRender";

describe("renderCodeContent", () => {
  it("renders wavy diagnostic underlines on plain and Shiki-highlighted lines", () => {
    const { container } = render(
      <pre>
        {renderCodeContent(
          "let x = bad_call();",
          [
            { content: "let ", color: "#00f" },
            { content: "x = ", color: "#111" },
            { content: "bad_call", color: "#900" },
            { content: "();", color: "#111" },
          ],
          undefined,
          undefined,
          [
            {
              line: 1,
              startCol: 9,
              endCol: 17,
              severity: "error",
              message: "cannot find function bad_call",
            },
          ]
        )}
      </pre>
    );

    const errSpan = container.querySelector('[data-diag-severity="error"]') as HTMLElement | null;
    expect(errSpan).not.toBeNull();
    expect(errSpan?.textContent).toBe("bad_call");
    expect(errSpan?.className).toContain("decoration-wavy");
    expect(errSpan?.className).toContain("decoration-rose-500");
    expect(errSpan?.getAttribute("title")).toBe("cannot find function bad_call");
  });

  it("preserves wavy diagnostic underlines on modified lines with intraline word-diff highlights", () => {
    const { container } = render(
      <pre>
        {renderCodeContent(
          "let count = new_val + 1;",
          [
            { content: "let count = ", color: "#111" },
            { content: "new_val", color: "#070" },
            { content: " + 1;", color: "#111" },
          ],
          [
            { text: "let count = ", changed: false },
            { text: "new_val", changed: true },
            { text: " + 1;", changed: false },
          ],
          "bg-emerald-200/80",
          [
            {
              line: 1,
              startCol: 13,
              endCol: 20,
              severity: "warning",
              message: "unused variable warning",
            },
          ]
        )}
      </pre>
    );

    const mark = container.querySelector("mark") as HTMLElement | null;
    expect(mark).not.toBeNull();
    expect(mark?.textContent).toBe("new_val");
    expect(mark?.className).toContain("bg-emerald-200/80");
    expect(mark?.className).toContain("decoration-wavy");
    expect(mark?.className).toContain("decoration-amber-500");
    expect(mark?.getAttribute("data-diag-severity")).toBe("warning");
    expect(mark?.getAttribute("title")).toBe("unused variable warning");
  });
});
