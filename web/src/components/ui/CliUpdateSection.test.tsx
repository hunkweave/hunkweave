import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../../lib/api";
import { CliUpdateSection } from "./CliUpdateSection";

describe("CliUpdateSection", () => {
  beforeEach(() => {
    vi.spyOn(api, "fetchHealth").mockResolvedValue({
      api_version: 1,
      server_version: "0.1.0",
      embed_ui: true,
      open_reviews: 0,
      providers: ["claude"],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("displays the running CLI version and handles up-to-date checks", async () => {
    const checkSpy = vi.spyOn(api, "checkCliUpgrade").mockResolvedValue({
      current_version: "0.1.0",
      latest_version: "0.1.0",
      update_available: false,
      upgraded: false,
      supported: true,
      binary_path: "/usr/local/bin/hunkweave",
      message: "hunkweave is up to date (v0.1.0).",
    });

    render(<CliUpdateSection open />);

    expect(await screen.findByText("v0.1.0")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Check for updates/i }));

    await waitFor(() => {
      expect(checkSpy).toHaveBeenCalledWith({ prerelease: false });
      expect(screen.getByText("Up to date (v0.1.0)")).toBeInTheDocument();
    });
  });

  it("prompts to upgrade when a newer release exists and installs it on click", async () => {
    vi.spyOn(api, "checkCliUpgrade").mockResolvedValue({
      current_version: "0.1.0",
      latest_version: "0.1.1",
      update_available: true,
      upgraded: false,
      supported: true,
      binary_path: "/usr/local/bin/hunkweave",
      message: "Update available: v0.1.0 -> v0.1.1",
    });
    const upgradeSpy = vi.spyOn(api, "runCliUpgrade").mockResolvedValue({
      current_version: "0.1.0",
      latest_version: "0.1.1",
      update_available: false,
      upgraded: true,
      supported: true,
      binary_path: "/usr/local/bin/hunkweave",
      message: "Upgraded hunkweave from v0.1.0 to v0.1.1 (/usr/local/bin/hunkweave).",
    });

    render(<CliUpdateSection open />);

    fireEvent.click(screen.getByRole("button", { name: /Check for updates/i }));

    const upgradeButton = await screen.findByRole("button", { name: "Upgrade to v0.1.1" });
    expect(screen.getByText("v0.1.0 → v0.1.1")).toBeInTheDocument();

    fireEvent.click(upgradeButton);

    await waitFor(() => {
      expect(upgradeSpy).toHaveBeenCalledWith({ prerelease: false });
      expect(
        screen.getByText("Upgraded hunkweave from v0.1.0 to v0.1.1 (/usr/local/bin/hunkweave).")
      ).toBeInTheDocument();
    });
  });

  it("renders backend errors cleanly", async () => {
    vi.spyOn(api, "checkCliUpgrade").mockRejectedValue(
      new Error("failed to query GitHub Releases")
    );

    render(<CliUpdateSection open />);

    fireEvent.click(screen.getByRole("button", { name: /Check for updates/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "failed to query GitHub Releases"
    );
  });
});
