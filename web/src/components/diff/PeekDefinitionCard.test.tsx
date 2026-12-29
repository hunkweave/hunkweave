import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PeekDefinitionCard } from "./PeekDefinitionCard";
import type { IdeDefinitionTarget } from "../../types/ideIntel";

vi.mock("../../hooks/useShikiHighlight", () => ({
  useShikiHighlight: () => ({ highlighter: null, lang: "rust", theme: "light", tick: 0 }),
}));

afterEach(() => {
  cleanup();
});

const workTeamLines = [
  "#[epmacros::m_build_db (",
  "    table_name = \"work_team\",",
  ")]",
  "/// Represents a team that owns queued work.",
  "pub struct WorkTeam {",
  "    pub id: i64,",
  "    /// Whether the team can receive new work.",
  "    pub active: bool,",
  "    pub name: String,",
  "    pub region: String,",
  "    pub capacity: u32,",
  "    pub metadata: String,",
  "    pub tags: Vec<String>,",
  "    pub created_at: i64,",
  "    pub updated_at: i64,",
  "    pub deleted_at: Option<i64>,",
  "    pub notes: String,",
  "}",
];

describe("PeekDefinitionCard", () => {
  it("renders a full Rust struct with scroll wrapper, line count, and height toggle", () => {
    const target: IdeDefinitionTarget = {
      repoRelPath: "src/ds_work_team.rs",
      absPath: "/repo/src/ds_work_team.rs",
      line: 5,
      column: 12,
      symbolName: "WorkTeam",
      previewStartLine: 1,
      previewLines: workTeamLines,
      previewTruncated: false,
    };

    render(
      <PeekDefinitionCard
        symbolWord="WorkTeam"
        loading={false}
        targets={[target]}
        onOpenTarget={vi.fn()}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByTestId("peek-line-count")).toHaveTextContent("18 lines");
    const scroll = screen.getByTestId("peek-definition-scroll");
    expect(scroll.className).toContain("max-h-[380px]");
    expect(scroll.className).toContain("overscroll-contain");
    expect(scroll).toHaveTextContent("pub struct WorkTeam");
    expect(scroll).toHaveTextContent("pub deleted_at: Option<i64>");

    const toggle = screen.getByTestId("peek-toggle-height-btn");
    expect(toggle).toHaveTextContent("Expand");
    fireEvent.click(toggle);
    expect(toggle).toHaveTextContent("Compact");
    expect(scroll.className).toContain("max-h-[75vh]");
    expect(screen.queryByTestId("peek-truncated-footer")).toBeNull();
  });

  it("renders the truncation footer outside the scrollable code container", () => {
    const onOpenTarget = vi.fn();
    const target: IdeDefinitionTarget = {
      repoRelPath: "src/big.rs",
      absPath: "/repo/src/big.rs",
      line: 1,
      column: 1,
      symbolName: "Huge",
      previewStartLine: 1,
      previewLines: Array.from({ length: 250 }, (_, i) => `    field_${i}: i64,`),
      previewTruncated: true,
    };

    render(
      <PeekDefinitionCard
        symbolWord="Huge"
        loading={false}
        targets={[target]}
        onOpenTarget={onOpenTarget}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByTestId("peek-line-count")).toHaveTextContent("250+ lines");
    const scroll = screen.getByTestId("peek-definition-scroll");
    const footer = screen.getByTestId("peek-truncated-footer");
    expect(scroll.contains(footer)).toBe(false);
    expect(footer).toHaveTextContent("Showing first 250 lines");

    fireEvent.click(screen.getByRole("button", { name: "Open in IDE for full declaration" }));
    expect(onOpenTarget).toHaveBeenCalledWith(target);
  });
});
