import type { HunkweaveApi } from "../../lib/api";
import { ModelPicker } from "../ui/ModelPicker";

const RUNTIME_PROVIDERS = ["auto", "claude", "codex", "agy"] as const;

export interface RuntimeModelPopoverProps {
  provider: string;
  onProviderChange: (provider: string) => void;
  model: string;
  onModelChange: (model: string) => void;
  fetchModels: HunkweaveApi["getProviderModels"];
}

/** Global header popover to switch the active AI provider/model at runtime without re-analyzing. */
export function RuntimeModelPopover({
  provider,
  onProviderChange,
  model,
  onModelChange,
  fetchModels,
}: RuntimeModelPopoverProps) {
  const providerChoices =
    provider && !(RUNTIME_PROVIDERS as readonly string[]).includes(provider)
      ? [provider, ...RUNTIME_PROVIDERS]
      : [...RUNTIME_PROVIDERS];

  return (
    <div id="runtime-model-popover" popover="auto" className="ds-popover">
      <div className="text-xs font-semibold text-slate-900">AI Model (Explain &amp; Summary)</div>
      <div className="mt-2 grid grid-cols-[5.5rem_1fr] items-center gap-x-2 gap-y-2 text-xs">
        <label htmlFor="global-runtime-provider" className="text-slate-600">
          AI provider
        </label>
        <select
          id="global-runtime-provider"
          value={provider || "auto"}
          onChange={(e) => onProviderChange(e.target.value)}
          className="rounded border border-slate-300 bg-white px-2 py-1 text-slate-900"
        >
          {providerChoices.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <label htmlFor="global-runtime-model" className="self-start pt-1 text-slate-600">
          AI model
        </label>
        <ModelPicker
          id="global-runtime-model"
          compact
          selectLabel="Pick runtime model"
          provider={provider && provider !== "none" ? provider : "auto"}
          value={model}
          fetchModels={fetchModels}
          onChange={onModelChange}
        />
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-slate-600">
        Applies immediately to Explain, Ask chat, and File Summary without re-running story analysis.
      </p>
    </div>
  );
}
