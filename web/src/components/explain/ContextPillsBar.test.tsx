import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { HydratedContextItem } from "../../types/api";
import { ContextPillsBar } from "./ContextPillsBar";

const SAMPLE_PILLS: HydratedContextItem[] = [
  {
    id: "ide:src/auth.rs:10:rotate_token",
    name: "rotate_token",
    kind: "fn",
    file_path: "src/auth.rs",
    start_line: 10,
    end_line: 14,
    source: "ide",
    snippet: "pub fn rotate_token(id: &str) -> bool {\n    true\n}",
    est_tokens: 120,
  },
  {
    id: "ast:src/models.rs:42:normalize_effort",
    name: "normalize_effort",
    kind: "fn",
    file_path: "src/models.rs",
    start_line: 42,
    end_line: 48,
    source: "ast",
    snippet: "pub fn normalize_effort(raw: Option<&str>) -> Option<String> { None }",
    est_tokens: 90,
  },
];

describe("ContextPillsBar", () => {
  it("renders IDE/AST pills, skipped sensitive badge, and inspects snippet on click", () => {
    render(
      <ContextPillsBar
        pills={SAMPLE_PILLS}
        droppedPills={[]}
        skippedSensitive={1}
        budgetTokens={1200}
        usedTokens={210}
        onDropPill={vi.fn()}
        onRestoreAll={vi.fn()}
      />
    );

    expect(screen.getByText("2 symbols")).toBeInTheDocument();
    expect(screen.getByText("1 sensitive skipped")).toBeInTheDocument();
    expect(screen.getByText("~210 / 1,200 tok")).toBeInTheDocument();
    expect(screen.getByText("IDE")).toBeInTheDocument();
    expect(screen.getByText("AST")).toBeInTheDocument();

    fireEvent.click(screen.getByText("rotate_token"));
    expect(screen.getByTestId("context-pill-preview")).toHaveTextContent(
      "src/auth.rs:10 (IDE LSP/PSI)"
    );
    expect(screen.getByTestId("context-pill-preview")).toHaveTextContent(
      "pub fn rotate_token"
    );
  });

  it("drops pills, shows restore row, and triggers 2-hop fetch symbol", () => {
    const onDropPill = vi.fn();
    const onRestoreAll = vi.fn();
    const onFetchSymbol = vi.fn();

    render(
      <ContextPillsBar
        pills={[SAMPLE_PILLS[0]]}
        droppedPills={[SAMPLE_PILLS[1]]}
        budgetTokens={1200}
        usedTokens={120}
        onDropPill={onDropPill}
        onRestoreAll={onRestoreAll}
        onFetchSymbol={onFetchSymbol}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Remove rotate_token" }));
    expect(onDropPill).toHaveBeenCalledWith("ide:src/auth.rs:10:rotate_token");

    fireEvent.click(screen.getByRole("button", { name: "Restore all" }));
    expect(onRestoreAll).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Fetch symbol" }));
    const input = screen.getByRole("textbox", { name: "Fetch external symbol" });
    fireEvent.change(input, { target: { value: "StateStore::get_cached_explain" } });
    fireEvent.click(screen.getByRole("button", { name: "Fetch" }));
    expect(onFetchSymbol).toHaveBeenCalledWith("StateStore::get_cached_explain");
  });

  it("collapses to a single slim header row", () => {
    render(
      <ContextPillsBar
        pills={SAMPLE_PILLS}
        droppedPills={[]}
        defaultExpanded={false}
        onDropPill={vi.fn()}
        onRestoreAll={vi.fn()}
      />
    );

    expect(screen.getByText("2 symbols")).toBeInTheDocument();
    expect(screen.queryByTestId("context-pill-rotate_token")).not.toBeInTheDocument();
  });
});
