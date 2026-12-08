import { useSyncExternalStore } from "react";
import { getInitialIdeTheme, subscribeIdeTheme, type IdeThemeKind } from "./ideBridge";

export type ThemePreference = "auto" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

const THEME_STORAGE_KEY = "hunkweave:theme";

let currentPreference: ThemePreference = readStoredPreference();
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

function writeStoredPreference(pref: ThemePreference): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(THEME_STORAGE_KEY, pref);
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

function applyThemeToDocument(resolved: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.classList.toggle("dark", resolved === "dark");
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved;
}

function emitChange(): void {
  applyThemeToDocument(computeResolvedTheme());
  for (const listener of listeners) {
    listener();
  }
}

export function getThemePreference(): ThemePreference {
  return currentPreference;
}

export function getResolvedTheme(): ResolvedTheme {
  return computeResolvedTheme();
}

export function setThemePreference(pref: ThemePreference): void {
  currentPreference = pref;
  writeStoredPreference(pref);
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
  applyThemeToDocument(computeResolvedTheme());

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
  ideHostTheme = getInitialIdeTheme();
  systemDark = readSystemDark();
  applyThemeToDocument(computeResolvedTheme());
}

/** React hook returning current preference and resolved active theme (`"light" | "dark"`). */
export function useTheme(): {
  preference: ThemePreference;
  resolved: ResolvedTheme;
  setPreference: (pref: ThemePreference) => void;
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
  return { preference, resolved, setPreference: setThemePreference };
}
