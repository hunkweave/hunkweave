import type { KeyboardEvent } from "react";
import type { ModelInfo } from "../../types/api";

export type EffortLevel = "auto" | "low" | "medium" | "high" | "xhigh";

export const EFFORT_SUFFIXES = ["low", "medium", "high", "xhigh"] as const;
export type ConcreteEffortLevel = (typeof EFFORT_SUFFIXES)[number];

export const EFFORT_LABELS: Record<EffortLevel, string> = {
  auto: "Auto",
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
};

export const EFFORT_DESCRIPTIONS: Record<EffortLevel, string> = {
  auto: "CLI default reasoning effort",
  low: "Fastest · ideal for map batches & quick summaries",
  medium: "Balanced speed & reasoning depth",
  high: "Deeper reasoning for complex diffs",
  xhigh: "Maximum thinking budget",
};

export interface GroupedModelFamily {
  baseId: string;
  label: string;
  /** Exact model IDs keyed by effort suffix when this model is an effort-suffixed family. */
  variants: Partial<Record<ConcreteEffortLevel, string>>;
  /** Standalone model ID when not suffixed (or fallback default variant ID). */
  defaultId: string;
  isSuffixed: boolean;
}

const SUFFIX_RE = /^(.*)-(low|medium|high|xhigh)$/i;
const LABEL_SUFFIX_RE = /\s*\((low|medium|high|xhigh)\)\s*$/i;

/** Splits an effort-suffixed model ID like `gemini-helium-medium` into `{ baseId, effort }`. */
export function splitEffortModel(modelId: string): {
  baseId: string;
  effort: ConcreteEffortLevel | null;
} {
  const trimmed = modelId.trim();
  const match = SUFFIX_RE.exec(trimmed);
  if (!match || !match[1]) {
    return { baseId: trimmed, effort: null };
  }
  return {
    baseId: match[1],
    effort: match[2].toLowerCase() as ConcreteEffortLevel,
  };
}

/**
 * Groups discovered effort-suffixed model IDs (e.g. `gemini-helium-{low,medium,high,xhigh}`)
 * into clean base model families so Model and Effort can be picked independently without CLI conflicts.
 */
export function groupEffortModels(models: ModelInfo[]): GroupedModelFamily[] {
  const byBase = new Map<string, GroupedModelFamily>();
  const order: string[] = [];

  for (const m of models) {
    const { baseId, effort } = splitEffortModel(m.id);
    if (!effort) {
      if (!byBase.has(m.id)) {
        byBase.set(m.id, {
          baseId: m.id,
          label: m.label || m.id,
          variants: {},
          defaultId: m.id,
          isSuffixed: false,
        });
        order.push(m.id);
      }
      continue;
    }

    const existing = byBase.get(baseId);
    if (existing) {
      existing.variants[effort] = m.id;
      existing.isSuffixed = true;
      if (effort === "medium" || !existing.defaultId) {
        existing.defaultId = m.id;
      }
    } else {
      const cleanLabel = (m.label || baseId).replace(LABEL_SUFFIX_RE, "").trim() || baseId;
      byBase.set(baseId, {
        baseId,
        label: cleanLabel,
        variants: { [effort]: m.id },
        defaultId: m.id,
        isSuffixed: true,
      });
      order.push(baseId);
    }
  }

  return order.map((k) => byBase.get(k)!);
}

/** Returns whether a provider accepts a separate reasoning effort flag/control. */
export function providerSupportsEffort(provider: string | null | undefined): boolean {
  if (!provider) return false;
  const p = provider.trim().toLowerCase();
  return p === "agy" || p === "claude" || p === "codex" || p === "auto";
}

export interface EffortPickerProps {
  value: EffortLevel;
  steps?: EffortLevel[];
  onChange: (next: EffortLevel) => void;
  disabled?: boolean;
  compact?: boolean;
  showCaption?: boolean;
  ariaLabel?: string;
}

/**
 * Multi-step Stepped Track Switch for reasoning effort (matching the approved Wave 3 design).
 * Supports click selection, ← / → keyboard arrows, and a compact variant for the AI Dock.
 */
