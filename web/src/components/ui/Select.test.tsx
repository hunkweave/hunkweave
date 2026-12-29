import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Select, type SelectOption } from "./Select";

function ControlledSelect({
  options,
  initial = "a",
  onChangeSpy,
}: {
  options: SelectOption[];
  initial?: string;
  onChangeSpy?: (val: string) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <Select
      id="fruit"
      ariaLabel="Fruit"
      value={value}
      options={options}
      onChange={(next) => {
        setValue(next);
        onChangeSpy?.(next);
      }}
    />
  );
}

describe("Select", () => {
  const baseOptions: SelectOption[] = [
    { value: "a", label: "Alpha" },
    { value: "b", label: "Beta", disabled: true },
    { value: "c", label: "Gamma" },
  ];

  it("renders an in-DOM combobox and never a native <select>", () => {
    const { container } = render(<ControlledSelect options={baseOptions} />);
    expect(container.querySelector("select")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Fruit" })).toHaveAttribute("data-value", "a");
  });

  it("supports keyboard navigation skipping disabled options and Escape close", () => {
    const onChangeSpy = vi.fn();
    render(<ControlledSelect options={baseOptions} onChangeSpy={onChangeSpy} />);
    const trigger = screen.getByRole("combobox", { name: "Fruit" });

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const listbox = screen.getByRole("listbox", { name: "Fruit" });
    expect(listbox).toBeInTheDocument();

    // Skips disabled Beta and selects Gamma
    fireEvent.keyDown(listbox.parentElement!, { key: "ArrowDown" });
    fireEvent.keyDown(listbox.parentElement!, { key: "Enter" });
    expect(onChangeSpy).toHaveBeenCalledWith("c");
    expect(trigger).toHaveAttribute("data-value", "c");
    expect(screen.queryByRole("listbox")).toBeNull();

    // Reopen and close with Escape
    fireEvent.click(trigger);
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("listbox").parentElement!, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("enables search filtering automatically for long lists", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      value: `branch-${i}`,
      label: `feature/item-${i}`,
    }));
    const onChangeSpy = vi.fn();
    render(<ControlledSelect options={many} initial="branch-0" onChangeSpy={onChangeSpy} />);

    fireEvent.click(screen.getByRole("combobox", { name: "Fruit" }));
    const search = screen.getByPlaceholderText("Filter options…");
    fireEvent.change(search, { target: { value: "item-11" } });

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    fireEvent.click(options[0]);
    expect(onChangeSpy).toHaveBeenCalledWith("branch-11");
  });

  it("portals the floating listbox inside an ancestor <dialog> for top-layer safety", () => {
    render(
      <dialog open>
        <ControlledSelect options={baseOptions} />
      </dialog>
    );
    const dialog = document.querySelector("dialog")!;
    fireEvent.click(within(dialog).getByRole("combobox", { name: "Fruit" }));
    const menuInDialog = dialog.querySelector("[data-hw-select-menu]");
    expect(menuInDialog).not.toBeNull();
  });
});
