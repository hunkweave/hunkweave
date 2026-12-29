import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMinimap } from "./FileMinimap";
import type { MinimapCodeLine, MinimapSegment } from "../../lib/diff";

afterEach(() => {
  cleanup();
});

const sampleLines: MinimapCodeLine[] = [
  { indent: 0, length: 24, kind: "context", text: "pub fn parse(x: &str) {" },
  { indent: 4, length: 18, kind: "del", text: "    old_parse(x)" },
  { indent: 4, length: 20, kind: "modify", text: "    new_parse(x, true)" },
  { indent: 0, length: 1, kind: "context", text: "}" },
];

const sampleSegments: MinimapSegment[] = [
  { id: "s1", hunkId: "h1", kind: "modify", topPct: 0.25, heightPct: 0.25, label: "parse()" },
];

describe("FileMinimap", () => {
  it("renders a real-code canvas in code style and omits it in ruler style", () => {
    const { rerender } = render(
      <FileMinimap
        style="code"
        segments={sampleSegments}
        codeLines={sampleLines}
        viewportTopPct={0}
        viewportHeightPct={0.5}
        heightPx={200}
        onJumpToPct={vi.fn()}
      />
    );
    expect(screen.getByTestId("minimap-code-canvas")).toBeInTheDocument();

    rerender(
      <FileMinimap
        style="ruler"
        segments={sampleSegments}
        codeLines={sampleLines}
        viewportTopPct={0}
        viewportHeightPct={0.5}
        heightPx={200}
        onJumpToPct={vi.fn()}
      />
    );
    expect(screen.queryByTestId("minimap-code-canvas")).toBeNull();
  });

  it("supports drag-to-scrub on the track and segment clicks without double-triggering track scrub", () => {
    const onJumpToPct = vi.fn();
    const onSelectSegment = vi.fn();
    render(
      <FileMinimap
        style="code"
        segments={sampleSegments}
        codeLines={sampleLines}
        viewportTopPct={0}
        viewportHeightPct={0.5}
        heightPx={200}
        onJumpToPct={onJumpToPct}
        onSelectSegment={onSelectSegment}
      />
    );

    const track = screen.getByTestId("file-minimap");
    vi.spyOn(track, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 200,
      left: 0,
      right: 80,
      width: 80,
      height: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const dispatchPointer = (el: Element, type: string, clientY: number) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(ev, { clientY, pointerId: 1 });
      el.dispatchEvent(ev);
    };

    dispatchPointer(track, "pointerdown", 50);
    dispatchPointer(track, "pointermove", 150);
    dispatchPointer(track, "pointerup", 150);

    expect(onJumpToPct).toHaveBeenCalledWith(0.25);
    expect(onJumpToPct).toHaveBeenCalledWith(0.75);

    onJumpToPct.mockClear();
    const segBtn = screen.getByRole("button", { name: "Jump to parse()" });
    dispatchPointer(segBtn, "pointerdown", 60);
    fireEvent.click(segBtn);
    expect(onSelectSegment).toHaveBeenCalledWith(sampleSegments[0]);
    expect(onJumpToPct).not.toHaveBeenCalled();
  });

  it("renders clickable error and warning diagnostic ticks", () => {
    const onJumpToPct = vi.fn();
    render(
      <FileMinimap
        style="code"
        segments={sampleSegments}
        codeLines={sampleLines}
        diagnosticTicks={[
          { id: "d1", line: 12, topPct: 0.4, severity: "error", message: "type mismatch" },
          { id: "d2", line: 24, topPct: 0.8, severity: "warning", message: "unused var" },
        ]}
        viewportTopPct={0}
        viewportHeightPct={0.5}
        heightPx={200}
        onJumpToPct={onJumpToPct}
      />
    );

    const ticks = screen.getAllByTestId("minimap-diag-tick");
    expect(ticks).toHaveLength(2);
    expect(ticks[0]).toHaveAttribute("data-severity", "error");
    expect(ticks[1]).toHaveAttribute("data-severity", "warning");

    fireEvent.click(ticks[0]);
    expect(onJumpToPct).toHaveBeenCalledWith(0.4);
  });
});
