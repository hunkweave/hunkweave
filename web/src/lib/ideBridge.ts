import type { AnalysisProgress } from "../types/api";
import type {
  IdeCapabilitiesResponse,
  IdeDefinitionResponse,
  IdeDiagnostic,
  IdeDiagnosticsResponse,
  IdeFoldingResponse,
  IdeHoverResponse,
  IdeIntelMethod,
  IdeReferencesResponse,
} from "../types/ideIntel";
import type { ReviewContextItem } from "../types/start";
import { HttpError } from "./api";

export interface VsCodeApi {
  postMessage(message: unknown): void;
  getState?: () => unknown;
  setState?: (state: unknown) => void;
}

export type IdeThemeKind = "light" | "dark";

export interface IdeReviewNoteMarker {
  noteId: string;
  hunkId: string | null;
  contentHash: string | null;
  repoRoot: string;
  relPath: string;
  lineStart: number;
  lineEnd: number | null;
  body: string;
  severity: string | null;
  changed: boolean;
}

declare global {
  interface Window {
    acquireVsCodeApi?: () => VsCodeApi;
    __REVBOOK_JETBRAINS_POST__?: (json: string) => void;
    __REVBOOK_INITIAL_PATH__?: string;
    __REVBOOK_INITIAL_THEME__?: IdeThemeKind;
  }
}

type ApiResponseMessage = {
  type: "api-response";
  id: string;
  ok: boolean;
  status: number;
  bodyText: string;
};

type IdeIntelResponseMessage = {
  type: "ide-intel-response";
  id: string;
  ok: boolean;
  payload?: unknown;
  error?: string;
};

type ClipboardResponseMessage = {
  type: "clipboard-response";
  id: string;
  ok: boolean;
  text?: string;
  error?: string;
};

type SsePostEventMessage = {
  type: "sse-post-event";
  id: string;
  event: string;
  data: string;
};

type SsePostDoneMessage = {
  type: "sse-post-done";
  id: string;
};

type SsePostErrorMessage = {
  type: "sse-post-error";
  id: string;
  status?: number;
  error: string;
};

type SseGetMessage = {
  type: "sse-get-message";
  id: string;
  data: string;
};

type SseGetErrorMessage = {
  type: "sse-get-error";
  id: string;
  error: string;
};

type HostNavigateMessage = {
  type: "navigate";
  path: string;
};

type HostThemeMessage = {
  type: "theme";
  theme: IdeThemeKind;
};

type HostContextMessage = {
  type: "add-context";
  item: ReviewContextItem;
};

export interface IdeContextForkRequest {
  reviewId: string;
  item: ReviewContextItem;
}

type HostContextForkMessage = {
  type: "add-context-to-review";
  request: IdeContextForkRequest;
};

export interface IdeFocusNote {
  reviewId: string;
  noteId: string;
  hunkId: string | null;
  contentHash: string | null;
}

type HostFocusNoteMessage = {
  type: "focus-note";
  note: IdeFocusNote;
};

export interface NativeCaretChangedEvent {
  repoRoot: string;
  relPath: string;
  line: number;
}

export interface NativeEditorActionEvent {
  action: "explain" | "note" | "walkthrough";
  absPath: string;
  startLine: number;
  endLine: number;
  selectedText: string;
}

type HostNativeWalkthroughStepMessage = {
  type: "native-walkthrough-step";
  stepId: string;
};

type HostNativeCaretChangedMessage = {
  type: "native-caret-changed";
  repoRoot: string;
  relPath: string;
  line: number;
};

type HostNativeEditorActionMessage = {
  type: "native-editor-action";
  action: "explain" | "note" | "walkthrough";
  absPath: string;
  startLine: number;
  endLine: number;
  selectedText: string;
};

export interface IdeDiagnosticsPushEvent {
  repoRoot: string;
  relPath: string;
  diagnostics: IdeDiagnostic[];
  indexing?: boolean;
}

type HostIdeDiagnosticsChangedMessage = {
  type: "ide-diagnostics-changed";
  repoRoot: string;
  relPath: string;
  diagnostics: IdeDiagnostic[];
  indexing?: boolean;
};

export interface IdeClipboardActionEvent {
  action: "copy" | "cut" | "paste";
  text?: string;
}

type HostIdeClipboardActionMessage = {
  type: "ide-clipboard-action";
  action: "copy" | "cut" | "paste";
  text?: string;
};

type HostIdeIndexingChangedMessage = {
  type: "ide-indexing-changed";
  indexing: boolean;
};

