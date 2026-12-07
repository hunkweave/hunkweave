import "@testing-library/jest-dom/vitest";
import { beforeEach, vi } from "vitest";
import * as shikiLib from "../lib/shiki";

beforeEach(() => {
  // Prevent background Shiki dynamic imports from resolving outside `act(...)` in non-Shiki tests.
  // Tests that exercise Shiki highlighting override this with `vi.spyOn(shikiLib, "getShikiHighlighter")`.
  vi.spyOn(shikiLib, "getShikiHighlighter").mockResolvedValue(null);
});

if (typeof window !== "undefined" && typeof window.localStorage?.clear !== "function") {
  const data = new Map<string, string>();
  const memoryStorage: Storage = {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, String(value));
    },
  };
  Object.defineProperty(window, "localStorage", {
    value: memoryStorage,
    configurable: true,
    writable: true,
  });
}

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
