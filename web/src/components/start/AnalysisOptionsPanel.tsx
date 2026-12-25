import type { FolderNode } from "../../lib/fileTree";
import type { StartApi } from "../../lib/startApi";
import type { PreviewFileItem, StartContext, StartOptions, StartPreview } from "../../types/start";
import { ExcludePresets } from "../ui/ExcludePresets";
import { IconFilter, IconGitBranch, IconRefresh, IconSparkles, IconZap } from "../ui/Icons";
import { ModelPicker } from "../ui/ModelPicker";
import { ExcludeFileTree } from "./ExcludeFileTree";
import { parseSpecs, resolveProvider, sendText, type PreviewResult } from "./startHelpers";

export interface AnalysisOptionsPanelProps {
  context: StartContext | null;
  options: StartOptions;
  onUpdateOptions: (updater: (prev: StartOptions) => StartOptions) => void;
  isAi: boolean;
  providerName: string | null;
  current: PreviewResult | null;
  sameTargetPreview: StartPreview | null;
  hasTarget: boolean;
  allExcluded: boolean;
  excludeText: string;
  onExcludeTextChange: (text: string) => void;
  excludeGlobs: string[];
  filesOpen: boolean;
  onToggleFilesOpen: () => void;
  busy: boolean;
  failed: boolean;
  previewFiles: PreviewFileItem[];
  excludedFileCount: number;
  previewUpdating: boolean;
  multiRepoPreview: boolean;
  onToggleFileExcluded: (file: PreviewFileItem) => void;
  onToggleFolderExcluded: (folder: FolderNode<PreviewFileItem>, exclude: boolean) => void;
  onOnlyFile?: (file: PreviewFileItem) => void;
  onSetAllExcluded?: (excludeAll: boolean) => void;
  onInspectFile: (file: PreviewFileItem) => void;
  specText: string;
  onSpecTextChange: (text: string) => void;
  fetchModels: StartApi["getProviderModels"];
}

