import { useSyncExternalStore } from "react";
import { getInitialIdeTheme, subscribeIdeTheme, type IdeThemeKind } from "./ideBridge";

export type ThemePreference = "auto" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type AccentPreference = "cobalt" | "teal" | "royal" | "copper" | "graphite";

export interface AccentOption {
  id: AccentPreference;
  label: string;
  swatchLight: string;
  swatchDark: string;
}

export const ACCENT_OPTIONS: readonly AccentOption[] = [
  { id: "cobalt", label: "Ocean Cobalt", swatchLight: "#0369a1", swatchDark: "#38bdf8" },
  { id: "teal", label: "Deep Teal", swatchLight: "#0f766e", swatchDark: "#2dd4bf" },
  { id: "royal", label: "Royal Blue", swatchLight: "#1d4ed8", swatchDark: "#60a5fa" },
  { id: "copper", label: "Burnt Copper", swatchLight: "#b45309", swatchDark: "#f59e0b" },
  { id: "graphite", label: "Graphite Ink", swatchLight: "#18181b", swatchDark: "#f4f4f5" },
] as const;

const THEME_STORAGE_KEY = "hunkweave:theme";
const ACCENT_STORAGE_KEY = "hunkweave:accent";

let currentPreference: ThemePreference = readStoredPreference();
let currentAccent: AccentPreference = readStoredAccent();
let ideHostTheme: IdeThemeKind | null = getInitialIdeTheme();
let systemDark = readSystemDark();
const listeners = new Set<() => void>();

function readStoredPreference(): ThemePreference {
  try {
    if (typeof window === "undefined" || !window.localStorage) return "auto";
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "auto") return raw;
  } catch {
    // Ignore storage unavailability in sandboxed/test contexts.
  }
  return "auto";
}

function readStoredAccent(): AccentPreference {
  try {
    if (typeof window === "undefined" || !window.localStorage) return "cobalt";
    const raw = window.localStorage.getItem(ACCENT_STORAGE_KEY);
    if (
      raw === "cobalt" ||
      raw === "teal" ||
      raw === "royal" ||
      raw === "copper" ||
      raw === "graphite"
    ) {
      return raw;
    }
  } catch {
    // Ignore storage unavailability in sandboxed/test contexts.
  }
  return "cobalt";
}

function writeStoredPreference(pref: ThemePreference): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(THEME_STORAGE_KEY, pref);
  } catch {
    // Ignore storage unavailability in sandboxed/test contexts.
  }
}

function writeStoredAccent(accent: AccentPreference): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(ACCENT_STORAGE_KEY, accent);
  } catch {
    // Ignore storage unavailability in sandboxed/test contexts.
  }
}

function readSystemDark(): boolean {
  try {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}

function computeResolvedTheme(): ResolvedTheme {
  if (currentPreference === "light" || currentPreference === "dark") {
    return currentPreference;
  }
  if (ideHostTheme) {
    return ideHostTheme;
  }
  return systemDark ? "dark" : "light";
}

function applyThemeToDocument(resolved: ResolvedTheme, accent: AccentPreference = currentAccent): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.classList.toggle("dark", resolved === "dark");
  root.dataset.theme = resolved;
  root.dataset.accent = accent;
  root.style.colorScheme = resolved;
}

function emitChange(): void {
  applyThemeToDocument(computeResolvedTheme(), currentAccent);
  for (const listener of listeners) {
    listener();
  }
}

export function getThemePreference(): ThemePreference {
  return currentPreference;
}

export function getAccentPreference(): AccentPreference {
  return currentAccent;
}

export function getResolvedTheme(): ResolvedTheme {
  return computeResolvedTheme();
}

export function setThemePreference(pref: ThemePreference): void {
  currentPreference = pref;
  writeStoredPreference(pref);
  emitChange();
}

export function setAccentPreference(accent: AccentPreference): void {
  currentAccent = accent;
  writeStoredAccent(accent);
  emitChange();
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Initializes document theme state and listens for OS color-scheme + IDE host theme changes.
 */
export function initThemeSync(): () => void {
  ideHostTheme = getInitialIdeTheme() ?? ideHostTheme;
  systemDark = readSystemDark();
  applyThemeToDocument(computeResolvedTheme(), currentAccent);

  const unsubIde = subscribeIdeTheme((nextTheme) => {
    ideHostTheme = nextTheme;
    emitChange();
  });

  let mediaQuery: MediaQueryList | null = null;
  const onMediaChange = (e: MediaQueryListEvent) => {
    systemDark = e.matches;
    emitChange();
  };
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
      mediaQuery.addEventListener?.("change", onMediaChange);
    } catch {
      mediaQuery = null;
    }
  }

  return () => {
    unsubIde();
    mediaQuery?.removeEventListener?.("change", onMediaChange);
  };
}

/** Resets internal theme state for deterministic unit tests. */
export function resetThemeForTests(): void {
  currentPreference = readStoredPreference();
  currentAccent = readStoredAccent();
  ideHostTheme = getInitialIdeTheme();
  systemDark = readSystemDark();
  applyThemeToDocument(computeResolvedTheme(), currentAccent);
}

/** React hook returning current preference, resolved active theme (`"light" | "dark"`), and accent preference. */
export function useTheme(): {
  preference: ThemePreference;
  resolved: ResolvedTheme;
  setPreference: (pref: ThemePreference) => void;
  accent: AccentPreference;
  setAccent: (accent: AccentPreference) => void;
} {
  const preference = useSyncExternalStore(
    subscribeTheme,
    getThemePreference,
    getThemePreference
  );
  const resolved = useSyncExternalStore(
    subscribeTheme,
    getResolvedTheme,
    getResolvedTheme
  );
  const accent = useSyncExternalStore(
    subscribeTheme,
    getAccentPreference,
    getAccentPreference
  );
  return {
    preference,
    resolved,
    setPreference: setThemePreference,
    accent,
    setAccent: setAccentPreference,
  };
}
