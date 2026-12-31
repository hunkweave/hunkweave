import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ProviderModels } from "../../types/api";
import {
  EffortPicker,
  groupEffortModels,
  providerSupportsEffort,
  splitEffortModel,
} from "./EffortPicker";
import { ModelPicker } from "./ModelPicker";

const AGY_MODELS: ProviderModels = {
  provider: "agy",
  available: true,
  supports_live_list: true,
  hint: "",
  source: "cli",
  models: [
    { id: "gemini-helium-low", label: "Gemini Helium (low)" },
    { id: "gemini-helium-medium", label: "Gemini Helium (medium)" },
    { id: "gemini-helium-high", label: "Gemini Helium (high)" },
  ],
};

describe("EffortPicker helpers", () => {
  it("splits effort-suffixed model IDs cleanly", () => {
    expect(splitEffortModel("gemini-helium-medium")).toEqual({
      baseId: "gemini-helium",
      effort: "medium",
    });
    expect(splitEffortModel("gemini-helium-xhigh")).toEqual({
      baseId: "gemini-helium",
      effort: "xhigh",
    });
    expect(splitEffortModel("claude-sonnet-4")).toEqual({
      baseId: "claude-sonnet-4",
      effort: null,
    });
  });

  it("groups suffixed models into one family and preserves standalone models", () => {
    const grouped = groupEffortModels([
      { id: "gemini-helium-low", label: "Gemini Helium (low)" },
      { id: "gemini-helium-medium", label: "Gemini Helium (medium)" },
      { id: "gemini-helium-high", label: "Gemini Helium (high)" },
      { id: "gemini-hydrogen", label: "Gemini Hydrogen" },
    ]);

    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toEqual({
      baseId: "gemini-helium",
      label: "Gemini Helium",
      variants: {
        low: "gemini-helium-low",
        medium: "gemini-helium-medium",
        high: "gemini-helium-high",
      },
      defaultId: "gemini-helium-medium",
      isSuffixed: true,
    });
    expect(grouped[1]).toEqual({
      baseId: "gemini-hydrogen",
      label: "Gemini Hydrogen",
      variants: {},
      defaultId: "gemini-hydrogen",
      isSuffixed: false,
    });
  });

  it("detects providers that support effort", () => {
    expect(providerSupportsEffort("agy")).toBe(true);
    expect(providerSupportsEffort("claude")).toBe(true);
    expect(providerSupportsEffort("codex")).toBe(true);
    expect(providerSupportsEffort("auto")).toBe(true);
    expect(providerSupportsEffort("copilot")).toBe(false);
    expect(providerSupportsEffort("none")).toBe(false);
  });
});

describe("EffortPicker component", () => {
  it("selects steps by click and ArrowLeft/ArrowRight keys", () => {
    const onChange = vi.fn();
    render(<EffortPicker value="low" onChange={onChange} showCaption />);

    fireEvent.click(screen.getByRole("radio", { name: "High" }));
    expect(onChange).toHaveBeenCalledWith("high");

    const lowRadio = screen.getByRole("radio", { name: "Low" });
    fireEvent.keyDown(lowRadio, { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledWith("medium");

    fireEvent.keyDown(lowRadio, { key: "ArrowLeft" });
    expect(onChange).toHaveBeenCalledWith("auto");
  });

  it("renders compact variant without header row", () => {
    const onChange = vi.fn();
    render(<EffortPicker compact value="medium" onChange={onChange} />);

    expect(screen.queryByText("Effort")).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Med" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("radio", { name: "High" }));
    expect(onChange).toHaveBeenCalledWith("high");
  });
});

describe("ModelPicker + EffortPicker grouping", () => {
  it("groups agy suffixed models and switches variant IDs with effort=null", async () => {
    const onChange = vi.fn();
    const onEffortChange = vi.fn();
    const fetchModels = vi.fn(async (): Promise<ProviderModels> => AGY_MODELS);

    render(
      <ModelPicker
        id="test-model"
        provider="agy"
        value="gemini-helium-medium"
        effort={null}
        fetchModels={fetchModels}
        onChange={onChange}
        onEffortChange={onEffortChange}
      />
    );

    await waitFor(() => {
      expect(screen.getByRole("radio", { name: "High" })).toBeInTheDocument();
    });

    expect(screen.getByRole("radio", { name: "Med" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByRole("radio", { name: "Auto" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "High" }));
    expect(onChange).toHaveBeenCalledWith("gemini-helium-high");
    expect(onEffortChange).toHaveBeenCalledWith(null);
  });

  it("clears separate effort when choosing a suffixed family from the dropdown", async () => {
    const onChange = vi.fn();
    const onEffortChange = vi.fn();
    const fetchModels = vi.fn(async (): Promise<ProviderModels> => AGY_MODELS);

    render(
      <ModelPicker
        id="test-model-pick"
        provider="agy"
        value=""
        effort="low"
        fetchModels={fetchModels}
        onChange={onChange}
        onEffortChange={onEffortChange}
      />
    );

    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "Pick discovered model" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("combobox", { name: "Pick discovered model" }));
    fireEvent.click(screen.getByRole("option", { name: "Gemini Helium" }));

    expect(onChange).toHaveBeenCalledWith("gemini-helium-low");
    expect(onEffortChange).toHaveBeenCalledWith(null);
  });
});
