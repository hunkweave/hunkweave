import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodeIntelPopover } from "./CodeIntelPopover";
import type { SymbolReviewContext } from "../../lib/symbolReviewContext";

afterEach(() => {
  cleanup();
});

const baseReviewContext: SymbolReviewContext = {
  status: "modified",
  hunkId: "h-42",
  filePath: "src/entities.rs",
  line: 14,
  chapterOrder: 1,
  chapterTitle: "Core types",
  signatureDiff: {
    before: "pub fn grade(a: &str) -> f64",
    after: "pub fn grade(a: &str, strict: bool) -> GradeResult",
  },
  openNotesCount: 2,
  keyDecisionTitle: "FSRS aggregation",
};

function renderPopover(overrides: Partial<Parameters<typeof CodeIntelPopover>[0]> = {}) {
  return render(
    <CodeIntelPopover
      x={120}
      y={120}
      symbolWord="grade"
      loading={false}
      hover={{ signature: "pub fn grade(a: &str, strict: bool) -> GradeResult" }}
      diagnostics={[]}
      canIdeNavigate
      onPeekDef={vi.fn()}
      onGoToDef={vi.fn()}
      onFindUsages={vi.fn()}
      onExplain={vi.fn()}
      onClose={vi.fn()}
      {...overrides}
    />
  );
}

describe("CodeIntelPopover (HOV-1..HOV-5)", () => {
  it("renders review status pill, signature mini-diff, and connected review context strip", () => {
    const onJumpToReviewHunk = vi.fn();
    const onClose = vi.fn();
    renderPopover({
      reviewContext: baseReviewContext,
      onJumpToReviewHunk,
      onClose,
    });

    const pill = screen.getByTestId("hover-review-status-pill");
    expect(pill).toHaveTextContent("Modified · Ch 1");
    fireEvent.click(pill);
    expect(onJumpToReviewHunk).toHaveBeenCalledWith("h-42");
    expect(onClose).toHaveBeenCalledTimes(1);

    const sigDiff = screen.getByTestId("hover-signature-diff");
    expect(sigDiff).toHaveTextContent("pub fn grade(a: &str) -> f64");
    expect(sigDiff).toHaveTextContent("pub fn grade(a: &str, strict: bool) -> GradeResult");

    const ctxStrip = screen.getByTestId("hover-review-context");
    expect(ctxStrip).toHaveTextContent("2 open notes in entities.rs");
    expect(ctxStrip).toHaveTextContent("Key decision: FSRS aggregation");
    fireEvent.click(ctxStrip);
    expect(onJumpToReviewHunk).toHaveBeenCalledTimes(2);
  });

  it("pins the card and prevents outside click, scroll, and Escape dismissal until unpinned or closed via X", () => {
    const onClose = vi.fn();
    const onTogglePin = vi.fn();
    renderPopover({ pinned: true, onTogglePin, onClose });

    expect(screen.getByTestId("code-intel-popover")).toHaveAttribute("data-pinned", "true");
    fireEvent.click(screen.getByTestId("hover-pin-btn"));
    expect(onTogglePin).toHaveBeenCalledTimes(1);

    fireEvent.mouseDown(document.body);
    fireEvent.scroll(window);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Close symbol popover" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not auto-fire micro-explain and streams answer on explicit click with Open in Dock handoff", async () => {
    const onExplain = vi.fn();
    const onMicroExplain = vi.fn(async ({ onDelta }: { onDelta: (d: string) => void; signal: AbortSignal }) => {
      onDelta("Called here ");
      onDelta("to normalize tokens.");
      return "Called here to normalize tokens.";
    });

    renderPopover({ onMicroExplain, onExplain });
    expect(onMicroExplain).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("hover-why-here-btn"));
    expect(onMicroExplain).toHaveBeenCalledTimes(1);

    const panel = await screen.findByTestId("hover-micro-explain");
    await waitFor(() => expect(panel).toHaveTextContent("Called here to normalize tokens."));

    fireEvent.click(screen.getByRole("button", { name: "Open in Dock" }));
    expect(onExplain).toHaveBeenCalledTimes(1);
  });
});