/** Analysis mode, file exclusion filters/tree, and advanced strategy/provider options. */
export function AnalysisOptionsPanel({
  context,
  options,
  onUpdateOptions,
  isAi,
  providerName,
  current,
  sameTargetPreview,
  hasTarget,
  allExcluded,
  excludeText,
  onExcludeTextChange,
  excludeGlobs,
  filesOpen,
  onToggleFilesOpen,
  busy,
  failed,
  previewFiles,
  excludedFileCount,
  previewUpdating,
  multiRepoPreview,
  onToggleFileExcluded,
  onToggleFolderExcluded,
  onOnlyFile,
  onSetAllExcluded,
  onInspectFile,
  specText,
  onSpecTextChange,
  fetchModels,
}: AnalysisOptionsPanelProps) {
  return (
    <section aria-label="Analysis" className="space-y-3 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-3.5 shadow-2xs">
      <div className="space-y-2 text-xs text-slate-800">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label
            htmlFor="start-strategy"
            className="text-[11px] font-semibold uppercase tracking-wide text-slate-500"
          >
            Strategy
          </label>
          <select
            id="start-strategy"
            value={options.strategy}
            onChange={(e) => {
              const next = e.target.value;
              onUpdateOptions((o) => ({
                ...o,
                strategy: next,
                ...(next !== "none" && !resolveProvider(context, o.provider)
                  ? { provider: "auto" }
                  : {}),
              }));
            }}
            className="sr-only"
          >
            <option
              value="digest-ai"
              disabled={!providerName && !context?.auto_provider}
            >
              digest-ai — AI story ({providerName ?? "no provider installed"})
            </option>
            <option
              value="ast-hybrid"
              disabled={!providerName && !context?.auto_provider}
            >
              ast-hybrid — AST + AI story ({providerName ?? "no provider installed"})
            </option>
            <option value="none">none — Offline grouping</option>
          </select>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {(
            [
              {
                value: "digest-ai",
                title: "AI Story",
                desc: "Chapters, risk tags & decisions",
                Icon: IconSparkles,
                disabled: !providerName && !context?.auto_provider,
              },
              {
                value: "ast-hybrid",
                title: "AST + AI",
                desc: "Local symbol graph + story",
                Icon: IconGitBranch,
                disabled: !providerName && !context?.auto_provider,
              },
              {
                value: "none",
                title: "Offline",
                desc: "Zero tokens, stays on disk",
                Icon: IconZap,
                disabled: false,
              },
            ] as const
          ).map(({ value, title, desc, Icon, disabled }) => {
            const active = options.strategy === value;
            return (
              <button
                key={value}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                onClick={() =>
                  onUpdateOptions((o) => ({
                    ...o,
                    strategy: value,
                    ...(value !== "none" && !resolveProvider(context, o.provider)
                      ? { provider: "auto" }
                      : {}),
                  }))
                }
                className={`rounded-lg border p-2.5 text-left transition disabled:cursor-not-allowed disabled:opacity-45 ${
                  active
                    ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)] ring-1 ring-[var(--hw-accent)]"
                    : "border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-800 hover:bg-[var(--hw-subtle)]"
                }`}
              >
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span>{title}</span>
                </div>
                <div className="mt-0.5 text-[11px] opacity-80">{desc}</div>
              </button>
            );
          })}
        </div>
      </div>
      {isAi && (
        <p className="text-[11px] leading-relaxed text-slate-600" data-testid="send-summary">
          {current?.error
            ? `Could not prepare the summary: ${current.error}`
            : current?.data
            ? sendText(current.data, providerName, Boolean(options.intent?.trim()))
            : sameTargetPreview
            ? `${sendText(sameTargetPreview, providerName, Boolean(options.intent?.trim()))} (updating…)`
            : hasTarget
            ? "Preparing what would be sent…"
            : "Pick something to review to see what would be sent."}
        </p>
      )}
      {allExcluded && (
        <p role="alert" className="text-xs text-rose-700">
          All changed files match your exclude filters — include at least one file to start.
        </p>
      )}

      <div className="space-y-2 border-t border-slate-100 pt-2.5 text-xs">
        <div className="grid grid-cols-[7rem_1fr] items-start gap-x-2">
          <label htmlFor="start-excludes" className="pt-1.5 text-slate-600">
            Exclude files
          </label>
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="start-excludes"
                aria-label="Exclude globs"
                value={excludeText}
                onChange={(e) => onExcludeTextChange(e.target.value)}
                placeholder="*.snap, docs/**, !docs/README.md"
                className="min-w-[14rem] flex-1 rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs text-slate-900 placeholder:text-slate-400"
              />
              <ExcludePresets
                patterns={excludeGlobs}
                onChange={(next) => onExcludeTextChange(next.join(", "))}
              />
              <button
                type="button"
                onClick={onToggleFilesOpen}
                disabled={!hasTarget || busy || failed}
                aria-expanded={filesOpen}
                aria-label={filesOpen ? "Hide file list" : "Filter files"}
                title={filesOpen ? "Hide file list" : "Browse & exclude individual files"}
                className={`inline-flex h-7 items-center gap-1 rounded border px-2 text-xs transition disabled:opacity-40 ${
                  filesOpen
                    ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
                    : "border-[var(--hw-border)] bg-[var(--hw-subtle)] text-slate-700 hover:bg-[var(--hw-card)]"
                }`}
              >
                <IconFilter className="h-3.5 w-3.5" />
                {previewFiles.length > 0 && (
                  <span className="font-mono text-[11px]">
                    {previewFiles.length - excludedFileCount}/{previewFiles.length}
                  </span>
                )}
              </button>
            </div>
          </div>
        </div>

        {filesOpen && (
          <div className="relative max-h-[420px] overflow-y-auto rounded-lg border border-[var(--hw-border)] bg-[var(--hw-canvas)] p-2.5">
            {previewUpdating && (
              <span
                role="status"
                aria-label="Syncing preview"
                title="Syncing preview…"
                className="pointer-events-none absolute right-2 top-2 z-10 inline-flex h-6 w-6 items-center justify-center rounded-full border border-[var(--hw-border)] bg-[var(--hw-card)]/95 text-[var(--hw-accent-text)] shadow-xs"
              >
                <IconRefresh className="h-3.5 w-3.5 animate-spin" />
              </span>
            )}
            {!sameTargetPreview && !current?.data ? (
              <div className="text-[11px] text-slate-500">Loading changed files…</div>
            ) : current?.error ? (
              <div className="text-[11px] text-rose-700">{current.error}</div>
            ) : previewFiles.length === 0 ? (
              <div className="text-[11px] text-slate-500">No files returned for this selection.</div>
            ) : (
              <ExcludeFileTree
                files={previewFiles}
                multiRepo={multiRepoPreview}
                onToggleFile={onToggleFileExcluded}
                onToggleFolder={onToggleFolderExcluded}
                onOnlyFile={onOnlyFile}
                onSetAllExcluded={onSetAllExcluded}
                onInspectFile={onInspectFile}
              />
            )}
          </div>
        )}
      </div>

      <details className="text-xs text-slate-700">
        <summary className="cursor-pointer text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          Options
        </summary>
        <div className="mt-2 grid grid-cols-[7rem_1fr] items-center gap-x-2 gap-y-2">
          <label htmlFor="start-specs" className="text-slate-600">Spec files</label>
          <input
            id="start-specs"
            value={specText}
            onChange={(e) => {
              const text = e.target.value;
              onSpecTextChange(text);
              onUpdateOptions((o) => ({ ...o, spec_paths: parseSpecs(text) }));
            }}
            placeholder="/path/to/plan.md, /path/to/spec.md"
            className="rounded border border-slate-300 bg-white px-2 py-1 font-mono text-slate-900 placeholder:text-slate-400"
          />
          <label htmlFor="start-intent" className="text-slate-600">Intent</label>
          <input
            id="start-intent"
            value={options.intent ?? ""}
            onChange={(e) => onUpdateOptions((o) => ({ ...o, intent: e.target.value || null }))}
            className="rounded border border-slate-300 bg-white px-2 py-1 text-slate-900"
          />
          <label htmlFor="start-provider" className="text-slate-600">Provider</label>
          <select
            id="start-provider"
            value={options.provider ?? "auto"}
            disabled={!isAi}
            onChange={(e) => onUpdateOptions((o) => ({ ...o, provider: e.target.value }))}
            className="rounded border border-slate-300 bg-white px-2 py-1 text-slate-900 disabled:opacity-50"
          >
            <option value="auto">auto{context?.auto_provider ? ` (${context.auto_provider})` : ""}</option>
            {(context?.providers ?? []).map((p) => (
              <option key={p.name} value={p.name} disabled={!p.available}>
                {p.name}
                {p.available ? "" : " (not installed)"}
              </option>
            ))}
          </select>
          <label htmlFor="start-model" className="pt-1.5 text-slate-600">Model</label>
          <ModelPicker
            id="start-model"
            compact
            provider={isAi ? (options.provider ?? "auto") : null}
            value={options.model ?? ""}
            disabled={!isAi}
            fetchModels={fetchModels}
            onChange={(m) => onUpdateOptions((o) => ({ ...o, model: m || null }))}
          />
        </div>
      </details>
    </section>
  );
}
