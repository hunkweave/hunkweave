import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Root } from "./Root";

describe("Root", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders the start screen at / and the cockpit at /r/<id>", async () => {
    const { unmount } = render(<Root pathname="/" />);
    expect(
      await screen.findByRole("heading", { name: "What do you want to review?" })
    ).toBeInTheDocument();
    unmount();

    render(<Root pathname="/r/rv-1" />);
    expect(await screen.findByText("Loading hunkweave…")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith("/api/r/rv-1/session", expect.anything());
  });
});
