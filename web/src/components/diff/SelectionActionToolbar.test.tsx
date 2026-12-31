import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SelectionActionToolbar } from "./SelectionActionToolbar";

describe("SelectionActionToolbar", () => {
  it("shows Peek Def and Usages for single identifier and hides Slides", () => {
    const onPeekDef = vi.fn();
    const onFindUsages = vi.fn();
    render(
      <SelectionActionToolbar
        x={10}
        y={20}
        selectedText="validate_scope"
        canIdeNavigate
        onPeekDef={onPeekDef}
        onFindUsages={onFindUsages}
        onExplain={vi.fn()}
        onExplainSlides={vi.fn()}
        onAsk={vi.fn()}
        onNote={vi.fn()}
        onCopy={vi.fn()}
      />
    );

    expect(screen.getByRole("button", { name: "Peek Def" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Usages" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Explain selection" })).toBeInTheDocument();
    expect(screen.queryByTestId("selection-slides-btn")).toBeNull();
    expect(screen.queryByRole("button", { name: "Ask" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Peek Def" }));
    expect(onPeekDef).toHaveBeenCalledTimes(1);
  });

  it("shows Explain and Ask for 1-2 line expressions without Slides", () => {
    render(
      <SelectionActionToolbar
        x={10}
        y={20}
        selectedText="const key = `${a}:${b}`;"
        onExplain={vi.fn()}
        onExplainSlides={vi.fn()}
        onAsk={vi.fn()}
        onNote={vi.fn()}
        onCopy={vi.fn()}
      />
    );

    expect(screen.getByRole("button", { name: "Explain selection" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ask" })).toBeInTheDocument();
    expect(screen.queryByTestId("selection-slides-btn")).toBeNull();
    expect(screen.queryByRole("button", { name: "Peek Def" })).toBeNull();
  });

  it("unlocks Slides for multi-line code blocks (>=3 lines)", () => {
    render(
      <SelectionActionToolbar
        x={10}
        y={20}
        selectedText={"const a = 1;\nconst b = 2;\nreturn a + b;"}
        onExplain={vi.fn()}
        onExplainSlides={vi.fn()}
        onAsk={vi.fn()}
        onNote={vi.fn()}
        onCopy={vi.fn()}
      />
    );

    expect(screen.getByTestId("selection-slides-btn")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ask" })).toBeInTheDocument();
  });

  it("hides all AI actions on sensitive files", () => {
    render(
      <SelectionActionToolbar
        x={10}
        y={20}
        selectedText={"SECRET_KEY=foo\nAPI_TOKEN=bar\nHOST=localhost"}
        isSensitive
        onExplain={vi.fn()}
        onExplainSlides={vi.fn()}
        onAsk={vi.fn()}
        onNote={vi.fn()}
        onCopy={vi.fn()}
      />
    );

    expect(screen.queryByRole("button", { name: "Explain selection" })).toBeNull();
    expect(screen.queryByTestId("selection-slides-btn")).toBeNull();
    expect(screen.queryByRole("button", { name: "Ask" })).toBeNull();
    expect(screen.getByRole("button", { name: "Note" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy selection" })).toBeInTheDocument();
  });
});
