import { useCallback, useEffect, useId, useState } from "react";
import type { ProviderModels } from "../../types/api";
import { Button } from "./Button";
import {
  EFFORT_SUFFIXES,
  EffortPicker,
  groupEffortModels,
  providerSupportsEffort,
  splitEffortModel,
  type ConcreteEffortLevel,
  type EffortLevel,
} from "./EffortPicker";
import { IconRefresh } from "./Icons";
import { Input } from "./Input";
import { Select } from "./Select";

interface ModelPickerProps {
  id: string;
  provider: string | null;
  value: string;
  effort?: string | null;
  disabled?: boolean;
  compact?: boolean;
  showEffortCaption?: boolean;
  selectLabel?: string;
  fetchModels?: (provider: string, refresh?: boolean) => Promise<ProviderModels>;
  onChange: (model: string) => void;
  onEffortChange?: (effort: string | null) => void;
}

export function ModelPicker({
  id,
  provider,
  value,
  effort = null,
  disabled = false,
  compact = false,
  showEffortCaption = false,
  selectLabel = "Pick discovered model",
  fetchModels,
  onChange,
  onEffortChange,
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
  const groupedFamilies = onEffortChange ? groupEffortModels(models) : [];
  const hasGroupedFamilies = groupedFamilies.some((f) => f.isSuffixed);
  const splitCurrent = splitEffortModel(value);
  const activeFamily = hasGroupedFamilies
    ? groupedFamilies.find(
        (f) => f.baseId === splitCurrent.baseId || f.defaultId === value || Object.values(f.variants).includes(value)
      ) ?? null
    : null;

  const selectedPreset = hasGroupedFamilies
    ? activeFamily?.baseId ?? ""
    : models.some((m) => m.id === value)
    ? value
    : "";
  const hasRefresh = Boolean(fetchModels && !disabled && provider && provider !== "none");
  const showSelect = models.length > 0 && !disabled;

  const supportsEffort = providerSupportsEffort(provider);
  const effortSteps: EffortLevel[] = activeFamily?.isSuffixed
    ? EFFORT_SUFFIXES.filter((s) => Boolean(activeFamily.variants[s]))
    : supportsEffort
    ? ["auto", "low", "medium", "high"]
    : ["auto"];
  const normalizedEffort: EffortLevel = (() => {
    if (activeFamily?.isSuffixed) {
      if (splitCurrent.effort && activeFamily.variants[splitCurrent.effort]) {
        return splitCurrent.effort;
      }
      if (effort && effortSteps.includes(effort as EffortLevel)) {
        return effort as EffortLevel;
      }
      return activeFamily.variants.medium ? "medium" : effortSteps[0];
    }
    const lower = (effort ?? "auto").trim().toLowerCase();
    return effortSteps.includes(lower as EffortLevel) ? (lower as EffortLevel) : "auto";
  })();

  const handleSelectChange = (picked: string) => {
    if (!hasGroupedFamilies || !onEffortChange) {
      onChange(picked);
      return;
    }
    if (!picked) {
      onChange("");
      onEffortChange(null);
      return;
    }
    const fam = groupedFamilies.find((f) => f.baseId === picked);
    if (!fam) {
      onChange(picked);
      return;
    }
    if (!fam.isSuffixed) {
      onChange(fam.defaultId);
      return;
    }
    const preferred =
      (normalizedEffort !== "auto" && fam.variants[normalizedEffort as ConcreteEffortLevel]) ||
      fam.variants.medium ||
      fam.defaultId;
    onChange(preferred);
    onEffortChange(null);
  };

  const handleEffortStep = (next: EffortLevel) => {
    if (!onEffortChange) return;
    if (activeFamily?.isSuffixed && next !== "auto") {
      const variantId = activeFamily.variants[next as ConcreteEffortLevel];
      if (variantId) {
        onChange(variantId);
        onEffortChange(null);
        return;
      }
    }
    onEffortChange(next === "auto" ? null : next);
  };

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
      searchable={(hasGroupedFamilies ? groupedFamilies.length : models.length) >= 8}
      onChange={handleSelectChange}
      size={compact ? "sm" : "md"}
      className={compact ? "flex-1" : "max-w-[14rem]"}
      options={[
        { value: "", label: "CLI default" },
        ...(hasGroupedFamilies
          ? groupedFamilies.map((f) => ({
              value: f.baseId,
              label: f.label,
            }))
          : models.map((m) => ({
              value: m.id,
              label: m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id,
            }))),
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
      {onEffortChange && (
        <div className="pt-1">
          <EffortPicker
            value={normalizedEffort}
            steps={effortSteps}
            disabled={disabled || !supportsEffort}
            showCaption={showEffortCaption}
            onChange={handleEffortStep}
          />
        </div>
      )}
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
