import { useCallback, useEffect, useId, useState } from "react";
import type { ProviderModels } from "../../types/api";
import { IconRefresh } from "./Icons";

interface ModelPickerProps {
  id: string;
  provider: string | null;
  value: string;
  disabled?: boolean;
  compact?: boolean;
  selectLabel?: string;
  fetchModels?: (provider: string, refresh?: boolean) => Promise<ProviderModels>;
  onChange: (model: string) => void;
}

export function ModelPicker({
  id,
  provider,
  value,
  disabled = false,
  compact = false,
  selectLabel = "Pick discovered model",
  fetchModels,
  onChange,
}: ModelPickerProps) {
  const datalistId = useId();
  const [discovery, setDiscovery] = useState<ProviderModels | null>(null);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const loadModels = useCallback(
    async (refresh = false) => {
      if (disabled || !provider || provider === "none" || !fetchModels) {
        return;
      }
      setLoading(true);
      setFetchError(null);
      try {
        const res = await fetchModels(provider, refresh);
        setDiscovery(res);
      } catch (err) {
        setFetchError(err instanceof Error ? err.message : "Could not load CLI models");
      } finally {
        setLoading(false);
      }
    },
    [disabled, provider, fetchModels]
  );

  useEffect(() => {
    if (disabled || !provider || provider === "none" || !fetchModels) {
      setDiscovery(null);
      setFetchError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setFetchError(null);
    void fetchModels(provider, false)
      .then((res) => {
        if (!cancelled) setDiscovery(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setFetchError(err instanceof Error ? err.message : "Could not load CLI models");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [disabled, provider, fetchModels]);

  const models = discovery?.models ?? [];
  const selectedPreset = models.some((m) => m.id === value) ? value : "";
  const inputCls = compact
    ? "w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900 disabled:opacity-50"
    : "w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 disabled:opacity-50";

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5">
        {models.length > 0 && !disabled && (
          <select
            aria-label={selectLabel}
            title="Choose a model discovered from the CLI"
            value={selectedPreset}
            onChange={(e) => onChange(e.target.value)}
            className={compact
              ? "max-w-[11rem] rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900"
              : "max-w-[14rem] rounded border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-900"}
          >
            <option value="">CLI default</option>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id}
              </option>
            ))}
          </select>
        )}
        <input
          id={id}
          type="text"
          list={datalistId}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          placeholder={disabled ? "Not used in Offline mode" : "CLI default (or type model ID)"}
          className={inputCls}
        />
        {fetchModels && !disabled && provider && provider !== "none" && (
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadModels(true)}
            aria-label="Refresh available models"
            title="Refresh available models from provider CLI"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-slate-300 bg-white text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
          >
            <IconRefresh className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        )}
      </div>
      <datalist id={datalistId}>
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </datalist>
      {disabled ? (
        <p className="text-[11px] leading-snug text-slate-500">
          Model selection is inactive in Offline mode.
        </p>
      ) : loading && !discovery ? (
        <p className="text-[11px] leading-snug text-slate-500">
          Checking `{provider}` CLI models…
        </p>
      ) : fetchError ? (
        <p className="text-[11px] leading-snug text-amber-700" title={fetchError}>
          {fetchError}
        </p>
      ) : discovery?.error ? (
        <p className="text-[11px] leading-snug text-amber-700" title={discovery.error}>
          {discovery.hint} ({discovery.error})
        </p>
      ) : discovery?.hint ? (
        <p className="text-[11px] leading-snug text-slate-500">{discovery.hint}</p>
      ) : (
        <p className="text-[11px] leading-snug text-slate-500">
          Leave blank for CLI default, or enter any model ID supported by the selected provider.
        </p>
      )}
    </div>
  );
}
