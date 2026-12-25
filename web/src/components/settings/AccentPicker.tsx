import { ACCENT_OPTIONS, useTheme, type AccentPreference } from "../../lib/theme";

/** Compact 5-swatch selector for non-purple high-contrast Editorial Workbench accents. */
export function AccentPicker() {
  const { accent, resolved, setAccent } = useTheme();
  return (
    <div>
      <div className="mb-1 text-[11px] font-medium text-slate-700">Accent color</div>
      <div
        role="group"
        aria-label="Accent color"
        className="flex flex-wrap gap-1.5"
      >
        {ACCENT_OPTIONS.map((opt) => {
          const active = accent === opt.id;
          const dotColor = resolved === "dark" ? opt.swatchDark : opt.swatchLight;
          return (
            <button
              key={opt.id}
              type="button"
              aria-pressed={active}
              title={opt.label}
              onClick={() => setAccent(opt.id as AccentPreference)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                active
                  ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
                  : "border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 hover:bg-slate-100"
              }`}
            >
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/15"
                style={{ backgroundColor: dotColor }}
              />
              <span>{opt.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
