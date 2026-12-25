import { describe, expect, it } from "vitest";
import { matchesLocalExclude } from "./startHelpers";
import type { PreviewFileItem } from "../../types/start";

function makeFile(overrides: Partial<PreviewFileItem> = {}): PreviewFileItem {
  return {
    repo_id: "web",
    repo_name: "web",
    rel_path: "src/app/index.ts",
    role: "source",
    noise: "hand_written",
    added: 4,
    removed: 2,
    is_sensitive: false,
    excluded: false,
    ...overrides,
  };
}

describe("matchesLocalExclude", () => {
  it("supports ordered last-match-wins ! negations", () => {
    const known = new Set(["web", "api"]);
    const target = makeFile({ rel_path: "src/foo.ts" });
    const other = makeFile({ rel_path: "src/bar.ts" });

    expect(matchesLocalExclude(target, ["**", "!src/foo.ts"], known)).toBe(false);
    expect(matchesLocalExclude(other, ["**", "!src/foo.ts"], known)).toBe(true);

    expect(matchesLocalExclude(makeFile({ rel_path: "README.md" }), ["*", "!README.md"], known)).toBe(
      false
    );

    expect(
      matchesLocalExclude(
        makeFile({ rel_path: "docs/secret.md", role: "docs" }),
        ["**", "!docs/**", "docs/secret.md"],
        known
      )
    ).toBe(true);
  });

  it("handles repo-scoped negations in either !repo:path or repo:!path form", () => {
    const known = new Set(["web", "api"]);
    const webFile = makeFile({ repo_id: "web", rel_path: "src/a.ts" });
    const apiFile = makeFile({ repo_id: "api", rel_path: "src/a.ts" });

    expect(matchesLocalExclude(webFile, ["**", "!web:src/a.ts"], known)).toBe(false);
    expect(matchesLocalExclude(apiFile, ["**", "!web:src/a.ts"], known)).toBe(true);

    expect(matchesLocalExclude(webFile, ["**", "web:!src/a.ts"], known)).toBe(false);
    expect(matchesLocalExclude(apiFile, ["**", "web:!src/a.ts"], known)).toBe(true);
  });
});