type HostMessage =
  | ApiResponseMessage
  | IdeIntelResponseMessage
  | ClipboardResponseMessage
  | HostIdeClipboardActionMessage
  | HostIdeDiagnosticsChangedMessage
  | HostIdeIndexingChangedMessage
  | SsePostEventMessage
  | SsePostDoneMessage
  | SsePostErrorMessage
  | SseGetMessage
  | SseGetErrorMessage
  | HostNavigateMessage
  | HostThemeMessage
  | HostContextMessage
  | HostContextForkMessage
  | HostFocusNoteMessage
  | HostNativeWalkthroughStepMessage
  | HostNativeCaretChangedMessage
  | HostNativeEditorActionMessage;

let cachedVsCodeApi: VsCodeApi | null | undefined;
let nextRequestSeq = 1;
let listenerInstalled = false;

const IDE_API_TIMEOUT_MS = 60_000;

interface PendingApiCall {
  resolve: (bodyText: string) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

interface PendingIntelCall {
  resolve: (payload: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingPostSse<TRes> {
  onProgress?: (message: string) => void;
  onDelta?: (delta: string) => void;
  resolve: (value: TRes) => void;
  reject: (err: Error) => void;
  finalResult: TRes | null;
  streamError: string | null;
}

interface PendingGetSse {
  onProgress: (progress: AnalysisProgress) => void;
  onError?: (message: string) => void;
  closed: boolean;
}

const MAX_QUEUED_IDE_MESSAGES = 50;

function pushBounded<T>(queue: T[], item: T): void {
  if (queue.length >= MAX_QUEUED_IDE_MESSAGES) {
    queue.shift();
  }
  queue.push(item);
}

interface PendingClipboardCall {
  resolve: (text: string | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingApiCalls = new Map<string, PendingApiCall>();
const pendingIntelCalls = new Map<string, PendingIntelCall>();
const pendingClipboardCalls = new Map<string, PendingClipboardCall>();
const pendingPostSse = new Map<string, PendingPostSse<unknown>>();
const pendingGetSse = new Map<string, PendingGetSse>();
const navigateListeners = new Set<(path: string) => void>();
const themeListeners = new Set<(theme: IdeThemeKind) => void>();
const contextListeners = new Set<(item: ReviewContextItem) => void>();
const contextForkListeners = new Set<(request: IdeContextForkRequest) => void>();
const focusNoteListeners = new Set<(note: IdeFocusNote) => boolean | void>();
const nativeWalkthroughStepListeners = new Set<(stepId: string) => void>();
const nativeCaretListeners = new Set<(event: NativeCaretChangedEvent) => void>();
const nativeEditorActionListeners = new Set<(event: NativeEditorActionEvent) => void>();
const diagnosticsChangedListeners = new Set<(event: IdeDiagnosticsPushEvent) => void>();
const indexingChangedListeners = new Set<(indexing: boolean) => void>();
const clipboardActionListeners = new Set<(event: IdeClipboardActionEvent) => void>();
const queuedNavigates: string[] = [];
const queuedContextItems: ReviewContextItem[] = [];
const queuedContextForks: IdeContextForkRequest[] = [];
const queuedFocusNotes: IdeFocusNote[] = [];

function nextId(prefix: string): string {
  const id = `${prefix}-${nextRequestSeq}`;
  nextRequestSeq += 1;
  return id;
}

function parseApiError(status: number, bodyText: string): HttpError {
  let message = bodyText.trim() || `HTTP ${status}`;
  try {
    const parsed = JSON.parse(bodyText) as { error?: string };
    if (parsed.error) {
      message = parsed.error;
    }
  } catch {
    // Keep plain-text error body when response isn't JSON.
  }
  return new HttpError(message, status);
}

function handleHostMessage(event: MessageEvent<unknown>): void {
  // Ignore messages sent by untrusted child frames or unexpected origins.
  if (typeof window !== "undefined") {
    if (event.source !== null && event.source !== window && event.source !== window.parent) {
      return;
    }
    const origin = typeof event.origin === "string" ? event.origin : "";
    if (origin && origin !== "null") {
      const sameOrigin = window.location?.origin && origin === window.location.origin;
      const isAllowedIdeOrigin =
        origin === "http://revbook.local" || origin.startsWith("vscode-webview://");
      if (!sameOrigin && !isAllowedIdeOrigin) {
        return;
      }
    }
  }
  const msg = event.data as Partial<HostMessage> | null;
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

  if (msg.type === "navigate" && typeof msg.path === "string") {
    if (navigateListeners.size === 0) pushBounded(queuedNavigates, msg.path);
    else for (const listener of navigateListeners) listener(msg.path);
    return;
  }

  if (msg.type === "theme" && (msg.theme === "light" || msg.theme === "dark")) {
    for (const listener of themeListeners) {
      listener(msg.theme);
    }
    return;
  }

  if (
    msg.type === "add-context" &&
    typeof msg.item === "object" &&
    msg.item !== null &&
    typeof msg.item.name === "string" &&
    typeof msg.item.content === "string"
  ) {
    if (contextListeners.size === 0) pushBounded(queuedContextItems, msg.item);
    else for (const listener of contextListeners) listener(msg.item);
    return;
  }

  if (
    msg.type === "add-context-to-review" &&
    typeof msg.request === "object" &&
    msg.request !== null &&
    typeof msg.request.reviewId === "string" &&
    typeof msg.request.item === "object" &&
    msg.request.item !== null &&
    typeof msg.request.item.name === "string" &&
    typeof msg.request.item.content === "string"
  ) {
    if (contextForkListeners.size === 0) pushBounded(queuedContextForks, msg.request);
    else for (const listener of contextForkListeners) listener(msg.request);
    return;
  }

  if (
    msg.type === "focus-note" &&
    typeof msg.note === "object" &&
    msg.note !== null &&
    typeof msg.note.reviewId === "string" &&
    typeof msg.note.noteId === "string"
  ) {
    const note: IdeFocusNote = {
      reviewId: msg.note.reviewId,
      noteId: msg.note.noteId,
      hunkId: typeof msg.note.hunkId === "string" ? msg.note.hunkId : null,
      contentHash: typeof msg.note.contentHash === "string" ? msg.note.contentHash : null,
    };
    if (focusNoteListeners.size === 0) {
      pushBounded(queuedFocusNotes, note);
    } else {
      let handled = false;
      for (const listener of focusNoteListeners) {
        if (listener(note) !== false) handled = true;
      }
      if (!handled) pushBounded(queuedFocusNotes, note);
    }
    return;
  }

  if (msg.type === "native-walkthrough-step" && typeof msg.stepId === "string") {
    for (const listener of nativeWalkthroughStepListeners) listener(msg.stepId);
    return;
  }

  if (
    msg.type === "native-caret-changed" &&
    typeof msg.repoRoot === "string" &&
    typeof msg.relPath === "string" &&
    typeof msg.line === "number"
  ) {
    const evt: NativeCaretChangedEvent = {
      repoRoot: msg.repoRoot,
      relPath: msg.relPath,
      line: msg.line,
    };
    for (const listener of nativeCaretListeners) listener(evt);
    return;
  }

  if (
    msg.type === "native-editor-action" &&
    (msg.action === "explain" || msg.action === "note" || msg.action === "walkthrough") &&
    typeof msg.absPath === "string" &&
    typeof msg.startLine === "number" &&
    typeof msg.endLine === "number" &&
    typeof msg.selectedText === "string"
  ) {
    const evt: NativeEditorActionEvent = {
      action: msg.action,
      absPath: msg.absPath,
      startLine: msg.startLine,
      endLine: msg.endLine,
      selectedText: msg.selectedText,
    };
    for (const listener of nativeEditorActionListeners) listener(evt);
    return;
  }

  if (msg.type === "ide-indexing-changed" && typeof msg.indexing === "boolean") {
    for (const listener of indexingChangedListeners) listener(msg.indexing);
    return;
  }

  if (
    msg.type === "ide-clipboard-action" &&
    (msg.action === "copy" || msg.action === "cut" || msg.action === "paste")
  ) {
    const evt: IdeClipboardActionEvent = {
      action: msg.action,
      text: typeof msg.text === "string" ? msg.text : undefined,
    };
    for (const listener of clipboardActionListeners) listener(evt);
    return;
  }

  if (
    msg.type === "ide-diagnostics-changed" &&
    typeof msg.repoRoot === "string" &&
    typeof msg.relPath === "string" &&
    Array.isArray(msg.diagnostics)
  ) {
    const evt: IdeDiagnosticsPushEvent = {
      repoRoot: msg.repoRoot,
      relPath: msg.relPath,
      diagnostics: msg.diagnostics,
      indexing: typeof msg.indexing === "boolean" ? msg.indexing : undefined,
    };
    for (const listener of diagnosticsChangedListeners) listener(evt);
    return;
  }

  if (msg.type === "api-response" && typeof msg.id === "string") {
    const pending = pendingApiCalls.get(msg.id);
    if (!pending) return;
    pendingApiCalls.delete(msg.id);
    if (pending.timer) clearTimeout(pending.timer);
    pending.cleanupAbort?.();
    const bodyText = typeof msg.bodyText === "string" ? msg.bodyText : "";
    if (msg.ok) {
      pending.resolve(bodyText);
    } else {
      pending.reject(parseApiError(typeof msg.status === "number" ? msg.status : 500, bodyText));
    }
    return;
  }

  if (msg.type === "ide-intel-response" && typeof msg.id === "string") {
    const pending = pendingIntelCalls.get(msg.id);
    if (!pending) return;
    pendingIntelCalls.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.ok) {
      pending.resolve(msg.payload ?? null);
    } else {
      pending.reject(
        new Error(typeof msg.error === "string" ? msg.error : "IDE intelligence request failed")
      );
    }
    return;
  }

  if (msg.type === "clipboard-response" && typeof msg.id === "string") {
    const pending = pendingClipboardCalls.get(msg.id);
    if (!pending) return;
    pendingClipboardCalls.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.ok) {
      pending.resolve(typeof msg.text === "string" ? msg.text : "");
    } else {
      pending.resolve(null);
    }
    return;
  }

  if (msg.type === "sse-post-event" && typeof msg.id === "string") {
    const pending = pendingPostSse.get(msg.id);
    if (!pending) return;
    const eventName = typeof msg.event === "string" ? msg.event : "message";
    const rawData = typeof msg.data === "string" ? msg.data : "";
    if (!rawData) return;
    if (eventName === "progress") {
      try {
        const parsed = JSON.parse(rawData) as { message?: string };
        if (parsed.message) pending.onProgress?.(parsed.message);
      } catch {
        pending.onProgress?.(rawData);
      }
    } else if (eventName === "delta") {
      try {
        const parsed = JSON.parse(rawData) as { delta?: string };
        if (parsed.delta) pending.onDelta?.(parsed.delta);
      } catch {
        pending.onDelta?.(rawData);
      }
    } else if (eventName === "result") {
      try {
        pending.finalResult = JSON.parse(rawData);
      } catch {
        pending.streamError = "Malformed JSON in streaming result";
      }
    } else if (eventName === "error") {
      try {
        const parsed = JSON.parse(rawData) as { error?: string };
        pending.streamError = parsed.error || rawData;
      } catch {
        pending.streamError = rawData;
      }
    }
    return;
  }

  if (msg.type === "sse-post-done" && typeof msg.id === "string") {
    const pending = pendingPostSse.get(msg.id);
    if (!pending) return;
    pendingPostSse.delete(msg.id);
    if (pending.streamError) {
      pending.reject(new Error(pending.streamError));
    } else if (pending.finalResult === null) {
      pending.reject(new Error("Streaming response completed without a final result"));
    } else {
      pending.resolve(pending.finalResult);
    }
    return;
  }

  if (msg.type === "sse-post-error" && typeof msg.id === "string") {
    const pending = pendingPostSse.get(msg.id);
    if (!pending) return;
    pendingPostSse.delete(msg.id);
    const message = typeof msg.error === "string" ? msg.error : "SSE request failed";
    if (typeof msg.status === "number") {
      pending.reject(new HttpError(message, msg.status));
    } else {
      pending.reject(new Error(message));
    }
    return;
  }

  if (msg.type === "sse-get-message" && typeof msg.id === "string") {
    const pending = pendingGetSse.get(msg.id);
    if (!pending || pending.closed) return;
    try {
      const parsed = JSON.parse(typeof msg.data === "string" ? msg.data : "") as AnalysisProgress;
      pending.onProgress(parsed);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        ("Complete" in parsed || "Failed" in parsed)
      ) {
        pending.closed = true;
        pendingGetSse.delete(msg.id);
      }
    } catch (err) {
      pending.onError?.(err instanceof Error ? err.message : "Failed to parse SSE event");
    }
    return;
  }

  if (msg.type === "sse-get-error" && typeof msg.id === "string") {
    const pending = pendingGetSse.get(msg.id);
    if (!pending || pending.closed) return;
    pending.closed = true;
    pendingGetSse.delete(msg.id);
    pending.onError?.(
      typeof msg.error === "string" ? msg.error : "Analysis stream connection interrupted"
    );
  }
}

function getVsCodeApi(): VsCodeApi | null {
  if (typeof window === "undefined") return null;
  if (cachedVsCodeApi !== undefined) return cachedVsCodeApi;

  if (typeof window.acquireVsCodeApi === "function") {
    cachedVsCodeApi = window.acquireVsCodeApi();
  } else if (typeof window.__REVBOOK_JETBRAINS_POST__ === "function") {
    const jbPost = window.__REVBOOK_JETBRAINS_POST__;
    cachedVsCodeApi = {
      postMessage: (message: unknown) => {
        jbPost(JSON.stringify(message));
      },
    };
  } else {
    cachedVsCodeApi = null;
    return null;
  }

  if (!listenerInstalled) {
    window.addEventListener("message", handleHostMessage);
    listenerInstalled = true;
    cachedVsCodeApi.postMessage({ type: "webview-ready" });
  }
  return cachedVsCodeApi;
}

/** Resets cached VS Code API handle (for unit tests). */
export function resetIdeBridgeForTests(): void {
  cachedVsCodeApi = undefined;
  for (const pending of pendingApiCalls.values()) {
    if (pending.timer) clearTimeout(pending.timer);
    pending.cleanupAbort?.();
  }
  pendingApiCalls.clear();
  for (const pending of pendingIntelCalls.values()) clearTimeout(pending.timer);
  pendingIntelCalls.clear();
  for (const pending of pendingClipboardCalls.values()) clearTimeout(pending.timer);
  pendingClipboardCalls.clear();
  pendingPostSse.clear();
  pendingGetSse.clear();
  navigateListeners.clear();
  themeListeners.clear();
  contextListeners.clear();
  contextForkListeners.clear();
  focusNoteListeners.clear();
  nativeWalkthroughStepListeners.clear();
  nativeCaretListeners.clear();
  nativeEditorActionListeners.clear();
  diagnosticsChangedListeners.clear();
  indexingChangedListeners.clear();
  clipboardActionListeners.clear();
  queuedNavigates.splice(0);
  queuedContextItems.splice(0);
  queuedContextForks.splice(0);
  queuedFocusNotes.splice(0);
  if (listenerInstalled && typeof window !== "undefined") {
    window.removeEventListener("message", handleHostMessage);
    listenerInstalled = false;
  }
}

/** Returns true when running inside a hosted IDE webview (e.g. VS Code). */
export function isIdeHost(): boolean {
  return getVsCodeApi() !== null;
}

/** Initial route path injected by the IDE host webview wrapper, if any. */
export function getInitialIdePath(): string | null {
  if (typeof window === "undefined") return null;
  const raw = window.__REVBOOK_INITIAL_PATH__;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

/** Subscribes to IDE-initiated route changes (`/` or `/r/<id>`). */
export function subscribeIdeNavigate(handler: (path: string) => void): () => void {
  getVsCodeApi();
  navigateListeners.add(handler);
  for (const path of queuedNavigates.splice(0)) handler(path);
  return () => {
    navigateListeners.delete(handler);
  };
}

/** Initial color theme injected by the IDE host webview wrapper, if any. */
export function getInitialIdeTheme(): IdeThemeKind | null {
  if (typeof window === "undefined") return null;
  const raw = window.__REVBOOK_INITIAL_THEME__;
  return raw === "light" || raw === "dark" ? raw : null;
}

/** Subscribes to live IDE host color-theme changes (`"light" | "dark"`). */
export function subscribeIdeTheme(handler: (theme: IdeThemeKind) => void): () => void {
  getVsCodeApi();
  themeListeners.add(handler);
  return () => {
    themeListeners.delete(handler);
  };
}

/** Proxies an API HTTP request through the host IDE extension (`Bearer`-authenticated sidecar). */
export function ideRequestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const api = getVsCodeApi();
  if (!api) {
    return Promise.reject(new Error("IDE host bridge is unavailable"));
  }
  if (init?.signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  const id = nextId("req");
  const method = init?.method ?? "GET";
  const body = typeof init?.body === "string" ? init.body : undefined;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const pending = pendingApiCalls.get(id);
      if (!pending) return;
      pendingApiCalls.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const cleanupAbort = init?.signal
      ? () => init.signal?.removeEventListener("abort", onAbort)
      : undefined;
    const timer = setTimeout(() => {
      const pending = pendingApiCalls.get(id);
      if (!pending) return;
      pendingApiCalls.delete(id);
      pending.cleanupAbort?.();
      reject(new Error(`IDE host API request timed out (${method} ${url})`));
    }, IDE_API_TIMEOUT_MS);
    init?.signal?.addEventListener("abort", onAbort, { once: true });
    pendingApiCalls.set(id, {
      timer,
      cleanupAbort,
      resolve: (bodyText) => {
        if (!bodyText.trim()) {
          resolve(undefined as T);
          return;
        }
        try {
          resolve(JSON.parse(bodyText) as T);
        } catch (err) {
          reject(err instanceof Error ? err : new Error("Failed to parse JSON response"));
        }
      },
      reject,
    });
    api.postMessage({ type: "api-request", id, method, url, body });
  });
}

/** Proxies a POST SSE streaming endpoint through the host IDE extension. */
export function idePostSseStream<TReq, TRes>(
  url: string,
  req: TReq,
  opts?: {
    onProgress?: (message: string) => void;
    onDelta?: (delta: string) => void;
    signal?: AbortSignal;
  }
): Promise<TRes> {
  const api = getVsCodeApi();
  if (!api) {
    return Promise.reject(new Error("IDE host bridge is unavailable"));
  }
  const id = nextId("sse-post");
  return new Promise<TRes>((resolve, reject) => {
    if (opts?.signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }

    const cleanupAbort = () => {
      opts?.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      pendingPostSse.delete(id);
      api.postMessage({ type: "sse-abort", id });
      cleanupAbort();
      reject(new DOMException("Aborted", "AbortError"));
    };

    opts?.signal?.addEventListener("abort", onAbort, { once: true });

    pendingPostSse.set(id, {
      onProgress: opts?.onProgress,
      onDelta: opts?.onDelta,
      resolve: (value) => {
        cleanupAbort();
        resolve(value as TRes);
      },
      reject: (err) => {
        cleanupAbort();
        reject(err);
      },
      finalResult: null,
      streamError: null,
    });

    api.postMessage({
      type: "sse-post-start",
      id,
      url,
      body: JSON.stringify(req),
    });
  });
}

/** Proxies the GET `/analysis/stream` SSE subscription through the host IDE extension. */
export function ideStreamAnalysis(
  url: string,
  onProgress: (progress: AnalysisProgress) => void,
  onError?: (message: string) => void
): () => void {
  const api = getVsCodeApi();
  if (!api) {
    onError?.("IDE host bridge is unavailable");
    return () => {};
  }
  const id = nextId("sse-get");
  const entry: PendingGetSse = { onProgress, onError, closed: false };
  pendingGetSse.set(id, entry);
  api.postMessage({ type: "sse-get-start", id, url });

  return () => {
    if (entry.closed) return;
    entry.closed = true;
    pendingGetSse.delete(id);
    api.postMessage({ type: "sse-abort", id });
  };
}

/** Asks the host IDE to open `relPath` inside `repoRoot` at 1-based `line` (and optional 1-based `column`). */
export function openInIdeEditor(
  repoRoot: string,
  relPath: string,
  line: number,
  column?: number
): boolean {
  const api = getVsCodeApi();
  if (!api) return false;
  const payload: Record<string, unknown> = { type: "open-file", repoRoot, relPath, line };
  if (typeof column === "number" && column > 0) payload.column = column;
  api.postMessage(payload);
  return true;
}

/** Opens an absolute file path resolved by IDE code intelligence (validated to project/library on host). */
export function openAbsPathInIdeEditor(absPath: string, line: number, column?: number): boolean {
  const api = getVsCodeApi();
  if (!api || !absPath) return false;
  const payload: Record<string, unknown> = { type: "open-abs-file", absPath, line };
  if (typeof column === "number" && column > 0) payload.column = column;
  api.postMessage(payload);
  return true;
}

/**
 * Sends a typed code-intelligence RPC request to the host IDE (`jetbrains` or `vscode`).
 * Returns `null` cleanly outside an IDE host or when the request times out.
 */
export function ideIntelRequest<TRes>(
  method: IdeIntelMethod,
  params: Record<string, unknown> = {},
  opts?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<TRes | null> {
  const api = getVsCodeApi();
  if (!api) return Promise.resolve(null);
  if (opts?.signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  const id = nextId("intel");
  const timeoutMs = opts?.timeoutMs ?? 3500;
  return new Promise<TRes | null>((resolve, reject) => {
    const cleanupAbort = () => {
      opts?.signal?.removeEventListener("abort", onAbort);
    };
    const timer = setTimeout(() => {
      if (!pendingIntelCalls.delete(id)) return;
      cleanupAbort();
      resolve(null);
    }, timeoutMs);
    const onAbort = () => {
      if (!pendingIntelCalls.delete(id)) return;
      clearTimeout(timer);
      cleanupAbort();
      reject(new DOMException("Aborted", "AbortError"));
    };
    opts?.signal?.addEventListener("abort", onAbort, { once: true });
    pendingIntelCalls.set(id, {
      resolve: (payload) => {
        cleanupAbort();
        resolve((payload ?? null) as TRes | null);
      },
      reject: (err) => {
        cleanupAbort();
        reject(err);
      },
      timer,
    });
    api.postMessage({ type: "ide-intel-request", id, method, params });
  });
}

export function queryIdeCapabilities(opts?: {
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<IdeCapabilitiesResponse | null> {
  return ideIntelRequest<IdeCapabilitiesResponse>("capabilities", {}, opts);
}

export function queryIdeFolding(
  repoRoot: string,
  relPath: string,
  opts?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<IdeFoldingResponse | null> {
  return ideIntelRequest<IdeFoldingResponse>("folding", { repoRoot, relPath }, opts);
}

export function queryIdeHover(
  repoRoot: string,
  relPath: string,
  line: number,
  column: number,
  opts?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<IdeHoverResponse | null> {
  return ideIntelRequest<IdeHoverResponse>("hover", { repoRoot, relPath, line, column }, opts);
}

export function queryIdeHoverLink(
  repoRoot: string,
  relPath: string,
  line: number,
  column: number,
  link: string,
  opts?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<IdeHoverResponse | null> {
  return ideIntelRequest<IdeHoverResponse>(
    "hoverLink",
    { repoRoot, relPath, line, column, link },
    opts
  );
}

/** Opens an http(s) URL via the host IDE browser handler (or a new tab in standalone web mode). */
export function openExternalUrl(url: string): void {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return;
  const api = getVsCodeApi();
  if (api) {
    api.postMessage({ type: "open-external-url", url: trimmed });
  } else if (typeof window !== "undefined") {
    window.open(trimmed, "_blank", "noopener,noreferrer");
  }
}

export function queryIdeDefinition(
  repoRoot: string,
  relPath: string,
  line: number,
  column: number,
  opts?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<IdeDefinitionResponse | null> {
  return ideIntelRequest<IdeDefinitionResponse>(
    "definition",
    { repoRoot, relPath, line, column },
    opts
  );
}

export function queryIdeDiagnostics(
  repoRoot: string,
  relPath: string,
  opts?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<IdeDiagnosticsResponse | null> {
  return ideIntelRequest<IdeDiagnosticsResponse>("diagnostics", { repoRoot, relPath }, opts);
}

export function queryIdeReferences(
  repoRoot: string,
  relPath: string,
  line: number,
  column: number,
  opts?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<IdeReferencesResponse | null> {
  return ideIntelRequest<IdeReferencesResponse>(
    "references",
    { repoRoot, relPath, line, column },
    opts
  );
}

/** Opens a reviewed location and invokes a native IDE code-intelligence action there. */
export function invokeIdeCodeAction(
  repoRoot: string,
  relPath: string,
  line: number,
  action: "hover" | "definition",
  symbolName?: string | null
): boolean {
  const api = getVsCodeApi();
  if (!api) return false;
  api.postMessage({ type: "code-action", repoRoot, relPath, line, action, symbolName });
  return true;
}

/** Asks the host IDE to open its native SCM/diff view for `relPath` inside `repoRoot`. */
export function openInIdeDiff(repoRoot: string, relPath: string, status?: string): boolean {
  const api = getVsCodeApi();
  if (!api) return false;
  api.postMessage({ type: "open-native-diff", repoRoot, relPath, status });
  return true;
}

export function onIdeContextItem(listener: (item: ReviewContextItem) => void): () => void {
  getVsCodeApi();
  contextListeners.add(listener);
  for (const item of queuedContextItems.splice(0)) listener(item);
  return () => contextListeners.delete(listener);
}

export function onIdeContextFork(
  listener: (request: IdeContextForkRequest) => void
): () => void {
  getVsCodeApi();
  contextForkListeners.add(listener);
  for (const request of queuedContextForks.splice(0)) listener(request);
  return () => contextForkListeners.delete(listener);
}

export function onIdeFocusNote(listener: (note: IdeFocusNote) => boolean | void): () => void {
  getVsCodeApi();
  focusNoteListeners.add(listener);
  const remaining: IdeFocusNote[] = [];
  for (const note of queuedFocusNotes.splice(0)) {
    if (listener(note) === false) remaining.push(note);
  }
  for (const note of remaining) pushBounded(queuedFocusNotes, note);
  return () => focusNoteListeners.delete(listener);
}

/** Reports current review progress to the host IDE status bar. */
export function notifyIdeReviewProgress(
  reviewed: number,
  total: number,
  reviewId: string
): void {
  const api = getVsCodeApi();
  if (!api) return;
  api.postMessage({ type: "review-progress", reviewed, total, reviewId });
}

/** Publishes unresolved review-note locations for native editor markers. */
export function notifyIdeReviewNotes(
  reviewId: string,
  markers: IdeReviewNoteMarker[]
): void {
  const api = getVsCodeApi();
  if (!api) return;
  api.postMessage({ type: "review-notes", reviewId, markers });
}

/** Switches the host IDE between full-width Web Diff and split Native IDE Diff surface. */
export function setIdeDiffSurface(mode: "web" | "native"): boolean {
  const api = getVsCodeApi();
  if (!api) return false;
  api.postMessage({ type: "set-diff-surface", mode });
  return true;
}

/** Loads and scrolls a file inside the host IDE's embedded native diff panel (supporting historical review snapshots). */
export function openNativeDiffFile(
  repoRoot: string,
  relPath: string,
  line: number,
  opts?: { reviewId?: string; repoId?: string; rangeLabel?: string }
): boolean {
  const api = getVsCodeApi();
  if (!api) return false;
  api.postMessage({
    type: "native-diff-open-file",
    repoRoot,
    relPath,
    line,
    ...(opts?.reviewId ? { reviewId: opts.reviewId } : {}),
    ...(opts?.repoId ? { repoId: opts.repoId } : {}),
    ...(opts?.rangeLabel ? { rangeLabel: opts.rangeLabel } : {}),
  });
  return true;
}

/** Synchronizes walkthrough section badges and active line highlight into the native diff editor. */
export function syncNativeDiffWalkthrough(payload: {
  repoRoot: string | null;
  relPath: string | null;
  activeStepId: string | null;
  steps: Array<{ id: string; index: number; startLine: number; endLine: number; title: string }>;
}): boolean {
  const api = getVsCodeApi();
  if (!api) return false;
  api.postMessage({ type: "native-diff-walkthrough", ...payload });
  return true;
}

export function onNativeWalkthroughStep(listener: (stepId: string) => void): () => void {
  getVsCodeApi();
  nativeWalkthroughStepListeners.add(listener);
  return () => nativeWalkthroughStepListeners.delete(listener);
}

export function onNativeCaretChanged(listener: (event: NativeCaretChangedEvent) => void): () => void {
  getVsCodeApi();
  nativeCaretListeners.add(listener);
  return () => nativeCaretListeners.delete(listener);
}

export function onNativeEditorAction(listener: (event: NativeEditorActionEvent) => void): () => void {
  getVsCodeApi();
  nativeEditorActionListeners.add(listener);
  return () => nativeEditorActionListeners.delete(listener);
}

export function onIdeDiagnosticsChanged(
  listener: (event: IdeDiagnosticsPushEvent) => void
): () => void {
  getVsCodeApi();
  diagnosticsChangedListeners.add(listener);
  return () => diagnosticsChangedListeners.delete(listener);
}

export function onIdeIndexingChanged(listener: (indexing: boolean) => void): () => void {
  getVsCodeApi();
  indexingChangedListeners.add(listener);
  return () => indexingChangedListeners.delete(listener);
}

export function onIdeClipboardAction(
  listener: (event: IdeClipboardActionEvent) => void
): () => void {
  getVsCodeApi();
  clipboardActionListeners.add(listener);
  return () => clipboardActionListeners.delete(listener);
}

/** Writes plain text to the host IDE's system clipboard; resolves false when unavailable or timed out. */
export function ideWriteClipboard(text: string, timeoutMs = 3000): Promise<boolean> {
  const api = getVsCodeApi();
  if (!api) return Promise.resolve(false);
  const id = nextId("clip");
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      if (pendingClipboardCalls.delete(id)) resolve(false);
    }, timeoutMs);
    pendingClipboardCalls.set(id, {
      resolve: (res) => resolve(res !== null),
      timer,
    });
    api.postMessage({ type: "clipboard-write", id, text });
  });
}

/** Reads plain text from the host IDE's system clipboard; resolves null when unavailable or timed out. */
export function ideReadClipboard(timeoutMs = 3000): Promise<string | null> {
  const api = getVsCodeApi();
  if (!api) return Promise.resolve(null);
  const id = nextId("clip");
  return new Promise<string | null>((resolve) => {
    const timer = setTimeout(() => {
      if (pendingClipboardCalls.delete(id)) resolve(null);
    }, timeoutMs);
    pendingClipboardCalls.set(id, {
      resolve,
      timer,
    });
    api.postMessage({ type: "clipboard-read", id });
  });
}

/** Requests that the host IDE open or focus a cockpit tab for `path` (e.g. `/` or `/r/<id>`). */
export function openIdeRoute(path: string, title?: string | null): boolean {
  const api = getVsCodeApi();
  if (!api) return false;
  const payload: Record<string, unknown> = { type: "open-route", path };
  if (typeof title === "string" && title.trim()) payload.title = title.trim();
  api.postMessage(payload);
  return true;
}

/** Reports the webview's current active route/review/title to the host IDE and persists state for restart recovery. */
export function notifyIdeRouteChanged(
  path: string,
  reviewId: string | null,
  title?: string | null
): void {
  const api = getVsCodeApi();
  if (!api) return;
  try {
    api.setState?.({ path });
  } catch {
    // Ignore hosts that disallow setState.
  }
  const payload: Record<string, unknown> = { type: "route-changed", path, reviewId };
  if (typeof title === "string" && title.trim()) payload.title = title.trim();
  api.postMessage(payload);
}
