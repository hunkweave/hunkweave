import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CommandPalette, type CommandPaletteItem } from "./CommandPalette";

describe("CommandPalette", () => {
  it("filters items, supports ArrowDown + Enter execution, and closes on Escape", () => {
    const onClose = vi.fn();
    const onSelectRibbon = vi.fn();
    const onSelectDark = vi.fn();
    const items: CommandPaletteItem[] = [
      { id: "m-unified", group: "Diff Mode", label: "Unified diff", onSelect: vi.fn() },
      { id: "m-ribbon", group: "Diff Mode", label: "Ribbon diff", onSelect: onSelectRibbon },
      { id: "t-dark", group: "Theme", label: "Theme: Dark", onSelect: onSelectDark },
    ];

    render(<CommandPalette open={true} onClose={onClose} items={items} />);
    const input = screen.getByLabelText("Command palette search");
    const dialog = screen.getByTestId("command-palette");

    fireEvent.change(input, { target: { value: "diff" } });
    expect(screen.queryByText("Theme: Dark")).not.toBeInTheDocument();

    fireEvent.keyDown(dialog, { key: "ArrowDown" });
    fireEvent.keyDown(dialog, { key: "Enter" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelectRibbon).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onSelectDark).not.toHaveBeenCalled();
  });
});
