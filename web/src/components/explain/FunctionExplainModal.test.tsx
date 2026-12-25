import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildFunctionExplainPrompt, parseFunctionExplainResponse } from "../../lib/functionExplain";
import { CodeBreakdownView } from "./CodeBreakdownView";
import { FunctionExplainModal } from "./FunctionExplainModal";

afterEach(() => {
  cleanup();
});

const baseRequest = {
  repoId: "backend",
  filePath: "src/grader.rs",
  symbolName: "grade_typing",
  startLine: 10,
  endLine: 13,
  code: [
    "pub fn grade_typing(expected: &str) -> f64 {",
    "    if expected.is_empty() { return 0.0; }",
    "    1.0",
    "}",
  ].join("\n"),
};

const structuredJson = JSON.stringify({
  purpose: "Scores typed text safely.",
  inputs: [{ name: "expected", type: "&str", description: "Target text" }],
  rules: ["Empty input returns 0.0", "Non-empty returns 1.0"],
  output: "f64",
  sideEffects: "Pure · No I/O",
  examples: [
    { label: "Happy Path", input: '"abc"', output: "1.0", note: "Exact match" },
    { label: "Edge Case", input: '""', output: "0.0", note: "Guarded empty" },
  ],
  slides: [
    {
      title: "Guard empty input",
      startLine: 11,
      endLine: 11,
      narration: "Returns 0.0 immediately when expected is empty.",
      state: [{ name: "expected", value: '""' }],
    },
    {
      title: "Return default score",
      startLine: 12,
      endLine: 12,
      narration: "Returns 1.0 for non-empty input.",
      state: [{ name: "score", value: "1.0" }],
    },
  ],
});

describe("FunctionExplainModal (Style 3 Combined Adaptive)", () => {
  it("renders Black Box by default, switches worked examples, and advances interactive Slides", () => {
    const onOpenInDock = vi.fn();
    render(
      <FunctionExplainModal
        open
        request={baseRequest}
        loading={false}
        streamingText=""
        rawText={structuredJson}
        error={null}
        onOpenInDock={onOpenInDock}
        onClose={vi.fn()}
      />
    );

    const bb = screen.getByTestId("function-explain-blackbox");
    expect(bb).toHaveTextContent("Scores typed text safely.");
    expect(bb).toHaveTextContent("Exact match");

    fireEvent.click(screen.getByRole("button", { name: "Edge Case" }));
    expect(bb).toHaveTextContent("Guarded empty");

    fireEvent.click(screen.getByRole("tab", { name: /Step-by-Step Slides \(2\)/ }));
    const slides = screen.getByTestId("function-explain-slides");
    expect(slides).toHaveTextContent("Slide 1 of 2");
    expect(slides).toHaveTextContent("Guard empty input");
    expect(slides.querySelector('[data-slide-line="11"]')).toHaveAttribute("data-highlighted", "true");

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(slides).toHaveTextContent("Slide 2 of 2");
    expect(slides).toHaveTextContent("Return default score");
    expect(slides.querySelector('[data-slide-line="12"]')).toHaveAttribute("data-highlighted", "true");

    fireEvent.click(screen.getByRole("button", { name: "Open in AI Dock" }));
    expect(onOpenInDock).toHaveBeenCalledTimes(1);
  });

  it("falls back to Markdown prose when model returns non-JSON", () => {
    render(
      <FunctionExplainModal
        open
        request={baseRequest}
        loading={false}
        streamingText=""
        rawText="This function returns **1.0** for non-empty input."
        error={null}
        onClose={vi.fn()}
      />
    );
    expect(screen.getByTestId("function-explain-markdown")).toHaveTextContent(
      "This function returns 1.0 for non-empty input."
    );
  });

  it("builds adaptive selection prompt with follow-up and renders compact declarative breakdown", () => {
    const prompt = buildFunctionExplainPrompt({
      repoId: "backend",
      filePath: "src/config.rs",
      symbolName: "",
      startLine: 1,
      endLine: 4,
      code: "pub struct Config {\n  pub port: u16,\n}",
      kind: "selection",
      followUp: "Highlight defaults",
    });
    expect(prompt).toContain("Explain the selected code in `src/config.rs` (lines 1-4).");
    expect(prompt).toContain("For declarative snippets");
    expect(prompt).toContain("Follow-up request to apply: Highlight defaults.");

    const declarativeJson = JSON.stringify({
      purpose: "Holds server listener configuration.",
      inputs: [],
      rules: ["port must be non-zero"],
      output: "",
      sideEffects: "",
      examples: [],
      slides: [
        {
          title: "Config fields",
          startLine: 1,
          endLine: 3,
          narration: "Declares the listening port.",
          state: [],
        },
      ],
    });
    const parsed = parseFunctionExplainResponse(declarativeJson);
    expect(parsed).not.toBeNull();

    render(
      <CodeBreakdownView
        data={parsed}
        rawText={declarativeJson}
        code={"pub struct Config {\n  pub port: u16,\n}"}
        startLine={1}
        filePath="src/config.rs"
        subjectKind="selection"
        compact
        showInlineTabs
      />
    );

    const bb = screen.getByTestId("function-explain-blackbox");
    expect(bb).toHaveTextContent("Holds server listener configuration.");
    expect(bb).not.toHaveTextContent("Inputs / Context");
    expect(bb).not.toHaveTextContent("Output & Effects");
    expect(bb).toHaveTextContent("Core Rules");

    fireEvent.click(screen.getByRole("tab", { name: /Step-by-Step Slides \(1\)/ }));
    const slides = screen.getByTestId("function-explain-slides");
    expect(slides).toHaveTextContent("Config fields");
    expect(slides).not.toHaveTextContent("Live State Snapshot");
  });
});
