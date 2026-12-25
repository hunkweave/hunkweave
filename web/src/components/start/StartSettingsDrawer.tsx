import { useEffect, useState } from "react";
import type { MinimapStyle } from "../../lib/diff";
import { useTheme, type ThemePreference } from "../../lib/theme";
import { AccentPicker } from "../settings/AccentPicker";
import { BuiltInPromptsModal } from "../settings/BuiltInPromptsModal";
import { IconCode, IconEye, IconEyeOff, IconFile, IconSliders } from "../ui/Icons";
import { CliUpdateSection } from "../ui/CliUpdateSection";

function readPref(key: string): string | null {
  try {
    return window.localStorage.getItem(`hunkweave:${key}`);
  } catch {
    return null;
  }
}

function writePref(key: string, value: string): void {
  try {
    window.localStorage.setItem(`hunkweave:${key}`, value);
  } catch {
    // Ignore storage unavailability in sandboxed/test contexts.
  }
}

export interface StartSettingsDrawerProps {
  open: boolean;
  onClose: () => void;
}

/** Slide-over configuration drawer for Theme and global diff/display defaults on the Start screen. */
export function StartSettingsDrawer({ open, onClose }: StartSettingsDrawerProps) {
  const { preference: themePreference, setPreference: setThemePreference } = useTheme();
  const [minimapEnabled, setMinimapEnabled] = useState(() => readPref("minimap") !== "off");
  const [minimapStyle, setMinimapStyle] = useState<MinimapStyle>(() =>
    readPref("minimapStyle") === "code" ? "code" : "ruler"
  );
  const [ribbonFullFile, setRibbonFullFile] = useState(() => readPref("ribbonFullFile") === "on");
  const [hideReviewed, setHideReviewed] = useState(() => readPref("hideReviewed") === "1");
  const [markdownPreview, setMarkdownPreview] = useState(
    () => readPref("markdownPreview") === "on"
  );
  const [promptsOpen, setPromptsOpen] = useState(false);

  useEffect(() => {
    if (!open || promptsOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, promptsOpen, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50">
      <div
        className="fixed inset-0 bg-slate-900/25 backdrop-blur-[1px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        data-testid="start-settings-drawer"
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
                onChange={(e) => {
                  const next = e.target.checked;
                  setMinimapEnabled(next);
                  writePref("minimap", next ? "on" : "off");
                }}
                className="h-4 w-4 shrink-0 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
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
                  onClick={() => {
                    setMinimapStyle("ruler");
                    writePref("minimapStyle", "ruler");
                  }}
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
                  onClick={() => {
                    setMinimapStyle("code");
                    writePref("minimapStyle", "code");
                  }}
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
                onChange={(e) => {
                  const next = e.target.checked;
                  setRibbonFullFile(next);
                  writePref("ribbonFullFile", next ? "on" : "off");
                }}
                className="h-4 w-4 shrink-0 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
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
                onClick={() => {
                  const next = !hideReviewed;
                  setHideReviewed(next);
                  writePref("hideReviewed", next ? "1" : "0");
                }}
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
                onChange={(e) => {
                  const next = e.target.checked;
                  setMarkdownPreview(next);
                  writePref("markdownPreview", next ? "on" : "off");
                }}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
              />
            </label>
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

          <CliUpdateSection open={open} />
        </div>
      </aside>
      <BuiltInPromptsModal open={promptsOpen} onClose={() => setPromptsOpen(false)} />
    </div>
  );
}
