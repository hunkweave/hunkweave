import { useEffect, useState, type RefObject } from "react";
import type { HunkweaveApi } from "../../lib/api";
import type { MinimapStyle } from "../../lib/diff";
import { parseExcludeInput } from "../../lib/exclude";
import { useTheme, type ThemePreference } from "../../lib/theme";
import {
  AnalysisProgressTree,
  type AnalysisWorkflowState,
} from "../analysis/AnalysisProgressTree";
import { ExcludePresets } from "../ui/ExcludePresets";
import { ExcludeFileTree } from "../start/ExcludeFileTree";
import { matchesLocalExclude } from "../start/startHelpers";
import type { FileEntry } from "../../types/api";
import type { PreviewFileItem } from "../../types/start";
import type { FolderNode } from "../../lib/fileTree";
import { CliUpdateSection } from "../ui/CliUpdateSection";
import { AccentPicker } from "../settings/AccentPicker";
import { BuiltInPromptsModal } from "../settings/BuiltInPromptsModal";
import {
  IconBook,
  IconCode,
  IconCpu,
  IconDatabase,
  IconEye,
  IconEyeOff,
  IconFile,
  IconHelp,
  IconSliders,
  IconSparkles,
} from "../ui/Icons";
import { ModelPicker } from "../ui/ModelPicker";

const RUNTIME_PROVIDERS = ["auto", "claude", "codex", "agy", "copilot"] as const;
const STRATEGIES = ["digest-ai", "ast-hybrid", "none"] as const;
const ANALYSIS_PROVIDERS = ["auto", "claude", "codex", "agy", "copilot", "none"] as const;

const STRATEGY_HELP: Record<string, string> = {
  "digest-ai": "AI reads compact digests of every hand-written hunk (any language)",
  "ast-hybrid": "Static import graph for Rust/TS/JS, AI narrates the chapters",
  none: "Offline: group by repository and file role, no AI",
};

export interface ViewSettings {
  minimapEnabled: boolean;
  minimapStyle: MinimapStyle;
  ribbonFullFile: boolean;
}

export interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  minimapEnabled: boolean;
  minimapStyle: MinimapStyle;
  ribbonFullFile: boolean;
  onChangeViewSettings: (next: ViewSettings) => void;
  nativeDiffAvailable?: boolean;
  diffSurface?: "web" | "native";
  onChangeDiffSurface?: (mode: "web" | "native") => void;
  hideReviewed: boolean;
  onToggleHideReviewed: () => void;
  ignoreWhitespace?: boolean;
  onToggleIgnoreWhitespace?: () => void;
  markdownPreview: boolean;
  onToggleMarkdownPreview: () => void;
  runtimeProvider: string;
  onRuntimeProviderChange: (provider: string) => void;
  runtimeModel: string;
  onRuntimeModelChange: (model: string) => void;
  fetchModels: HunkweaveApi["getProviderModels"];
  activityLogRef: RefObject<HTMLDivElement | null>;
  strategy: string;
  onStrategyChange: (strategy: string) => void;
  provider: string;
  onProviderChange: (provider: string) => void;
  model: string;
  onModelChange: (model: string) => void;
  excludeGlobsInput: string;
  onExcludeGlobsInputChange: (value: string) => void;
  ledgerFiles?: FileEntry[];
  multiRepo?: boolean;
  appliedExcludeGlobs?: string[];
  fileFiltersDefaultOpen?: boolean;
  analysisRunning: boolean;
  analysisError: string | null;
  analysisChip: string;
  runDisabled: boolean;
  runButtonLabel: string;
  onRerun: () => void;
  workflow: AnalysisWorkflowState | null;
  activityLogs: string[];
  onOpenCodebaseMap?: () => void;
  onOpenContextHealth?: () => void;
  onOpenHelp?: () => void;
}

