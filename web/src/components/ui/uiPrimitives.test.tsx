import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  Badge,
  Button,
  Checkbox,
  Disclosure,
  EmptyState,
  InlineAlert,
  LoadingState,
  RadioGroup,
  Switch,
} from "./index";

describe("Hunkweave UI primitives", () => {
  it("Button renders loading spinner and disables interaction", () => {
    const onClick = vi.fn();
    render(
      <Button variant="primary" loading shortcut="Enter" onClick={onClick}>
        Save
      </Button>
    );
    const btn = screen.getByRole("button", { name: "Save" });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute("aria-busy", "true");
    expect(btn).toHaveAttribute("data-hw-shortcut", "Enter");
    expect(btn.querySelector(".hw-spinner")).not.toBeNull();
  });

  it("Checkbox supports checked and indeterminate states natively", () => {
    const onChange = vi.fn();
    render(
      <Checkbox
        aria-label="Folder"
        checked={false}
        indeterminate
        onChange={onChange}
      />
    );
    const box = screen.getByRole("checkbox", { name: "Folder" }) as HTMLInputElement;
    expect(box.indeterminate).toBe(true);
    fireEvent.click(box);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("Switch toggles role=switch aria-checked", () => {
    const onChange = vi.fn();
    render(<Switch label="Minimap" checked={false} onChange={onChange} />);
    const sw = screen.getByRole("switch");
    expect(sw).toHaveAttribute("aria-checked", "false");
    fireEvent.click(sw);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("RadioGroup handles arrow-key navigation and disabled options", () => {
    const onChange = vi.fn();
    render(
      <RadioGroup
        ariaLabel="Strategy"
        value="digest-ai"
        onChange={onChange}
        options={[
          { value: "digest-ai", label: "AI Story" },
          { value: "ast-hybrid", label: "AST + AI", disabled: true },
          { value: "none", label: "Offline" },
        ]}
      />
    );
    const active = screen.getByRole("radio", { checked: true });
    fireEvent.keyDown(active, { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledWith("none");
  });

  it("Disclosure toggles aria-expanded and keeps collapsed children mounted", () => {
    render(
      <Disclosure title="Options">
        <label htmlFor="nested-field">Intent</label>
        <input id="nested-field" defaultValue="abc" />
      </Disclosure>
    );
    const trigger = screen.getByRole("button", { name: "Options" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByLabelText("Intent")).toHaveValue("abc");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
  });

  it("renders Badge, InlineAlert, LoadingState, and EmptyState with proper roles", () => {
    render(
      <div>
        <Badge tone="warning">Stale</Badge>
        <InlineAlert tone="danger">Boom</InlineAlert>
        <LoadingState label="Syncing…" inline />
        <EmptyState title="Nothing here" description="Try another filter." />
      </div>
    );
    expect(screen.getByText("Stale")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Boom");
    expect(screen.getByRole("status")).toHaveTextContent("Syncing…");
    expect(screen.getByText("Nothing here")).toBeInTheDocument();
  });
});
