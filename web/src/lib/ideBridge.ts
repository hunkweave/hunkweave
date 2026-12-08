import type { AnalysisProgress } from "../types/api";
import { HttpError } from "./api";

export interface VsCodeApi {
  postMessage(message: unknown): void;
  getState?: () => unknown;
  setState?: (state: unknown) => void;
}

export type IdeThemeKind = "light" | "dark";

declare global {
  interface Window {
    acquireVsCodeApi?: () => VsCodeApi;
    __HUNKWEAVE_JETBRAINS_POST__?: (json: string) => void;
    __HUNKWEAVE_INITIAL_PATH__?: string;
    __HUNKWEAVE_INITIAL_THEME__?: IdeThemeKind;
  }
}

type ApiResponseMessage = {
  type: "api-response";
  id: string;
  ok: boolean;
  status: number;
  bodyText: string;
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

type HostMessage =
  | ApiResponseMessage
  | SsePostEventMessage
  | SsePostDoneMessage
  | SsePostErrorMessage
  | SseGetMessage
  | SseGetErrorMessage
  | HostNavigateMessage
  | HostThemeMessage;

let cachedVsCodeApi: VsCodeApi | null | undefined;
let nextRequestSeq = 1;
let listenerInstalled = false;

interface PendingApiCall {
  resolve: (bodyText: string) => void;
  reject: (err: Error) => void;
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

const pendingApiCalls = new Map<string, PendingApiCall>();
const pendingPostSse = new Map<string, PendingPostSse<unknown>>();
const pendingGetSse = new Map<string, PendingGetSse>();
const navigateListeners = new Set<(path: string) => void>();
const themeListeners = new Set<(theme: IdeThemeKind) => void>();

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
  const msg = event.data as Partial<HostMessage> | null;
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

  if (msg.type === "navigate" && typeof msg.path === "string") {
    for (const listener of navigateListeners) {
      listener(msg.path);
    }
    return;
  }

  if (msg.type === "theme" && (msg.theme === "light" || msg.theme === "dark")) {
    for (const listener of themeListeners) {
      listener(msg.theme);
    }
    return;
  }

  if (msg.type === "api-response" && typeof msg.id === "string") {
    const pending = pendingApiCalls.get(msg.id);
    if (!pending) return;
    pendingApiCalls.delete(msg.id);
    const bodyText = typeof msg.bodyText === "string" ? msg.bodyText : "";
    if (msg.ok) {
      pending.resolve(bodyText);
    } else {
      pending.reject(parseApiError(typeof msg.status === "number" ? msg.status : 500, bodyText));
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
      pending.finalResult = JSON.parse(rawData);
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
  } else if (typeof window.__HUNKWEAVE_JETBRAINS_POST__ === "function") {
    const jbPost = window.__HUNKWEAVE_JETBRAINS_POST__;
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
  }
  return cachedVsCodeApi;
}

/** Resets cached VS Code API handle (for unit tests). */
export function resetIdeBridgeForTests(): void {
  cachedVsCodeApi = undefined;
  pendingApiCalls.clear();
  pendingPostSse.clear();
  pendingGetSse.clear();
  navigateListeners.clear();
  themeListeners.clear();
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
  const raw = window.__HUNKWEAVE_INITIAL_PATH__;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

/** Subscribes to IDE-initiated route changes (`/` or `/r/<id>`). */
export function subscribeIdeNavigate(handler: (path: string) => void): () => void {
  getVsCodeApi();
  navigateListeners.add(handler);
  return () => {
    navigateListeners.delete(handler);
  };
}

/** Initial color theme injected by the IDE host webview wrapper, if any. */
export function getInitialIdeTheme(): IdeThemeKind | null {
  if (typeof window === "undefined") return null;
  const raw = window.__HUNKWEAVE_INITIAL_THEME__;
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
  const id = nextId("req");
  const method = init?.method ?? "GET";
  const body = typeof init?.body === "string" ? init.body : undefined;
  return new Promise<T>((resolve, reject) => {
    pendingApiCalls.set(id, {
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

/** Asks the host IDE to open `relPath` inside `repoRoot` at 1-based `line`. */
export function openInIdeEditor(repoRoot: string, relPath: string, line: number): boolean {
  const api = getVsCodeApi();
  if (!api) return false;
  api.postMessage({ type: "open-file", repoRoot, relPath, line });
  return true;
}

/** Asks the host IDE to open its native SCM/diff view for `relPath` inside `repoRoot`. */
export function openInIdeDiff(repoRoot: string, relPath: string, status?: string): boolean {
  const api = getVsCodeApi();
  if (!api) return false;
  api.postMessage({ type: "open-native-diff", repoRoot, relPath, status });
  return true;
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