export function EffortPicker({
  value,
  steps = ["auto", "low", "medium", "high"],
  onChange,
  disabled = false,
  compact = false,
  showCaption = false,
  ariaLabel = "Reasoning effort",
}: EffortPickerProps) {
  const safeSteps: EffortLevel[] = steps.length > 0 ? steps : ["auto"];
  const activeIdx = Math.max(0, safeSteps.indexOf(value));
  const activeStep = safeSteps[activeIdx];
  const count = safeSteps.length;

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (disabled || count <= 1) return;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      onChange(safeSteps[Math.min(count - 1, idx + 1)]);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      onChange(safeSteps[Math.max(0, idx - 1)]);
    }
  };

  if (compact) {
    return (
      <div
        role="radiogroup"
        aria-label={ariaLabel}
        className={`inline-flex h-6 shrink-0 items-center gap-0.5 rounded-md border border-[var(--hw-border)] bg-[var(--hw-subtle)] p-0.5 ${
          disabled ? "opacity-50" : ""
        }`}
      >
        {safeSteps.map((step, idx) => {
          const active = idx === activeIdx;
          return (
            <button
              key={step}
              type="button"
              role="radio"
              disabled={disabled}
              aria-checked={active}
              title={EFFORT_DESCRIPTIONS[step]}
              onClick={() => onChange(step)}
              onKeyDown={(e) => handleKeyDown(e, idx)}
              className={`inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10.5px] font-medium whitespace-nowrap transition disabled:cursor-not-allowed ${
                active
                  ? "bg-[var(--hw-card)] text-[var(--hw-accent-text)] shadow-2xs font-semibold"
                  : "text-[var(--hw-muted)] hover:text-[var(--hw-text)]"
              }`}
            >
              {EFFORT_LABELS[step]}
            </button>
          );
        })}
      </div>
    );
  }

  const thumbLeft = `calc(3px + ${activeIdx} * ((100% - 6px) / ${count}))`;
  const thumbWidth = `calc((100% - 6px) / ${count})`;
  const fillWidth = `calc(${activeIdx + 1} * ((100% - 6px) / ${count}))`;

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-[var(--hw-text-secondary)]">
          Effort
        </span>
        <span className="text-[11px] font-semibold text-[var(--hw-accent-text)]">
          {disabled ? "Default" : EFFORT_LABELS[activeStep]}
        </span>
      </div>
      <div
        role="radiogroup"
        aria-label={ariaLabel}
        style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
        className={`relative grid h-8 select-none items-center rounded-lg border border-[var(--hw-border)] bg-[var(--hw-subtle)] p-[3px] ${
          disabled ? "opacity-50" : ""
        }`}
      >
        <div
          aria-hidden="true"
          style={{ width: fillWidth }}
          className="pointer-events-none absolute bottom-[3px] left-[3px] top-[3px] rounded-[5px] bg-[var(--hw-accent)]/15 transition-all duration-150"
        />
        <div
          aria-hidden="true"
          style={{ left: thumbLeft, width: thumbWidth }}
          className="pointer-events-none absolute bottom-[3px] top-[3px] rounded-[5px] border border-[var(--hw-accent)]/55 bg-[var(--hw-card)] shadow-2xs transition-all duration-150"
        />
        {safeSteps.map((step, idx) => {
          const active = idx === activeIdx;
          const passed = idx < activeIdx;
          return (
            <button
              key={step}
              type="button"
              role="radio"
              disabled={disabled}
              aria-checked={active}
              title={EFFORT_DESCRIPTIONS[step]}
              onClick={() => onChange(step)}
              onKeyDown={(e) => handleKeyDown(e, idx)}
              className={`relative z-10 inline-flex h-full items-center justify-center gap-1 rounded-[5px] px-1 text-[11px] transition disabled:cursor-not-allowed ${
                active
                  ? "font-semibold text-[var(--hw-accent-text)]"
                  : "font-medium text-[var(--hw-text-secondary)] hover:text-[var(--hw-text)]"
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 shrink-0 rounded-full transition ${
                  active
                    ? "scale-125 bg-[var(--hw-accent)]"
                    : passed
                    ? "bg-[var(--hw-accent)]/60"
                    : "bg-[var(--hw-border-strong)]"
                }`}
              />
              <span className="truncate">{EFFORT_LABELS[step]}</span>
            </button>
          );
        })}
      </div>
      {showCaption && (
        <div className="flex items-center justify-between gap-2 px-0.5 text-[10.5px] text-[var(--hw-muted)]">
          <span className="truncate">
            {disabled ? "Effort is not supported by this provider" : EFFORT_DESCRIPTIONS[activeStep]}
          </span>
          {!disabled && count > 1 && <span className="shrink-0">← / →</span>}
        </div>
      )}
    </div>
  );
}
