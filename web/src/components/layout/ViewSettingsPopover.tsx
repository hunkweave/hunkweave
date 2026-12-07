import type { MinimapStyle } from "../../lib/diff";

export interface ViewSettings {
  minimapEnabled: boolean;
  minimapStyle: MinimapStyle;
  ribbonFullFile: boolean;
}

export interface ViewSettingsPopoverProps {
  settings: ViewSettings;
  onChange: (next: ViewSettings) => void;
}

/** Global configuration dropdown for diff minimap display, style, and Ribbon context mode. */
export function ViewSettingsPopover({ settings, onChange }: ViewSettingsPopoverProps) {
  return (
    <div
      id="view-settings-popover"
      data-testid="view-settings-popover"
      popover="auto"
      className="ds-popover w-72 p-3 text-xs"
    >
      <div className="font-semibold text-slate-900">Diff view settings</div>
      <div className="mt-2.5 space-y-3">
        <label className="flex cursor-pointer items-center justify-between gap-2">
          <span>
            <span className="block font-medium text-slate-800">File minimap</span>
            <span className="block text-[11px] text-slate-500">Show change overview beside diffs</span>
          </span>
          <input
            type="checkbox"
            aria-label="Show file minimap"
            checked={settings.minimapEnabled}
            onChange={(e) => onChange({ ...settings, minimapEnabled: e.target.checked })}
            className="h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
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
              disabled={!settings.minimapEnabled}
              aria-pressed={settings.minimapStyle === "ruler"}
              onClick={() => onChange({ ...settings, minimapStyle: "ruler" })}
              className={`rounded px-2 py-1 font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                settings.minimapStyle === "ruler"
                  ? "bg-white text-slate-900 shadow-2xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Overview ruler
            </button>
            <button
              type="button"
              disabled={!settings.minimapEnabled}
              aria-pressed={settings.minimapStyle === "code"}
              onClick={() => onChange({ ...settings, minimapStyle: "code" })}
              className={`rounded px-2 py-1 font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                settings.minimapStyle === "code"
                  ? "bg-white text-slate-900 shadow-2xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Code minimap
            </button>
          </div>
        </div>

        <label className="flex cursor-pointer items-center justify-between gap-2 border-t border-slate-200 pt-2.5">
          <span>
            <span className="block font-medium text-slate-800">Full file in Ribbon</span>
            <span className="block text-[11px] text-slate-500">
              {settings.ribbonFullFile
                ? "Showing all unchanged lines"
                : "Collapsing unchanged sections"}
            </span>
          </span>
          <input
            type="checkbox"
            aria-label="Show full file in Ribbon"
            checked={settings.ribbonFullFile}
            onChange={(e) => onChange({ ...settings, ribbonFullFile: e.target.checked })}
            className="h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
          />
        </label>
      </div>
    </div>
  );
}
