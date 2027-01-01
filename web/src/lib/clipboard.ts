import { ideReadClipboard, ideWriteClipboard, isIdeHost, onIdeClipboardAction } from "./ideBridge";

function copyViaExecCommand(text: string): boolean {
  if (typeof document === "undefined" || !document.body) return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let ok = false;
  try {
    textarea.select();
    ok = typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    textarea.remove();
    previousFocus?.focus?.();
  }
  return ok;
}

/**
 * Copies `text` to the system clipboard.
 * Inside VS Code or JetBrains, routes through the host IDE clipboard manager first so
 * non-secure embedded origins (e.g. JCEF `http://revbook.local/`) copy reliably.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (isIdeHost()) {
    const wrote = await ideWriteClipboard(text).catch(() => false);
    if (wrote) return true;
  }
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  return copyViaExecCommand(text);
}

/**
 * Reads plain text from the system clipboard via the host IDE bridge when hosted,
 * falling back to `navigator.clipboard.readText()` in standalone browsers.
 */
export async function readTextFromClipboard(): Promise<string | null> {
  if (isIdeHost()) {
    const text = await ideReadClipboard().catch(() => null);
    if (text !== null) return text;
  }
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
      return await navigator.clipboard.readText();
    }
  } catch {
    // Clipboard read permission denied or unsupported context.
  }
  return null;
}

function isEditableTextControl(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return !el.readOnly && !el.disabled;
  if (el instanceof HTMLInputElement) {
    const blocked = new Set(["checkbox", "radio", "button", "submit", "reset", "file", "range", "color"]);
    return !blocked.has(el.type) && !el.readOnly && !el.disabled;
  }
  return false;
}

function replaceTextControlSelection(el: HTMLInputElement | HTMLTextAreaElement, replacement: string): void {
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? el.value.length;
  const nextValue = el.value.slice(0, start) + replacement + el.value.slice(end);
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) {
    setter.call(el, nextValue);
  } else {
    el.value = nextValue;
  }
  const cursor = start + replacement.length;
  try {
    el.setSelectionRange(cursor, cursor);
  } catch {
    // Certain input types (e.g. number) reject setSelectionRange.
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function getSelectedText(active: Element | null): string {
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    const start = active.selectionStart;
    const end = active.selectionEnd;
    if (typeof start === "number" && typeof end === "number" && end > start) {
      return active.value.slice(start, end);
    }
    return "";
  }
  return typeof window !== "undefined" ? window.getSelection()?.toString() ?? "" : "";
}

/**
 * Installs bidirectional `Ctrl/Cmd+C`, `Ctrl/Cmd+X`, and `Ctrl/Cmd+V` handlers when hosted
 * inside an IDE webview so keyboard copy/paste always syncs with the OS clipboard.
 */
export function installIdeClipboardShortcuts(): () => void {
  if (typeof window === "undefined") return () => {};

  const applyPaste = (active: Element | null, text: string) => {
    if (isEditableTextControl(active)) {
      if (document.activeElement === active) {
        replaceTextControlSelection(active, text);
      }
    } else if (active instanceof HTMLElement && active.isContentEditable) {
      if (typeof document.execCommand === "function") {
        document.execCommand("insertText", false, text);
      }
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    const key = e.key.toLowerCase();
    const active = document.activeElement;

    if (key === "c") {
      const selected = getSelectedText(active);
      if (selected) {
        e.preventDefault();
        void copyTextToClipboard(selected);
      }
      return;
    }

    if (key === "x" && isEditableTextControl(active)) {
      const selected = getSelectedText(active);
      if (!selected) return;
      e.preventDefault();
      void copyTextToClipboard(selected);
      replaceTextControlSelection(active, "");
      return;
    }

    if (key === "v") {
      if (isEditableTextControl(active) || (active instanceof HTMLElement && active.isContentEditable)) {
        e.preventDefault();
        void readTextFromClipboard().then((text) => {
          if (text !== null) applyPaste(active, text);
        });
      }
    }
  };

  const unsubClipboardAction = onIdeClipboardAction((evt) => {
    const active = document.activeElement;
    if (evt.action === "copy") {
      const selected = getSelectedText(active);
      if (selected) void copyTextToClipboard(selected);
      return;
    }
    if (evt.action === "cut" && isEditableTextControl(active)) {
      const selected = getSelectedText(active);
      if (!selected) return;
      void copyTextToClipboard(selected);
      replaceTextControlSelection(active, "");
      return;
    }
    if (evt.action === "paste") {
      if (typeof evt.text === "string") {
        applyPaste(active, evt.text);
      } else {
        void readTextFromClipboard().then((text) => {
          if (text !== null) applyPaste(active, text);
        });
      }
    }
  });

  window.addEventListener("keydown", onKeyDown, true);
  return () => {
    window.removeEventListener("keydown", onKeyDown, true);
    unsubClipboardAction();
  };
}
