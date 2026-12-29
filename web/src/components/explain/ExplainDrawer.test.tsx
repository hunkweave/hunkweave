import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn(async () => ({
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>mock-diagram</text></svg>',
    })),
  },
}));

import { ExplainDrawer } from "./ExplainDrawer";
import type { ExplainPayload } from "../../types/api";
import { resetIdeBridgeForTests } from "../../lib/ideBridge";

describe("ExplainDrawer security and resize invariants", () => {
  const baseSelection = {
    repoId: "app",
    filePath: "src/auth.rs",
    contentHash: "hash-1",
    startLine: 10,
    endLine: 25,
    selectedText: "fn check_token(t: &str) -> bool { true }",
    chapterSummary: "Token verification",
    symbolName: "check_token",
  };

  it("renders sanitized_html strictly inside sandbox='allow-scripts' and referrerPolicy='no-referrer' without dangerous tokens", () => {
    const payload: ExplainPayload = {
      format: "interactive_html",
      markdown: null,
      mermaid: null,
      sanitized_html:
        '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"></head><body><div id="widget">Interactive trace</div></body></html>',
      cached: false,
    };

    render(
      <ExplainDrawer
        open={true}
        selection={baseSelection}
        mode="interactive_html"
        loading={false}
        error={null}
        payload={payload}
        onModeChange={vi.fn()}
        onClose={vi.fn()}
      />
    );

    const iframe = screen.getByTitle("Explain Selection Interactive Widget") as HTMLIFrameElement;
    expect(iframe).toBeInTheDocument();

    const sandbox = iframe.getAttribute("sandbox") ?? "";
    expect(sandbox).toBe("allow-scripts");
    expect(sandbox).not.toContain("allow-same-origin");
    expect(sandbox).not.toContain("allow-forms");
    expect(sandbox).not.toContain("allow-popups");
    expect(sandbox).not.toContain("allow-top-navigation");

    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe.getAttribute("srcdoc")).toContain("Interactive trace");
  });

  it("prefers src={payload.widget_url} without srcdoc when widget_url is provided", () => {
    const payload: ExplainPayload = {
      format: "interactive_html",
      markdown: null,
      mermaid: null,
      sanitized_html: "<div>Fallback</div>",
      widget_url: "/api/r/rv-123/explain/widget/wid-abc",
      cached: false,
    };

    render(
      <ExplainDrawer
        open={true}
        selection={baseSelection}
        mode="interactive_html"
        loading={false}
        error={null}
        payload={payload}
        onModeChange={vi.fn()}
        onClose={vi.fn()}
      />
    );

    const iframe = screen.getByTitle("Explain Selection Interactive Widget") as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe.getAttribute("src")).toBe("/api/r/rv-123/explain/widget/wid-abc");
    expect(iframe.hasAttribute("srcdoc")).toBe(false);
  });

  it("ignores postMessage resize events from foreign sources and clamps valid heights to 120..1200", () => {
    const payload: ExplainPayload = {
      format: "interactive_html",
      markdown: null,
      mermaid: null,
      sanitized_html: "<div>Widget</div>",
      cached: true,
    };

    render(
      <ExplainDrawer
        open={true}
        selection={baseSelection}
        mode="interactive_html"
        loading={false}
        error={null}
        payload={payload}
        onModeChange={vi.fn()}
        onClose={vi.fn()}
      />
    );

    const iframe = screen.getByTitle("Explain Selection Interactive Widget") as HTMLIFrameElement;
    const fakeIframeWindow = {} as Window;
    Object.defineProperty(iframe, "contentWindow", {
      value: fakeIframeWindow,
      configurable: true,
    });

    const initialHeight = iframe.style.height;

    // Foreign source: window itself
    fireEvent(
      window,
      new MessageEvent("message", {
        data: { type: "hunkweave-explain-resize", height: 500 },
        source: window,
      })
    );
    expect(iframe.style.height).toBe(initialHeight);

    // Foreign source: null
    fireEvent(
      window,
      new MessageEvent("message", {
        data: { type: "hunkweave-explain-resize", height: 600 },
        source: null,
      })
    );
    expect(iframe.style.height).toBe(initialHeight);

    // Valid source, invalid height (NaN / negative / non-number)
    fireEvent(
      window,
      new MessageEvent("message", {
        data: { type: "hunkweave-explain-resize", height: Number.NaN },
        source: fakeIframeWindow,
      })
    );
    expect(iframe.style.height).toBe(initialHeight);

    // Valid source, below min (clamped to 120)
    fireEvent(
      window,
      new MessageEvent("message", {
        data: { type: "hunkweave-explain-resize", height: 24 },
        source: fakeIframeWindow,
      })
    );
    expect(iframe.style.height).toBe("120px");

    // Valid source, above max (clamped to 1200)
    fireEvent(
      window,
      new MessageEvent("message", {
        data: { type: "hunkweave-explain-resize", height: 4000 },
        source: fakeIframeWindow,
      })
    );
    expect(iframe.style.height).toBe("1200px");

    // Valid source, in-range height
    fireEvent(
      window,
      new MessageEvent("message", {
        data: { type: "hunkweave-explain-resize", height: 420 },
        source: fakeIframeWindow,
      })
    );
    expect(iframe.style.height).toBe("420px");
  });

  it("renders mode tabs, changes mode without running, and invokes onRunExplain on Generate click", () => {
    const onModeChange = vi.fn();
    const onRunExplain = vi.fn();
    const { rerender } = render(
      <ExplainDrawer
        open={true}
        selection={baseSelection}
        mode="auto"
        loading={false}
        error={null}
        payload={null}
        onModeChange={onModeChange}
        onRunExplain={onRunExplain}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByRole("button", { name: "Auto" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Worked Example" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Diagram" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Interactive HTML" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "IDE Hover" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Diagram" }));
    expect(onModeChange).toHaveBeenCalledWith("diagram");
    expect(onRunExplain).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Generate explanation" }));
    expect(onRunExplain).toHaveBeenCalledWith("auto");

    rerender(
      <ExplainDrawer
        open={true}
        selection={baseSelection}
        mode="diagram"
        loading={false}
        error={null}
        payload={{
          format: "example",
          markdown: "Step 1: token verified",
          mermaid: null,
          sanitized_html: null,
          cached: false,
        }}
        onModeChange={onModeChange}
        onRunExplain={onRunExplain}
        onClose={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Explain with Diagram" }));
    expect(onRunExplain).toHaveBeenCalledWith("diagram");
  });

  it("offers native IDE code actions for the reviewed selection", () => {
    const postMessage = vi.fn();
    window.acquireVsCodeApi = () => ({ postMessage });
    resetIdeBridgeForTests();

    render(
      <ExplainDrawer
        open={true}
        selection={baseSelection}
        repoRoot="/workspace"
        mode="auto"
        loading={false}
        error={null}
        payload={null}
        onModeChange={vi.fn()}
        onClose={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "IDE Hover" }));
    expect(postMessage).toHaveBeenLastCalledWith({
      type: "code-action",
      repoRoot: "/workspace",
      relPath: "src/auth.rs",
      line: 10,
      action: "hover",
      symbolName: "check_token",
    });

    fireEvent.click(screen.getByRole("button", { name: "Go to Definition" }));
    expect(postMessage).toHaveBeenLastCalledWith({
      type: "code-action",
      repoRoot: "/workspace",
      relPath: "src/auth.rs",
      line: 10,
      action: "definition",
      symbolName: "check_token",
    });

    delete window.acquireVsCodeApi;
    resetIdeBridgeForTests();
  });

  it("renders Mermaid SVG strictly inside a zero-capability sandbox='' iframe", async () => {
    render(
      <ExplainDrawer
        open={true}
        selection={baseSelection}
        mode="diagram"
        loading={false}
        error={null}
        payload={{
          format: "diagram",
          markdown: null,
          mermaid: "flowchart LR\n  A --> B",
          sanitized_html: null,
          cached: false,
        }}
        onModeChange={vi.fn()}
        onRunExplain={vi.fn()}
        onClose={vi.fn()}
      />
    );

    const iframe = (await screen.findByTitle(
      "Explain Selection Mermaid Diagram"
    )) as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe.getAttribute("srcdoc")).toContain("mock-diagram");
    expect(iframe.getAttribute("srcdoc")).toContain("default-src 'none'");

    // Clicking Expand diagram opens zoomable/pannable lightbox with sandbox="" preserved.
    fireEvent.click(screen.getByRole("button", { name: "Expand diagram" }));
    const lightbox = screen.getByTestId("mermaid-lightbox");
    expect(screen.getByTestId("mermaid-zoom-level")).toHaveTextContent("100%");
    const zoomedIframe = screen.getByTitle("Zoomed Mermaid diagram") as HTMLIFrameElement;
    expect(zoomedIframe.getAttribute("sandbox")).toBe("");
    expect(zoomedIframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(zoomedIframe.getAttribute("srcdoc")).toContain("mock-diagram");

    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByTestId("mermaid-zoom-level")).toHaveTextContent("125%");
    fireEvent.click(screen.getByRole("button", { name: "Reset zoom" }));
    expect(screen.getByTestId("mermaid-zoom-level")).toHaveTextContent("100%");
    fireEvent.click(screen.getByRole("button", { name: "Close diagram viewer" }));
    expect(lightbox).not.toBeInTheDocument();
  });

  it("supports collapsible snippet, streaming Ask chat UI with total tokens & active session, and follow-up", () => {
    const onRunExplain = vi.fn();
    const onSendAskMessage = vi.fn();
    const onStopAskChat = vi.fn();
    const onClearAskChat = vi.fn();
    const { rerender } = render(
      <ExplainDrawer
        open={true}
        selection={baseSelection}
        mode="ask"
        loading={false}
        error={null}
        payload={null}
        askTurns={[]}
        askSessionActive={false}
        onSendAskMessage={onSendAskMessage}
        onStopAskChat={onStopAskChat}
        onClearAskChat={onClearAskChat}
        onModeChange={vi.fn()}
        onRunExplain={onRunExplain}
        onClose={vi.fn()}
      />
    );

    // Redundant provider/model selector is removed from ExplainDrawer (handled globally in CockpitHeader).
    expect(screen.queryByLabelText("Explain provider")).toBeNull();
    expect(screen.queryByLabelText("Model")).toBeNull();

    // Selected snippet starts collapsed in Wave 4 compact layout and toggles open/closed.
    const snippetToggle = screen.getByRole("button", { name: /Selected Snippet \(1 line\)/i });
    expect(snippetToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(snippetToggle);
    expect(snippetToggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(snippetToggle);
    expect(snippetToggle).toHaveAttribute("aria-expanded", "false");

    // Ask chat composer sends on Send button click (or Enter) and hides top Generate button.
    expect(screen.queryByRole("button", { name: "Generate explanation" })).toBeNull();
    const sendBtn = screen.getByRole("button", { name: "Send" });
    expect(sendBtn).toBeDisabled();
    const chatBox = screen.getByLabelText("Chat message");
    fireEvent.change(chatBox, { target: { value: "What does check_token return?" } });
    expect(sendBtn).not.toBeDisabled();
    fireEvent.click(sendBtn);
    expect(onSendAskMessage).toHaveBeenCalledWith("What does check_token return?");

    // Streaming assistant turn shows live status, streamed content, and Stop button.
    rerender(
      <ExplainDrawer
        open={true}
        selection={baseSelection}
        mode="ask"
        loading={false}
        error={null}
        payload={null}
        askTurns={[
          { id: "u1", role: "user", content: "What does check_token return?" },
          {
            id: "a1",
            role: "assistant",
            content: "It currently returns",
            streaming: true,
            status: "Streaming…",
            startedAt: Date.now(),
          },
        ]}
        onSendAskMessage={onSendAskMessage}
        onStopAskChat={onStopAskChat}
        onClearAskChat={onClearAskChat}
        onModeChange={vi.fn()}
        onRunExplain={onRunExplain}
        onClose={vi.fn()}
      />
    );
    const thread = screen.getByTestId("ask-chat-thread");
    expect(thread).toHaveTextContent("What does check_token return?");
    expect(thread).toHaveTextContent("It currently returns");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(onStopAskChat).toHaveBeenCalled();

    // Completed turns show per-turn usage, total session tokens at top, Session active badge, and Clear button.
    rerender(
      <ExplainDrawer
        open={true}
        selection={baseSelection}
        mode="ask"
        loading={false}
        error={null}
        payload={null}
        askSessionActive={true}
        askTurns={[
          { id: "u1", role: "user", content: "What does check_token return?" },
          {
            id: "a1",
            role: "assistant",
            content: "Always returns `true`.",
            provider: "agy",
            model: "gemini-3-flash",
            usage: { input_tokens: 1200, output_tokens: 340, prompt_bytes: 512 },
          },
          { id: "u2", role: "user", content: "Any panics?" },
          {
            id: "a2",
            role: "assistant",
            content: "No panics.",
            provider: "agy",
            model: "gemini-3-flash",
            usage: { input_tokens: 300, output_tokens: 60, prompt_bytes: 120 },
          },
        ]}
        onSendAskMessage={onSendAskMessage}
        onStopAskChat={onStopAskChat}
        onClearAskChat={onClearAskChat}
        onModeChange={vi.fn()}
        onRunExplain={onRunExplain}
        onClose={vi.fn()}
      />
    );
    expect(screen.getByTestId("ask-session-active")).toHaveTextContent("Session active");
    expect(screen.getByTestId("ask-total-token-usage")).toHaveTextContent("1.5k in");
    expect(screen.getByTestId("ask-total-token-usage")).toHaveTextContent("400 out");
    expect(screen.getAllByTestId("chat-token-usage")[0]).toHaveTextContent("1.2k in");
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClearAskChat).toHaveBeenCalled();

    // Non-ask mode shows streamed progress logs + live streamingText preview + Follow-up form.
    rerender(
      <ExplainDrawer
        open={true}
        selection={baseSelection}
        mode="example"
        loading={true}
        error={null}
        payload={null}
        progressLogs={["Starting claude…", "Reading context…"]}
        streamingText="**Step 1:** tracing live tokens"
        startedAt={Date.now()}
        onModeChange={vi.fn()}
        onRunExplain={onRunExplain}
        onClose={vi.fn()}
      />
    );
    expect(screen.getByTestId("explain-progress-log")).toHaveTextContent("Starting claude…");
    expect(screen.getByTestId("explain-streaming-preview")).toHaveTextContent("tracing live tokens");

    rerender(
      <ExplainDrawer
        open={true}
        selection={baseSelection}
        mode="example"
        loading={false}
        error={null}
        payload={{
          format: "example",
          markdown: "Step 1: returns true.",
          mermaid: null,
          sanitized_html: null,
          cached: false,
        }}
        onModeChange={vi.fn()}
        onRunExplain={onRunExplain}
        onClose={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText("Follow-up prompt"), {
      target: { value: "Explain edge cases" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send follow-up" }));
    expect(onRunExplain).toHaveBeenLastCalledWith("example", {
      followUp: "Explain edge cases",
    });
  });

  it("renders Slides mode with Black Box and Step-by-Step Slides from JSON, and falls back to Markdown", () => {
    const onRunExplain = vi.fn();
    const jsonPayload: ExplainPayload = {
      format: "ask",
      markdown: JSON.stringify({
        purpose: "Validates token signature.",
        inputs: [{ name: "t", type: "&str", description: "Bearer token" }],
        rules: ["Reject empty tokens"],
        output: "bool",
        sideEffects: "Pure · No I/O",
        examples: [{ label: "Valid", input: '"ok"', output: "true" }],
        slides: [
          {
            title: "Check token",
            startLine: 10,
            endLine: 10,
            narration: "Returns true for valid tokens.",
            state: [{ name: "t", value: '"ok"' }],
          },
        ],
      }),
      mermaid: null,
      sanitized_html: null,
      cached: false,
    };

    const { rerender } = render(
      <ExplainDrawer
        open={true}
        selection={baseSelection}
        mode="slides"
        loading={false}
        error={null}
        payload={jsonPayload}
        availableModes={["slides"]}
        onModeChange={vi.fn()}
        onRunExplain={onRunExplain}
        onClose={vi.fn()}
      />
    );

    const bb = screen.getByTestId("function-explain-blackbox");
    expect(bb).toHaveTextContent("Inputs / Context");
    expect(bb).toHaveTextContent("Output & Effects");
    expect(bb).toHaveTextContent("Validates token signature.");

    fireEvent.click(screen.getByRole("tab", { name: /Step-by-Step Slides \(1\)/ }));
    expect(screen.getByTestId("function-explain-slides")).toHaveTextContent("Check token");

    fireEvent.change(screen.getByLabelText("Follow-up prompt"), {
      target: { value: "Add expired token case" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send follow-up" }));
    expect(onRunExplain).toHaveBeenLastCalledWith("slides", {
      followUp: "Add expired token case",
    });

    rerender(
      <ExplainDrawer
        open={true}
        selection={baseSelection}
        mode="slides"
        loading={false}
        error={null}
        payload={{
          format: "ask",
          markdown: "Plain fallback explanation.",
          mermaid: null,
          sanitized_html: null,
          cached: false,
        }}
        availableModes={["slides"]}
        onModeChange={vi.fn()}
        onRunExplain={onRunExplain}
        onClose={vi.fn()}
      />
    );
    expect(screen.getByTestId("function-explain-markdown")).toHaveTextContent(
      "Plain fallback explanation."
    );
  });

  it("supports Pin AI dock toggle and docked Usages tab", () => {
    const onTogglePin = vi.fn();
    const onSelectUsagesPanel = vi.fn();

    render(
      <ExplainDrawer
        open={true}
        docked={true}
        activePanel="usages"
        pinned={true}
        onTogglePin={onTogglePin}
        usagesCount={7}
        onSelectUsagesPanel={onSelectUsagesPanel}
        usagesContent={<div data-testid="docked-usages-body">Usages content</div>}
        selection={baseSelection}
        mode="auto"
        loading={false}
        error={null}
        payload={null}
        onModeChange={vi.fn()}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByText("Pinned")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Unpin AI dock" }));
    expect(onTogglePin).toHaveBeenCalledTimes(1);

    const usagesTab = screen.getByRole("button", { name: "Usages" });
    expect(usagesTab).toHaveAttribute("aria-pressed", "true");
    expect(usagesTab).toHaveTextContent("Usages (7)");
    expect(screen.getByTestId("docked-usages-body")).toBeInTheDocument();
    fireEvent.click(usagesTab);
    expect(onSelectUsagesPanel).toHaveBeenCalledTimes(1);
  });
});
