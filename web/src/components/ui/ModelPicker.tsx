import { useCallback, useEffect, useId, useState } from "react";
import type { ProviderModels } from "../../types/api";
import { Button } from "./Button";
import { IconRefresh } from "./Icons";
import { Input } from "./Input";
import { Select } from "./Select";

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
  const hasRefresh = Boolean(fetchModels && !disabled && provider && provider !== "none");
  const showSelect = models.length > 0 && !disabled;

  const refreshBtn = hasRefresh ? (
    <Button
      variant="icon"
      size="sm"
      loading={loading}
      onClick={() => void loadModels(true)}
      aria-label="Refresh available models"
      title="Refresh available models from provider CLI"
    >
      <IconRefresh className="h-3.5 w-3.5" />
    </Button>
  ) : null;

  const selectEl = showSelect ? (
    <Select
      ariaLabel={selectLabel}
      title="Choose a model discovered from the CLI"
      value={selectedPreset}
      searchable={models.length >= 8}
      onChange={onChange}
      size={compact ? "sm" : "md"}
      className={compact ? "flex-1" : "max-w-[14rem]"}
      options={[
        { value: "", label: "CLI default" },
        ...models.map((m) => ({
          value: m.id,
          label: m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id,
        })),
      ]}
    />
  ) : null;

  const inputEl = (
    <Input
      id={id}
      type="text"
      list={datalistId}
      size={compact ? "sm" : "md"}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      placeholder={disabled ? "Not used in Offline mode" : "CLI default (or type model ID)"}
      className={compact ? "flex-1" : "w-full"}
    />
  );

  return (
    <div className="space-y-1.5">
      {compact ? (
        <div className="space-y-1.5">
          {showSelect && (
            <div className="flex w-full items-center gap-1.5">
              {selectEl}
              {refreshBtn}
            </div>
          )}
          <div className="flex w-full items-center gap-1.5">
            {inputEl}
            {!showSelect && refreshBtn}
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-1.5">
          {selectEl}
          {inputEl}
          {refreshBtn}
        </div>
      )}
      <datalist id={datalistId}>
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label}
          </option>
        ))}
      </datalist>
      {disabled ? (
        <p className="text-[11px] leading-snug text-[var(--hw-muted)]">
          Model selection is inactive in Offline mode.
        </p>
      ) : loading && !discovery ? (
        <p className="text-[11px] leading-snug text-[var(--hw-muted)]">
          Checking `{provider}` CLI models…
        </p>
      ) : fetchError ? (
        <p className="text-[11px] leading-snug text-[var(--hw-warning-text)]" title={fetchError}>
          {fetchError}
        </p>
      ) : discovery?.error ? (
        <p className="text-[11px] leading-snug text-[var(--hw-warning-text)]" title={discovery.error}>
          {discovery.hint} ({discovery.error})
        </p>
      ) : discovery?.hint ? (
        <p className="text-[11px] leading-snug text-[var(--hw-muted)]">{discovery.hint}</p>
      ) : (
        <p className="text-[11px] leading-snug text-[var(--hw-muted)]">
          Leave blank for CLI default, or enter any model ID supported by the selected provider.
        </p>
      )}
    </div>
  );
}
