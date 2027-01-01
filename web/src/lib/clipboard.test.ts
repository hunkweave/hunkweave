import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  copyTextToClipboard,
  installIdeClipboardShortcuts,
  readTextFromClipboard,
} from "./clipboard";
import { resetIdeBridgeForTests } from "./ideBridge";

describe("clipboard bridge", () => {
  beforeEach(() => {
    resetIdeBridgeForTests();
  });

  afterEach(() => {
    delete window.acquireVsCodeApi;
    delete window.__REVBOOK_JETBRAINS_POST__;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetIdeBridgeForTests();
  });

  it("writes and reads through the IDE bridge when hosted", async () => {
    const sent: Array<Record<string, unknown>> = [];
    window.acquireVsCodeApi = () => ({
      postMessage: (msg) => sent.push(msg as Record<string, unknown>),
    });

    const writePromise = copyTextToClipboard("hello os");
    const writeReq = sent.find((m) => m.type === "clipboard-write")!;
    expect(writeReq).toMatchObject({ type: "clipboard-write", text: "hello os" });
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "clipboard-response", id: writeReq.id, ok: true },
      })
    );
    await expect(writePromise).resolves.toBe(true);

    const readPromise = readTextFromClipboard();
    const readReq = sent.find((m) => m.type === "clipboard-read")!;
    expect(readReq).toMatchObject({ type: "clipboard-read" });
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "clipboard-response", id: readReq.id, ok: true, text: "from os" },
      })
    );
    await expect(readPromise).resolves.toBe("from os");
  });

  it("falls back to navigator.clipboard in standalone browsers", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const readText = vi.fn().mockResolvedValue("browser text");
    vi.stubGlobal("navigator", {
      clipboard: { writeText, readText },
    });

    await expect(copyTextToClipboard("abc")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("abc");
    await expect(readTextFromClipboard()).resolves.toBe("browser text");
    expect(readText).toHaveBeenCalledTimes(1);
  });

  it("handles Ctrl+C, Ctrl+X, and Ctrl+V on editable inputs in IDE mode", async () => {
    const sent: Array<Record<string, unknown>> = [];
    window.acquireVsCodeApi = () => ({
      postMessage: (msg) => {
        const rec = msg as Record<string, unknown>;
        sent.push(rec);
        if (rec.type === "clipboard-write") {
          queueMicrotask(() => {
            window.dispatchEvent(
              new MessageEvent("message", {
                data: { type: "clipboard-response", id: rec.id, ok: true },
              })
            );
          });
        } else if (rec.type === "clipboard-read") {
          queueMicrotask(() => {
            window.dispatchEvent(
              new MessageEvent("message", {
                data: { type: "clipboard-response", id: rec.id, ok: true, text: "PASTED" },
              })
            );
          });
        }
      },
    });

    const dispose = installIdeClipboardShortcuts();
    const input = document.createElement("input");
    input.value = "hello world";
    document.body.appendChild(input);
    input.focus();
    input.setSelectionRange(0, 5);
    const onInput = vi.fn();
    input.addEventListener("input", onInput);

    try {
      const copyEvent = new KeyboardEvent("keydown", { key: "c", ctrlKey: true, cancelable: true });
      window.dispatchEvent(copyEvent);
      expect(copyEvent.defaultPrevented).toBe(true);
      expect(sent.some((m) => m.type === "clipboard-write" && m.text === "hello")).toBe(true);

      sent.length = 0;
      input.setSelectionRange(0, 5);
      const cutEvent = new KeyboardEvent("keydown", { key: "x", ctrlKey: true, cancelable: true });
      window.dispatchEvent(cutEvent);
      expect(cutEvent.defaultPrevented).toBe(true);
      expect(sent.some((m) => m.type === "clipboard-write" && m.text === "hello")).toBe(true);
      expect(input.value).toBe(" world");
      expect(onInput).toHaveBeenCalledTimes(1);

      input.setSelectionRange(0, 0);
      const pasteEvent = new KeyboardEvent("keydown", { key: "v", ctrlKey: true, cancelable: true });
      window.dispatchEvent(pasteEvent);
      expect(pasteEvent.defaultPrevented).toBe(true);
      await vi.waitFor(() => {
        expect(input.value).toBe("PASTED world");
      });
      expect(onInput).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
      input.remove();
    }
  });

  it("handles ide-clipboard-action copy, cut, and paste events from host IDE", () => {
    const sent: Array<Record<string, unknown>> = [];
    window.acquireVsCodeApi = () => ({
      postMessage: (msg) => sent.push(msg as Record<string, unknown>),
    });

    const dispose = installIdeClipboardShortcuts();
    const input = document.createElement("input");
    input.value = "alpha beta";
    document.body.appendChild(input);
    input.focus();

    try {
      input.setSelectionRange(0, 5);
      window.dispatchEvent(
        new MessageEvent("message", { data: { type: "ide-clipboard-action", action: "copy" } })
      );
      expect(sent.some((m) => m.type === "clipboard-write" && m.text === "alpha")).toBe(true);

      sent.length = 0;
      input.setSelectionRange(0, 5);
      window.dispatchEvent(
        new MessageEvent("message", { data: { type: "ide-clipboard-action", action: "cut" } })
      );
      expect(sent.some((m) => m.type === "clipboard-write" && m.text === "alpha")).toBe(true);
      expect(input.value).toBe(" beta");

      input.setSelectionRange(0, 0);
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "ide-clipboard-action", action: "paste", text: "gamma" },
        })
      );
      expect(input.value).toBe("gamma beta");
    } finally {
      dispose();
      input.remove();
    }
  });
});
