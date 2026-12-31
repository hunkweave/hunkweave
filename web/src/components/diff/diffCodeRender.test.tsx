import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderCodeContent } from "./diffCodeRender";

describe("diffCodeRender semantic diagnostic tags", () => {
  it("dims unnecessary/unused ranges and strikes through deprecated ranges", () => {
    const { container } = render(
      <div>
        {renderCodeContent("let unused_var = old_api();", undefined, undefined, undefined, [
          {
            line: 1,
            startCol: 5,
            endCol: 15,
            severity: "info",
            message: "Variable 'unused_var' is never used",
            tags: ["unnecessary"],
          },
          {
            line: 1,
            startCol: 18,
            endCol: 25,
            severity: "warning",
            message: "'old_api' is deprecated",
            tags: ["deprecated"],
          },
        ])}
      </div>
    );

    const unused = container.querySelector('[data-diag-unnecessary="true"]');
    expect(unused).not.toBeNull();
    expect(unused?.textContent).toBe("unused_var");
    expect(unused?.className).toContain("opacity-50");
    expect(unused?.getAttribute("title")).toBe("Variable 'unused_var' is never used");

    const deprecated = container.querySelector('[data-diag-deprecated="true"]');
    expect(deprecated).not.toBeNull();
    expect(deprecated?.textContent).toBe("old_api");
    expect(deprecated?.className).toContain("line-through");
    expect(deprecated?.getAttribute("title")).toBe("'old_api' is deprecated");
  });
});
