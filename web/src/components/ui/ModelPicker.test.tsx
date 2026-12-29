import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ProviderModels } from "../../types/api";
import { ModelPicker } from "./ModelPicker";

describe("ModelPicker", () => {
  it("renders dynamically discovered models and triggers live refresh", async () => {
    const fetchModels = vi
      .fn<(provider: string, refresh?: boolean) => Promise<ProviderModels>>()
      .mockResolvedValue({
        provider: "claude",
        available: true,
        supports_live_list: true,
        models: [
          { id: "dyn-model-1", label: "Dynamic Model 1", detail: "Live" },
        ],
        hint: "Loaded 1 model(s) live from `claude` control protocol.",
        source: "claude stream-json (control protocol)",
      });
    const onChange = vi.fn();

    render(
      <ModelPicker
        id="model-input"
        provider="claude"
        value=""
        fetchModels={fetchModels}
        onChange={onChange}
      />
    );

    const select = await screen.findByRole("combobox", { name: "Pick discovered model" });
    expect(fetchModels).toHaveBeenCalledWith("claude", false);
    expect(screen.getByText(/Loaded 1 model\(s\) live/)).toBeInTheDocument();

    fireEvent.click(select);
    const option = await screen.findByRole("option", { name: /Dynamic Model 1 \(dyn-model-1\)/ });
    fireEvent.click(option);
    expect(onChange).toHaveBeenCalledWith("dyn-model-1");

    fireEvent.click(screen.getByRole("button", { name: "Refresh available models" }));
    await vi.waitFor(() => {
      expect(fetchModels).toHaveBeenCalledWith("claude", true);
    });
  });

  it("shows live error and allows manual model entry when no live list is available", async () => {
    const fetchModels = vi.fn().mockResolvedValue({
      provider: "codex",
      available: true,
      supports_live_list: false,
      models: [],
      hint: "Could not query live Codex models; enter a model ID manually.",
      source: "codex config + --help",
      error: "codex requires authentication",
    });
    const onChange = vi.fn();

    render(
      <ModelPicker
        id="codex-model"
        provider="codex"
        value=""
        fetchModels={fetchModels}
        onChange={onChange}
      />
    );

    expect(await screen.findByText(/codex requires authentication/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Pick discovered model")).not.toBeInTheDocument();

    const input = screen.getByPlaceholderText("CLI default (or type model ID)");
    fireEvent.change(input, { target: { value: "custom-model-id" } });
    expect(onChange).toHaveBeenCalledWith("custom-model-id");
  });
});
