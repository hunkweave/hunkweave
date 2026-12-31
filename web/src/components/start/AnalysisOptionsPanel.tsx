import type { FolderNode } from "../../lib/fileTree";
import type { StartApi } from "../../lib/startApi";
import type { PreviewFileItem, StartContext, StartOptions, StartPreview } from "../../types/start";
import { Disclosure, InlineAlert, Input, LoadingState, RadioGroup, Select, Spinner } from "../ui";
import { ExcludePresets } from "../ui/ExcludePresets";
import { IconFilter, IconGitBranch, IconLayers, IconZap } from "../ui/Icons";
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
    <section aria-label="Analysis" className="space-y-3 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-3.5">
      <div className="space-y-2 text-xs text-[var(--hw-text)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span
            id="start-strategy-label"
            className="text-[11px] font-semibold uppercase tracking-wide text-[var(--hw-muted)]"
          >
            Strategy
          </span>
        </div>

        <RadioGroup
          variant="cards"
          ariaLabelledBy="start-strategy-label"
          value={options.strategy}
          onChange={(next) =>
            onUpdateOptions((o) => ({
              ...o,
              strategy: next,
              ...(next !== "none" && !resolveProvider(context, o.provider)
                ? { provider: "auto" }
                : {}),
            }))
          }
          options={[
            {
              value: "digest-ai",
              label: "AI Story",
              description: "Chapters, risk tags & decisions",
              icon: <IconLayers className="h-3.5 w-3.5 shrink-0" />,
              disabled: !providerName && !context?.auto_provider,
            },
            {
              value: "ast-hybrid",
              label: "AST + AI",
              description: "Local symbol graph + story",
              icon: <IconGitBranch className="h-3.5 w-3.5 shrink-0" />,
              disabled: !providerName && !context?.auto_provider,
            },
            {
              value: "none",
              label: "Offline",
              description: "Zero tokens, stays on disk",
              icon: <IconZap className="h-3.5 w-3.5 shrink-0" />,
              disabled: false,
            },
          ]}
        />
      </div>
      {isAi && (
        <p className="text-[11px] leading-relaxed text-[var(--hw-text-secondary)]" data-testid="send-summary">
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
        <InlineAlert tone="danger">
          All changed files match your exclude filters — include at least one file to start.
        </InlineAlert>
      )}

      <div className="space-y-2 border-t border-[var(--hw-border)] pt-2.5 text-xs">
        <div className="grid grid-cols-[7rem_1fr] items-start gap-x-2">
          <label htmlFor="start-excludes" className="pt-1.5 text-[var(--hw-text-secondary)]">
            Exclude files
          </label>
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="start-excludes"
                aria-label="Exclude globs"
                mono
                value={excludeText}
                onChange={(e) => onExcludeTextChange(e.target.value)}
                placeholder="*.snap, docs/**, !docs/README.md"
                className="min-w-[14rem] flex-1"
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
                className={`inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs transition disabled:opacity-40 ${
                  filesOpen
                    ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
                    : "border-[var(--hw-border)] bg-[var(--hw-subtle)] text-[var(--hw-text-secondary)] hover:bg-[var(--hw-card)]"
                }`}
              >
                <IconFilter className="h-3.5 w-3.5" />
                {previewFiles.length > 0 && (
                  <span className="font-mono text-[11px] tabular-nums">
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
                className="pointer-events-none absolute right-2 top-2 z-10 inline-flex h-6 w-6 items-center justify-center rounded-full border border-[var(--hw-border)] bg-[var(--hw-card)]/95 text-[var(--hw-accent-text)]"
              >
                <Spinner size="xs" />
              </span>
            )}
            {!sameTargetPreview && !current?.data ? (
              <LoadingState label="Loading changed files…" inline />
            ) : current?.error ? (
              <div className="text-[11px] text-[var(--hw-danger-text)]">{current.error}</div>
            ) : previewFiles.length === 0 ? (
              <div className="text-[11px] text-[var(--hw-muted)]">No files returned for this selection.</div>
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

      <Disclosure title="Options" className="text-xs text-[var(--hw-text-secondary)]">
        <div className="mt-2 grid grid-cols-[7rem_1fr] items-center gap-x-2 gap-y-2 pb-1">
          <label htmlFor="start-specs" className="text-[var(--hw-text-secondary)]">Spec files</label>
          <Input
            id="start-specs"
            mono
            value={specText}
            onChange={(e) => {
              const text = e.target.value;
              onSpecTextChange(text);
              onUpdateOptions((o) => ({ ...o, spec_paths: parseSpecs(text) }));
            }}
            placeholder="/path/to/plan.md, /path/to/spec.md"
          />
          <label htmlFor="start-intent" className="text-[var(--hw-text-secondary)]">Intent</label>
          <Input
            id="start-intent"
            value={options.intent ?? ""}
            onChange={(e) => onUpdateOptions((o) => ({ ...o, intent: e.target.value || null }))}
          />
          <label htmlFor="start-provider" className="text-[var(--hw-text-secondary)]">Provider</label>
          <Select
            id="start-provider"
            value={options.provider ?? "auto"}
            disabled={!isAi}
            onChange={(next) => onUpdateOptions((o) => ({ ...o, provider: next }))}
            options={[
              {
                value: "auto",
                label: `auto${context?.auto_provider ? ` (${context.auto_provider})` : ""}`,
              },
              ...(context?.providers ?? []).map((p) => ({
                value: p.name,
                label: `${p.name}${p.available ? "" : " (not installed)"}`,
                disabled: !p.available,
              })),
            ]}
          />
          <label htmlFor="start-model" className="pt-1.5 text-[var(--hw-text-secondary)]">Model</label>
          <ModelPicker
            id="start-model"
            compact
            showEffortCaption
            provider={isAi ? (options.provider ?? "auto") : null}
            value={options.model ?? ""}
            effort={options.effort ?? null}
            disabled={!isAi}
            fetchModels={fetchModels}
            onChange={(m) => onUpdateOptions((o) => ({ ...o, model: m || null }))}
            onEffortChange={(e) => onUpdateOptions((o) => ({ ...o, effort: e }))}
          />
        </div>
      </Disclosure>
    </section>
  );
}