/** Slide-over settings drawer for diff display, Markdown defaults, runtime AI models, and story analysis. */
export function SettingsDrawer({
  open,
  onClose,
  minimapEnabled,
  minimapStyle,
  ribbonFullFile,
  onChangeViewSettings,
  nativeDiffAvailable = false,
  diffSurface = "web",
  onChangeDiffSurface,
  hideReviewed,
  onToggleHideReviewed,
  ignoreWhitespace = false,
  onToggleIgnoreWhitespace,
  markdownPreview,
  onToggleMarkdownPreview,
  runtimeProvider,
  onRuntimeProviderChange,
  runtimeModel,
  onRuntimeModelChange,
  fetchModels,
  activityLogRef,
  strategy,
  onStrategyChange,
  provider,
  onProviderChange,
  model,
  onModelChange,
  excludeGlobsInput,
  onExcludeGlobsInputChange,
  ledgerFiles = [],
  multiRepo = false,
  appliedExcludeGlobs = [],
  fileFiltersDefaultOpen = false,
  analysisRunning,
  analysisError,
  analysisChip,
  runDisabled,
  runButtonLabel,
  onRerun,
  workflow,
  activityLogs,
  onOpenCodebaseMap,
  onOpenContextHealth,
  onOpenHelp,
}: SettingsDrawerProps) {
  const { preference: themePreference, setPreference: setThemePreference } = useTheme();
  const [promptsOpen, setPromptsOpen] = useState(false);
  const [fileTreeOpen, setFileTreeOpen] = useState(fileFiltersDefaultOpen);
  useEffect(() => {
    if (open && fileFiltersDefaultOpen) {
      setFileTreeOpen(true);
    }
  }, [open, fileFiltersDefaultOpen]);
  useEffect(() => {
    if (!open || promptsOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, promptsOpen, onClose]);

  if (!open) return null;

  const runtimeProviderChoices =
    runtimeProvider && !(RUNTIME_PROVIDERS as readonly string[]).includes(runtimeProvider)
      ? [runtimeProvider, ...RUNTIME_PROVIDERS]
      : [...RUNTIME_PROVIDERS];

  const analysisProviderChoices =
    provider && !(ANALYSIS_PROVIDERS as readonly string[]).includes(provider)
      ? [provider, ...ANALYSIS_PROVIDERS]
      : [...ANALYSIS_PROVIDERS];

  return (
    <div className="fixed inset-0 z-40">
      <div
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 bg-slate-900/20 backdrop-blur-[1px]"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        data-testid="settings-drawer"
        className="fixed inset-y-0 right-0 z-50 flex w-96 max-w-[92vw] flex-col border-l border-slate-200 bg-white shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-3">
          <div className="flex items-center gap-2">
            <IconSliders className="h-4 w-4 text-slate-700" />
            <h2 className="text-sm font-semibold text-slate-900">Settings</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="rounded border border-slate-300 bg-white px-2 py-0.5 text-xs text-slate-700 hover:bg-slate-100"
          >
            Esc
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 text-xs">
          <section className="space-y-3">
            <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              Diff &amp; Display
            </h3>

            <div>
              <div className="mb-1 text-[11px] font-medium text-slate-700">Theme</div>
              <div
                role="group"
                aria-label="Theme"
                className="grid grid-cols-3 overflow-hidden rounded border border-slate-300 bg-slate-100 p-0.5 text-[11px]"
              >
                {(
                  [
                    ["auto", "Auto"],
                    ["light", "Light"],
                    ["dark", "Dark"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={themePreference === value}
                    onClick={() => setThemePreference(value as ThemePreference)}
                    className={`rounded px-2 py-1 font-medium transition ${
                      themePreference === value
                        ? "bg-white text-slate-900 shadow-2xs"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <AccentPicker />

            {nativeDiffAvailable && onChangeDiffSurface && (
              <div>
                <div className="mb-1 text-[11px] font-medium text-slate-700">Diff surface</div>
                <div
                  data-testid="diff-surface-toggle"
                  role="group"
                  aria-label="Diff surface"
                  className="grid grid-cols-2 overflow-hidden rounded border border-slate-300 bg-slate-100 p-0.5 text-[11px]"
                >
                  <button
                    type="button"
                    aria-pressed={diffSurface === "web"}
                    onClick={() => onChangeDiffSurface("web")}
                    className={`rounded px-2 py-1 font-medium transition ${
                      diffSurface === "web"
                        ? "bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)] shadow-2xs"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    Web Cockpit
                  </button>
                  <button
                    type="button"
                    aria-pressed={diffSurface === "native"}
                    onClick={() => onChangeDiffSurface("native")}
                    className={`rounded px-2 py-1 font-medium transition ${
                      diffSurface === "native"
                        ? "bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)] shadow-2xs"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    Native IDE Diff
                  </button>
                </div>
                <p className="mt-1 text-[10.5px] text-slate-500">
                  {diffSurface === "native"
                    ? "Embeds IntelliJ's native diff editor beside Hunkweave's Chapters & AI dock."
                    : "Uses Hunkweave's multi-file chapter diff with folding, hover docs, and inline peek."}
                </p>
              </div>
            )}

            <label className="flex cursor-pointer items-center justify-between gap-2">
              <span>
                <span className="block font-medium text-slate-800">File minimap</span>
                <span className="block text-[11px] text-slate-500">
                  Show change overview beside diffs
                </span>
              </span>
              <input
                type="checkbox"
                aria-label="Show file minimap"
                checked={minimapEnabled}
                onChange={(e) =>
                  onChangeViewSettings({
                    minimapEnabled: e.target.checked,
                    minimapStyle,
                    ribbonFullFile,
                  })
                }
                className="h-4 w-4 shrink-0 rounded border-slate-300 accent-[var(--hw-accent)]"
              />
            </label>

            <div>
              <div className="mb-1 text-[11px] font-medium text-slate-700">Minimap style</div>
              <div
                role="group"
                aria-label="Minimap style"
                className="grid grid-cols-2 overflow-hidden rounded border border-slate-300 bg-slate-100 p-0.5 text-[11px]"
              >
                <button
                  type="button"
                  disabled={!minimapEnabled}
                  aria-pressed={minimapStyle === "ruler"}
                  onClick={() =>
                    onChangeViewSettings({
                      minimapEnabled,
                      minimapStyle: "ruler",
                      ribbonFullFile,
                    })
                  }
                  className={`rounded px-2 py-1 font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                    minimapStyle === "ruler"
                      ? "bg-white text-slate-900 shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Overview ruler
                </button>
                <button
                  type="button"
                  disabled={!minimapEnabled}
                  aria-pressed={minimapStyle === "code"}
                  onClick={() =>
                    onChangeViewSettings({
                      minimapEnabled,
                      minimapStyle: "code",
                      ribbonFullFile,
                    })
                  }
                  className={`rounded px-2 py-1 font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                    minimapStyle === "code"
                      ? "bg-white text-slate-900 shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Code minimap
                </button>
              </div>
            </div>

            <label className="flex cursor-pointer items-center justify-between gap-2 pt-1">
              <span>
                <span className="block font-medium text-slate-800">Full file in Ribbon</span>
                <span className="block text-[11px] text-slate-500">
                  {ribbonFullFile
                    ? "Showing all unchanged lines"
                    : "Collapsing unchanged sections"}
                </span>
              </span>
              <input
                type="checkbox"
                aria-label="Show full file in Ribbon"
                checked={ribbonFullFile}
                onChange={(e) =>
                  onChangeViewSettings({
                    minimapEnabled,
                    minimapStyle,
                    ribbonFullFile: e.target.checked,
                  })
                }
                className="h-4 w-4 shrink-0 rounded border-slate-300 accent-[var(--hw-accent)]"
              />
            </label>

            <div className="flex items-center justify-between gap-2 border-t border-slate-100 pt-2.5">
              <span>
                <span className="block font-medium text-slate-800">Hide reviewed hunks</span>
                <span className="block text-[11px] text-slate-500">
                  Focus only on unreviewed changes (h)
                </span>
              </span>
              <button
                type="button"
                aria-pressed={hideReviewed}
                aria-label={hideReviewed ? "Showing unreviewed only" : "Hide reviewed"}
                onClick={onToggleHideReviewed}
                title={
                  hideReviewed
                    ? "Showing unreviewed only (h to show all)"
                    : "Hide hunks you already reviewed (h)"
                }
                className={`inline-flex shrink-0 items-center gap-1.5 rounded border px-2.5 py-1 text-[11px] font-medium transition ${
                  hideReviewed
                    ? "border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100"
                    : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                }`}
              >
                {hideReviewed ? (
                  <>
                    <IconEyeOff className="h-3.5 w-3.5" />
                    <span>Hidden</span>
                  </>
                ) : (
                  <>
                    <IconEye className="h-3.5 w-3.5" />
                    <span>Visible</span>
                  </>
                )}
              </button>
            </div>

            {onToggleIgnoreWhitespace && (
              <label className="flex cursor-pointer items-center justify-between gap-2 border-t border-slate-100 pt-2.5">
                <span>
                  <span className="block font-medium text-slate-800">
                    Hide whitespace changes (-w)
                  </span>
                  <span className="block text-[11px] text-slate-500">
                    Ignore indentation and whitespace-only edits
                  </span>
                </span>
                <input
                  type="checkbox"
                  aria-label="Hide whitespace changes"
                  checked={ignoreWhitespace}
                  onChange={onToggleIgnoreWhitespace}
                  className="h-4 w-4 shrink-0 rounded border-slate-300 accent-[var(--hw-accent)]"
                />
              </label>
            )}
          </section>

          <section className="space-y-2.5 border-t border-slate-200 pt-4">
            <div className="flex items-center gap-1.5">
              <IconFile className="h-3.5 w-3.5 text-slate-500" />
              <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Markdown Files
              </h3>
            </div>
            <label className="flex cursor-pointer items-start justify-between gap-2">
              <span>
                <span className="block font-medium text-slate-800">
                  Preview rendered Markdown
                </span>
                <span className="mt-0.5 block text-[11px] leading-relaxed text-slate-500">
                  Render{" "}
                  <code className="rounded bg-slate-100 px-1 font-mono text-[10px]">.md</code>{" "}
                  files as formatted Markdown by default. You can still toggle Source/Preview per
                  file.
                </span>
              </span>
              <input
                type="checkbox"
                aria-label="Preview rendered Markdown"
                checked={markdownPreview}
                onChange={onToggleMarkdownPreview}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 accent-[var(--hw-accent)]"
              />
            </label>
          </section>

          <section className="space-y-3 border-t border-slate-200 pt-4">
            <div className="flex items-center gap-1.5">
              <IconCpu className="h-3.5 w-3.5 text-[var(--hw-accent-text)]" />
              <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                AI Model (Explain &amp; Summary)
              </h3>
            </div>
            <div className="space-y-2.5">
              <div className="space-y-1">
                <label
                  htmlFor="global-runtime-provider"
                  className="block text-[11px] font-medium text-slate-600"
                >
                  AI provider
                </label>
                <select
                  id="global-runtime-provider"
                  value={runtimeProvider || "auto"}
                  onChange={(e) => onRuntimeProviderChange(e.target.value)}
                  className="w-full min-w-0 rounded border border-slate-300 bg-white px-2 py-1 text-slate-900"
                >
                  {runtimeProviderChoices.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="global-runtime-model"
                  className="block text-[11px] font-medium text-slate-600"
                >
                  AI model
                </label>
                <ModelPicker
                  id="global-runtime-model"
                  compact
                  selectLabel="Pick runtime model"
                  provider={runtimeProvider && runtimeProvider !== "none" ? runtimeProvider : "auto"}
                  value={runtimeModel}
                  fetchModels={fetchModels}
                  onChange={onRuntimeModelChange}
                />
              </div>
            </div>
            <p className="text-[11px] leading-relaxed text-slate-500">
              Applies immediately to Explain, Ask chat, and File Summary without re-running story
              analysis.
            </p>
          </section>

          <section className="space-y-3 border-t border-slate-200 pt-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <IconSparkles className="h-3.5 w-3.5 text-[var(--hw-accent-text)]" />
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Story Analysis
                </h3>
              </div>
              <span
                className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                  analysisError
                    ? "border-rose-200 bg-rose-50 text-rose-800"
                    : "border-slate-200 bg-slate-50 text-slate-700"
                }`}
              >
                {analysisRunning && (
                  <span
                    aria-hidden="true"
                    className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--hw-accent)]"
                  />
                )}
                {analysisChip}
              </span>
            </div>

            <div className="space-y-2.5">
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <label htmlFor="ds-strategy" className="block text-[11px] font-medium text-slate-600">
                    Strategy
                  </label>
                  <select
                    id="ds-strategy"
                    value={strategy}
                    onChange={(e) => onStrategyChange(e.target.value)}
                    className="w-full min-w-0 rounded border border-slate-300 bg-white px-2 py-1 text-slate-900"
                  >
                    {STRATEGIES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <label htmlFor="ds-provider" className="block text-[11px] font-medium text-slate-600">
                    Provider
                  </label>
                  <select
                    id="ds-provider"
                    value={provider}
                    disabled={strategy === "none"}
                    onChange={(e) => onProviderChange(e.target.value)}
                    className="w-full min-w-0 rounded border border-slate-300 bg-white px-2 py-1 text-slate-900 disabled:opacity-50"
                  >
                    {analysisProviderChoices.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="space-y-1">
                <label htmlFor="ds-model" className="block text-[11px] font-medium text-slate-600">
                  Model
                </label>
                <ModelPicker
                  id="ds-model"
                  compact
                  selectLabel="Pick discovered model"
                  provider={strategy !== "none" ? provider : null}
                  value={model}
                  disabled={strategy === "none"}
                  fetchModels={fetchModels}
                  onChange={onModelChange}
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="ds-exclude" className="block text-[11px] font-medium text-slate-600">
                    Exclude
                  </label>
                  {(() => {
                    const current = parseExcludeInput(excludeGlobsInput);
                    const dirty =
                      current.length !== appliedExcludeGlobs.length ||
                      current.some((p, i) => p !== appliedExcludeGlobs[i]);
                    return dirty ? (
                      <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                        Unsaved filter changes
                      </span>
                    ) : null;
                  })()}
                </div>
                <input
                  id="ds-exclude"
                  type="text"
                  value={excludeGlobsInput}
                  onChange={(e) => onExcludeGlobsInputChange(e.target.value)}
                  placeholder="*.snap, docs/**, !docs/README.md"
                  aria-label="Exclude files or globs"
                  className="w-full min-w-0 rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs text-slate-900 placeholder:text-slate-400"
                />
                <ExcludePresets
                  patterns={parseExcludeInput(excludeGlobsInput)}
                  onChange={(next) => onExcludeGlobsInputChange(next.join(", "))}
                />
                {ledgerFiles.length > 0 && (() => {
                  const currentPatterns = parseExcludeInput(excludeGlobsInput);
                  const repoIds = new Set(ledgerFiles.map((f) => f.repo_id));
                  const previewItems: PreviewFileItem[] = ledgerFiles.map((f) => {
                    const base: PreviewFileItem = {
                      repo_id: f.repo_id,
                      repo_name: f.repo_id,
                      rel_path: f.rel_path,
                      noise: f.noise,
                      role: f.role,
                      is_sensitive: f.is_sensitive,
                      added: f.added_lines,
                      removed: f.removed_lines,
                      excluded: false,
                    };
                    return {
                      ...base,
                      excluded: matchesLocalExclude(base, currentPatterns, repoIds),
                    };
                  });
                  const includedCount = previewItems.filter((item) => !item.excluded).length;
                  const toggleFile = (item: PreviewFileItem) => {
                    const scoped = `${item.repo_id}:${item.rel_path}`;
                    const candidate = multiRepo ? scoped : item.rel_path;
                    const exactPos = new Set([item.rel_path, scoped]);
                    const negSet = new Set([`!${item.rel_path}`, `!${scoped}`, `${item.repo_id}:!${item.rel_path}`]);
                    if (item.excluded) {
                      const hadExact = currentPatterns.some((p) => exactPos.has(p));
                      const cleaned = currentPatterns.filter((p) => !exactPos.has(p) && !negSet.has(p));
                      const hasBroad = cleaned.some((p) => !p.startsWith("!") && (/[*?[\]]/.test(p) || p.startsWith("@")));
                      onExcludeGlobsInputChange((!hadExact || hasBroad ? [...cleaned, `!${candidate}`] : cleaned).join(", "));
                    } else {
                      const hadNeg = currentPatterns.some((p) => negSet.has(p));
                      const cleaned = currentPatterns.filter((p) => !negSet.has(p));
                      const hasBroad = cleaned.some((p) => !p.startsWith("!") && (/[*?[\]]/.test(p) || p.startsWith("@")));
                      onExcludeGlobsInputChange((hadNeg && hasBroad ? cleaned : [...cleaned, candidate]).join(", "));
                    }
                  };
                  const toggleFolder = (folder: FolderNode<PreviewFileItem>, exclude: boolean) => {
                    const prefix = folder.dirPath ? `${folder.dirPath}/**` : "**";
                    const scopedPrefix = multiRepo ? `${folder.repoId}:${prefix}` : prefix;
                    const target = exclude ? scopedPrefix : `!${scopedPrefix}`;
                    const cleaned = currentPatterns.filter(
                      (p) => p !== scopedPrefix && p !== `!${scopedPrefix}` && p !== prefix && p !== `!${prefix}`
                    );
                    onExcludeGlobsInputChange([...cleaned, target].join(", "));
                  };
                  const onlyFile = (item: PreviewFileItem) => {
                    const target = multiRepo ? `${item.repo_id}:${item.rel_path}` : item.rel_path;
                    onExcludeGlobsInputChange(`**, !${target}`);
                  };
                  const setAllExcluded = (excludeAll: boolean) => {
                    onExcludeGlobsInputChange(excludeAll ? "*" : "");
                  };
                  return (
                    <div className="pt-1">
                      <button
                        type="button"
                        aria-expanded={fileTreeOpen}
                        onClick={() => setFileTreeOpen((v) => !v)}
                        className="inline-flex w-full items-center justify-between rounded-md border border-[var(--hw-border)] bg-[var(--hw-subtle)] px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-[var(--hw-card)]"
                      >
                        <span>Browse &amp; filter files</span>
                        <span className="font-mono text-[10px] text-[var(--hw-accent-text)]">
                          {includedCount}/{previewItems.length} included
                        </span>
                      </button>
                      {fileTreeOpen && (
                        <div className="mt-1.5 max-h-64 overflow-y-auto rounded-md border border-[var(--hw-border)] bg-[var(--hw-canvas)] p-2">
                          <ExcludeFileTree
                            files={previewItems}
                            multiRepo={multiRepo}
                            onToggleFile={toggleFile}
                            onToggleFolder={toggleFolder}
                            onOnlyFile={onlyFile}
                            onSetAllExcluded={setAllExcluded}
                          />
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            </div>

            <p className="text-[11px] leading-relaxed text-slate-500">
              {STRATEGY_HELP[strategy] ?? ""}
              {strategy !== "none" &&
                ". Running sends your hand-written diff, commit subjects and spec text to the selected CLI provider; excluded, generated, bulk and sensitive files are never sent."}
            </p>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={onRerun}
                disabled={runDisabled}
                className="rounded-md bg-[var(--hw-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-50"
              >
                {analysisRunning ? "Analyzing…" : runButtonLabel}
              </button>
            </div>

            {workflow && <AnalysisProgressTree workflow={workflow} compact />}

            {activityLogs.length > 0 && (
              <div className="space-y-1">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Activity
                </div>
                <div
                  ref={activityLogRef}
                  data-testid="analysis-activity-log"
                  className="max-h-40 overflow-y-auto rounded border border-slate-200 bg-slate-50 p-2 font-mono text-[11px] leading-relaxed text-slate-700"
                >
                  {activityLogs.map((entry, idx) => (
                    <div key={`${idx}-${entry}`} className="break-words">
                      {entry}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          <section className="space-y-2 border-t border-slate-200 pt-4">
            <div className="flex items-center gap-1.5">
              <IconCode className="h-3.5 w-3.5 text-slate-500" />
              <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Built-in Prompts
              </h3>
            </div>
            <p className="text-[11px] leading-relaxed text-slate-500">
              View, customize, diff against defaults, or reset any prompt used for story analysis,
              summaries, Explain, Ask chat, and Agent Fix export.
            </p>
            <button
              type="button"
              onClick={() => setPromptsOpen(true)}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-3 py-1.5 text-xs font-medium text-[var(--hw-text)] transition hover:bg-[var(--hw-subtle)]"
            >
              <IconCode className="h-3.5 w-3.5 text-[var(--hw-accent-text)]" />
              Customize prompts…
            </button>
          </section>

          {(onOpenCodebaseMap || onOpenContextHealth || onOpenHelp) && (
            <section className="space-y-2 border-t border-slate-200 pt-4">
              <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Workspace &amp; Tools
              </h3>
              <div className="grid grid-cols-2 gap-1.5">
                {onOpenCodebaseMap && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenCodebaseMap();
                    }}
                    className="inline-flex items-center justify-center gap-1.5 rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-[var(--hw-subtle)]"
                  >
                    <IconDatabase className="h-3.5 w-3.5" />
                    <span>Codebase map</span>
                  </button>
                )}
                {onOpenContextHealth && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenContextHealth();
                    }}
                    className="inline-flex items-center justify-center gap-1.5 rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-[var(--hw-subtle)]"
                  >
                    <IconBook className="h-3.5 w-3.5" />
                    <span>Context health</span>
                  </button>
                )}
                {onOpenHelp && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenHelp();
                    }}
                    className="inline-flex items-center justify-center gap-1.5 rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-[var(--hw-subtle)]"
                  >
                    <IconHelp className="h-3.5 w-3.5" />
                    <span>Shortcuts</span>
                  </button>
                )}
              </div>
            </section>
          )}

          <CliUpdateSection open={open} />
        </div>
      </aside>
      <BuiltInPromptsModal open={promptsOpen} onClose={() => setPromptsOpen(false)} />
    </div>
  );
}
