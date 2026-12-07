import type { RefObject } from "react";
import type { HunkweaveApi } from "../../lib/api";
import { parseExcludeInput } from "../../lib/exclude";
import {
  AnalysisProgressTree,
  type AnalysisWorkflowState,
} from "../analysis/AnalysisProgressTree";
import { ExcludePresets } from "../ui/ExcludePresets";
import { ModelPicker } from "../ui/ModelPicker";

const STRATEGIES = ["digest-ai", "ast-hybrid", "none"] as const;
const PROVIDERS = ["auto", "claude", "codex", "agy", "none"] as const;

const STRATEGY_HELP: Record<string, string> = {
  "digest-ai": "AI reads compact digests of every hand-written hunk (any language)",
  "ast-hybrid": "Static import graph for Rust/TS/JS, AI narrates the chapters",
  none: "Offline: group by repository and file role, no AI",
};

export interface AnalysisPopoverProps {
  popoverRef: RefObject<HTMLDivElement | null>;
  activityLogRef: RefObject<HTMLDivElement | null>;
  strategy: string;
  onStrategyChange: (strategy: string) => void;
  provider: string;
  onProviderChange: (provider: string) => void;
  model: string;
  onModelChange: (model: string) => void;
  fetchModels: HunkweaveApi["getProviderModels"];
  excludeGlobsInput: string;
  onExcludeGlobsInputChange: (value: string) => void;
  analysisRunning: boolean;
  runDisabled: boolean;
  runButtonLabel: string;
  onRerun: () => void;
  workflow: AnalysisWorkflowState | null;
  activityLogs: string[];
}

/** Popover controls for re-running story analysis, selecting provider/model/excludes, and viewing logs. */
export function AnalysisPopover({
  popoverRef,
  activityLogRef,
  strategy,
  onStrategyChange,
  provider,
  onProviderChange,
  model,
  onModelChange,
  fetchModels,
  excludeGlobsInput,
  onExcludeGlobsInputChange,
  analysisRunning,
  runDisabled,
  runButtonLabel,
  onRerun,
  workflow,
  activityLogs,
}: AnalysisPopoverProps) {
  const providerOptions =
    provider && !(PROVIDERS as readonly string[]).includes(provider) ? [provider, ...PROVIDERS] : [...PROVIDERS];

  return (
    <div id="analysis-popover" popover="auto" ref={popoverRef} className="ds-popover">
      <div className="text-xs font-semibold text-slate-900">Story analysis</div>
      <div className="mt-2 grid grid-cols-[5.5rem_1fr] items-center gap-x-2 gap-y-2 text-xs">
        <label htmlFor="ds-strategy" className="text-slate-600">
          Strategy
        </label>
        <select
          id="ds-strategy"
          value={strategy}
          onChange={(e) => onStrategyChange(e.target.value)}
          className="rounded border border-slate-300 bg-white px-2 py-1 text-slate-900"
        >
          {STRATEGIES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <label htmlFor="ds-provider" className="text-slate-600">
          Provider
        </label>
        <select
          id="ds-provider"
          value={provider}
          disabled={strategy === "none"}
          onChange={(e) => onProviderChange(e.target.value)}
          className="rounded border border-slate-300 bg-white px-2 py-1 text-slate-900 disabled:opacity-50"
        >
          {providerOptions.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <label htmlFor="ds-model" className="self-start pt-1 text-slate-600">
          Model
        </label>
        <ModelPicker
          id="ds-model"
          compact
          provider={strategy !== "none" ? provider : null}
          value={model}
          disabled={strategy === "none"}
          fetchModels={fetchModels}
          onChange={onModelChange}
        />
        <label htmlFor="ds-exclude" className="self-start pt-1 text-slate-600">
          Exclude
        </label>
        <div className="space-y-1.5">
          <input
            id="ds-exclude"
            type="text"
            value={excludeGlobsInput}
            onChange={(e) => onExcludeGlobsInputChange(e.target.value)}
            placeholder="*.snap, docs/**"
            aria-label="Exclude files or globs"
            className="w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs text-slate-900 placeholder:text-slate-400"
          />
          <ExcludePresets
            patterns={parseExcludeInput(excludeGlobsInput)}
            onChange={(next) => onExcludeGlobsInputChange(next.join(", "))}
          />
        </div>
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-slate-600">
        {STRATEGY_HELP[strategy] ?? ""}
        {strategy !== "none" &&
          ". Running sends your hand-written diff, commit subjects and spec text to the selected CLI provider; excluded, generated, bulk and sensitive files are never sent."}
      </p>
      <div className="mt-2 flex justify-end">
        <button
          type="button"
          onClick={onRerun}
          disabled={runDisabled}
          className="rounded bg-sky-600 px-3 py-1 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
        >
          {analysisRunning ? "Analyzing…" : runButtonLabel}
        </button>
      </div>
      {workflow && (
        <div className="mt-3">
          <AnalysisProgressTree workflow={workflow} compact />
        </div>
      )}
      {activityLogs.length > 0 && (
        <>
          <div className="mt-3 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Activity</div>
          <div
            ref={activityLogRef}
            data-testid="analysis-activity-log"
            className="mt-1 max-h-40 overflow-y-auto rounded border border-slate-200 bg-slate-50 p-2 font-mono text-[11px] leading-relaxed text-slate-700"
          >
            {activityLogs.map((entry, idx) => (
              <div key={`${idx}-${entry}`} className="break-words">
                {entry}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
