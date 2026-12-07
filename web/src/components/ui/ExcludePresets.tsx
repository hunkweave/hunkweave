import type { ComponentType } from "react";
import {
  IconBook,
  IconCpu,
  IconDatabase,
  IconFlask,
  IconSettings,
  IconTrash,
  type IconProps,
} from "./Icons";

export interface ExcludePreset {
  token: string;
  title: string;
  Icon: ComponentType<IconProps>;
}

export const EXCLUDE_PRESETS: ExcludePreset[] = [
  {
    token: "@generated",
    title: "Exclude generated code (@generated)",
    Icon: IconCpu,
  },
  {
    token: "@bulk",
    title: "Exclude bulk/lock/snapshot data (@bulk)",
    Icon: IconDatabase,
  },
  {
    token: "@tests",
    title: "Exclude test files (@tests)",
    Icon: IconFlask,
  },
  {
    token: "@docs",
    title: "Exclude docs & markdown (@docs)",
    Icon: IconBook,
  },
  {
    token: "@config",
    title: "Exclude config files (@config)",
    Icon: IconSettings,
  },
];

interface ExcludePresetsProps {
  patterns: string[];
  onChange: (nextPatterns: string[]) => void;
  disabled?: boolean;
}

export function ExcludePresets({ patterns, onChange, disabled = false }: ExcludePresetsProps) {
  const normalized = patterns.map((p) => p.trim()).filter(Boolean);
  const toggleToken = (token: string) => {
    const active = normalized.some((p) => p.toLowerCase() === token);
    if (active) {
      onChange(normalized.filter((p) => p.toLowerCase() !== token));
    } else {
      onChange([...normalized, token]);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Quick exclude categories">
      {EXCLUDE_PRESETS.map(({ token, title, Icon }) => {
        const active = normalized.some((p) => p.toLowerCase() === token);
        return (
          <button
            key={token}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            aria-label={title}
            title={title}
            onClick={() => toggleToken(token)}
            className={`inline-flex h-7 w-7 items-center justify-center rounded border transition-colors disabled:opacity-50 ${
              active
                ? "border-amber-400 bg-amber-50 text-amber-800 hover:bg-amber-100"
                : "border-slate-300 bg-white text-slate-600 hover:bg-slate-100 hover:text-slate-900"
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
          </button>
        );
      })}
      {normalized.length > 0 && (
        <button
          type="button"
          disabled={disabled}
          aria-label="Clear exclusion filters"
          title="Clear all exclude patterns & presets"
          onClick={() => onChange([])}
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-300 bg-white text-slate-500 hover:border-red-300 hover:bg-red-50 hover:text-red-700 disabled:opacity-50"
        >
          <IconTrash className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}
