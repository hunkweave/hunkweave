import { afterEach, describe, expect, it, vi } from "vitest";
import { resetIdeBridgeForTests } from "./ideBridge";
import {
  getAccentPreference,
  getResolvedTheme,
  getThemePreference,
  initThemeSync,
  resetThemeForTests,
  setAccentPreference,
  setThemePreference,
} from "./theme";

describe("theme manager", () => {
  afterEach(() => {
    window.__HUNKWEAVE_INITIAL_THEME__ = undefined;
    delete window.acquireVsCodeApi;
    try {
      window.localStorage?.clear?.();
    } catch {
      // Ignore node localStorage warning.
    }
    resetIdeBridgeForTests();
    resetThemeForTests();
    vi.restoreAllMocks();
  });

  it("defaults to auto and honors manual light/dark overrides", () => {
    resetThemeForTests();
    expect(getThemePreference()).toBe("auto");

    setThemePreference("dark");
    expect(getResolvedTheme()).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.dataset.theme).toBe("dark");

    setThemePreference("light");
    expect(getResolvedTheme()).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("uses injected IDE initial theme and live host theme messages when auto", () => {
    window.acquireVsCodeApi = () => ({ postMessage: vi.fn() });
    window.__HUNKWEAVE_INITIAL_THEME__ = "dark";
    const stop = initThemeSync();

    expect(getResolvedTheme()).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "theme", theme: "light" },
      })
    );
    expect(getResolvedTheme()).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    // Explicit user override ignores subsequent host theme pushes
    setThemePreference("dark");
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "theme", theme: "light" },
      })
    );
    expect(getResolvedTheme()).toBe("dark");
    stop();
  });

  it("defaults accent to cobalt and persists/applies accent changes", () => {
    resetThemeForTests();
    expect(getAccentPreference()).toBe("cobalt");
    expect(document.documentElement.dataset.accent).toBe("cobalt");

    setAccentPreference("teal");
    expect(getAccentPreference()).toBe("teal");
    expect(document.documentElement.dataset.accent).toBe("teal");

    setAccentPreference("graphite");
    expect(getAccentPreference()).toBe("graphite");
    expect(document.documentElement.dataset.accent).toBe("graphite");
  });
});
