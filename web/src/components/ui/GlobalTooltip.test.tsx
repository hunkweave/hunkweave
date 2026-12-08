import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GlobalTooltip } from "./GlobalTooltip";

describe("GlobalTooltip", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows custom tooltip for title attributes on hover, suppresses native title, and restores on mouseout", () => {
    vi.useFakeTimers();

    render(
      <div>
        <GlobalTooltip />
        <button type="button" title="Save changes">
          Save
        </button>
      </div>
    );

    const btn = screen.getByRole("button", { name: "Save" });
    expect(btn).toHaveAttribute("title", "Save changes");
    expect(screen.queryByRole("tooltip")).toBeNull();

    fireEvent.mouseOver(btn);
    expect(btn).not.toHaveAttribute("title");
    expect(btn).toHaveAttribute("data-hw-title", "Save changes");

    act(() => {
      vi.advanceTimersByTime(200);
    });

    const tip = screen.getByRole("tooltip");
    expect(tip).toHaveTextContent("Save changes");

    fireEvent.mouseOut(btn);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(btn).toHaveAttribute("title", "Save changes");
    expect(btn).not.toHaveAttribute("data-hw-title");
  });
});
