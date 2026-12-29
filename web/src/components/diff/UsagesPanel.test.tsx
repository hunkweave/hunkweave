import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AUTO_DOCK_THRESHOLD, UsagesPanel, type UsageMatchItem } from "./UsagesPanel";

const SAMPLE_MATCHES: UsageMatchItem[] = [
  {
    id: "m1",
    repoId: "r1",
    filePath: "src/auth.rs",
    absPath: "/repo/src/auth.rs",
    line: 12,
    column: 5,
    kind: "Call",
    inDiff: true,
    hunkId: "h1",
    snippet: "verify_token(tok);",
    previewLines: [
      { line: 11, text: "fn login() {" },
      { line: 12, text: "    verify_token(tok);" },
      { line: 13, text: "}" },
    ],
  },
  {
    id: "m2",
    repoId: "r1",
    filePath: "src/routes.rs",
    absPath: "/repo/src/routes.rs",
    line: 44,
    column: 9,
    kind: "Ref",
    inDiff: false,
    hunkId: null,
    snippet: "let ok = verify_token(raw);",
    previewLines: [{ line: 44, text: "let ok = verify_token(raw);" }],
  },
  {
    id: "m3",
    repoId: "r1",
    filePath: "src/auth_test.rs",
    absPath: "/repo/src/auth_test.rs",
    line: 90,
    column: 5,
    kind: "Test",
    inDiff: false,
    hunkId: null,
    snippet: "assert!(verify_token(\"ok\"));",
    previewLines: [{ line: 90, text: "assert!(verify_token(\"ok\"));" }],
  },
];

describe("UsagesPanel", () => {
  it("keeps AUTO_DOCK_THRESHOLD set to 10", () => {
    expect(AUTO_DOCK_THRESHOLD).toBe(10);
  });

  it("groups matches by file, highlights symbol, and triggers Jump to diff vs Open in IDE", () => {
    const onJumpToDiff = vi.fn();
    const onOpenTarget = vi.fn();
    const onSelectMatch = vi.fn();
    const onPlacementChange = vi.fn();
    const onFilterChange = vi.fn();
    const onSearchChange = vi.fn();

    render(
      <UsagesPanel
        symbol="verify_token"
        source="ide"
        placement="inline"
        loading={false}
        error={null}
        matches={SAMPLE_MATCHES}
        filter="all"
        search=""
        selectedId="m1"
        onFilterChange={onFilterChange}
        onSearchChange={onSearchChange}
        onSelectMatch={onSelectMatch}
        onPlacementChange={onPlacementChange}
        onJumpToDiff={onJumpToDiff}
        onOpenTarget={onOpenTarget}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByTestId("blast-radius-panel")).toBeInTheDocument();
    expect(screen.getByText("IDE semantic")).toBeInTheDocument();
    expect(screen.getByText("auth.rs")).toBeInTheDocument();
    expect(screen.getByText("routes.rs")).toBeInTheDocument();

    // Symbol token highlighted in preview
    expect(screen.getByText("verify_token", { selector: "mark" })).toBeInTheDocument();

    // Jump to diff + Open in IDE
    fireEvent.click(screen.getByRole("button", { name: "Jump to diff" }));
    expect(onJumpToDiff).toHaveBeenCalledWith("h1");
    fireEvent.click(screen.getByRole("button", { name: "Open in IDE" }));
    expect(onOpenTarget).toHaveBeenCalledWith({
      repoRelPath: "src/auth.rs",
      absPath: "/repo/src/auth.rs",
      line: 12,
      column: 5,
    });

    // Filters and search
    fireEvent.click(screen.getByRole("button", { name: /Outside/i }));
    expect(onFilterChange).toHaveBeenCalledWith("outside");
    fireEvent.change(screen.getByRole("searchbox", { name: /Filter usages/i }), {
      target: { value: "routes" },
    });
    expect(onSearchChange).toHaveBeenCalledWith("routes");

    // Placement buttons
    fireEvent.click(screen.getByRole("button", { name: "Dock usages right" }));
    expect(onPlacementChange).toHaveBeenCalledWith("right");
    fireEvent.click(screen.getByRole("button", { name: "Dock usages bottom" }));
    expect(onPlacementChange).toHaveBeenCalledWith("bottom");
  });

  it("filters rendered matches strictly by In Diff / Outside and search query", () => {
    const { rerender } = render(
      <UsagesPanel
        symbol="verify_token"
        source="ast"
        placement="bottom"
        loading={false}
        error={null}
        matches={SAMPLE_MATCHES}
        filter="in_diff"
        search=""
        selectedId="m1"
        onFilterChange={vi.fn()}
        onSearchChange={vi.fn()}
        onSelectMatch={vi.fn()}
        onPlacementChange={vi.fn()}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByText("auth.rs")).toBeInTheDocument();
    expect(screen.queryByText("routes.rs")).not.toBeInTheDocument();

    rerender(
      <UsagesPanel
        symbol="verify_token"
        source="ast"
        placement="right"
        loading={false}
        error={null}
        matches={SAMPLE_MATCHES}
        filter="outside"
        search="routes"
        selectedId="m2"
        onFilterChange={vi.fn()}
        onSearchChange={vi.fn()}
        onSelectMatch={vi.fn()}
        onPlacementChange={vi.fn()}
        onClose={vi.fn()}
      />
    );

    expect(screen.queryByText("auth.rs")).not.toBeInTheDocument();
    expect(screen.getByText("routes.rs")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Inline" })).toBeInTheDocument();
  });
});
