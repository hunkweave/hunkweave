import type {
  AnalysisProgress,
  AnalyzeOptions,
  AskChatRequest,
  AskChatResponse,
  ChapterReviewedResponse,
  ContextSyncResponse,
  DeleteNoteResponse,
  ExplainPayload,
  ExplainRequest,
  ExportMarkdownResponse,
  ExportPromptResponse,
  FileContextQuery,
  FileContextResponse,
  BlastRadiusResponse,
  DocDriftReport,
  FileSummaryRequest,
  FileSummaryResponse,
  HydrateContextRequest,
  HydrateContextResponse,
  IndexSyncReport,
  HealthResponse,
  CliUpgradeResponse,
  HunkStatusResponse,
  PromptsResponse,
  ProviderModels,
  RepoContextHealth,
  RepoMap,
  RerunResponse,
  ResolveAllNotesResponse,
  ReviewNote,
  ReviewNoteDraft,
  SessionResponse,
  SymbolCallSites,
  UpdateNoteRequest,
  WalkthroughRequest,
  WalkthroughResponse,
} from "../types/api";
import type { FoldRange } from "../types/ideIntel";
import type { ForkContextPreview } from "../types/start";
import {
  idePostSseStream,
  ideRequestJson,
  ideStreamAnalysis,
  isIdeHost,
} from "./ideBridge";

export interface HunkweaveApi {
  getSession(): Promise<SessionResponse>;
  refreshReview(opts?: { ignore_whitespace?: boolean }): Promise<{ revision: number }>;
  previewVerificationVersion(): Promise<ForkContextPreview>;
  startVerificationVersion(fingerprint: string): Promise<{ review_id: string }>;
  getRevision(): Promise<{ revision: number }>;
  watchReview?: () => Promise<{ revision: number; changed: boolean }>;
  streamAnalysis(
    onProgress: (progress: AnalysisProgress) => void,
    onError?: (message: string) => void
  ): () => void;
  rerunAnalysis(opts: AnalyzeOptions): Promise<RerunResponse>;
  getFileContext(query: FileContextQuery): Promise<FileContextResponse>;
  getCallSites?(query: {
    repo_id: string;
    file_path: string;
    symbol: string;
  }): Promise<SymbolCallSites>;
  getRepoMap?(repoId?: string): Promise<RepoMap>;
  getContextHealth?(repoId?: string): Promise<RepoContextHealth>;
  syncContextFromReview?(req?: {
    target_file?: string;
    repo_id?: string;
    provider?: string;
    model?: string;
  }): Promise<ContextSyncResponse>;
  generateWalkthrough?(req: WalkthroughRequest): Promise<WalkthroughResponse>;
  getFileFolding?(req: {
    repo_id: string;
    file_path: string;
  }): Promise<{ ranges: FoldRange[]; source: "ast" | "heuristic" | string }>;
  hydrateContext?(req: HydrateContextRequest): Promise<HydrateContextResponse>;
  syncIndex?(repoId?: string): Promise<IndexSyncReport>;
  getDocDrift?(repoId?: string): Promise<DocDriftReport>;
  getBlastRadius?(): Promise<BlastRadiusResponse>;
  setHunkStatus(contentHash: string, reviewed: boolean): Promise<HunkStatusResponse>;
  setChapterReviewed(chapterId: string, reviewed: boolean): Promise<ChapterReviewedResponse>;
  resetReviewedProgress?(): Promise<{ cleared_count: number }>;
  createNote(draft: ReviewNoteDraft): Promise<ReviewNote>;
  resolveAllNotes(): Promise<ResolveAllNotesResponse>;
  updateNote(id: string, body: UpdateNoteRequest): Promise<ReviewNote>;
  deleteNote(id: string): Promise<DeleteNoteResponse>;
  exportAgentPrompt(noteIds?: string[]): Promise<ExportPromptResponse>;
  exportMarkdown(): Promise<ExportMarkdownResponse>;
  explainSelection(req: ExplainRequest): Promise<ExplainPayload>;
  explainSelectionStream?: (
    req: ExplainRequest,
    opts?: {
      onProgress?: (message: string) => void;
      onDelta?: (delta: string) => void;
      signal?: AbortSignal;
    }
  ) => Promise<ExplainPayload>;
  askChatStream?: (
    req: AskChatRequest,
    opts?: {
      onProgress?: (message: string) => void;
      onDelta?: (delta: string) => void;
      signal?: AbortSignal;
    }
  ) => Promise<AskChatResponse>;
  summarizeFile?: (req: FileSummaryRequest) => Promise<FileSummaryResponse>;
  summarizeFileStream?: (
    req: FileSummaryRequest,
    opts?: {
      onProgress?: (message: string) => void;
      onDelta?: (delta: string) => void;
      signal?: AbortSignal;
    }
  ) => Promise<FileSummaryResponse>;
  closeAskChatSession?: (sessionId: string) => Promise<void>;
  getProviderModels?(provider: string, refresh?: boolean): Promise<ProviderModels>;
}

export function fetchProviderModels(provider: string, refresh = false): Promise<ProviderModels> {
  const params = new URLSearchParams({ provider });
  if (refresh) params.set("refresh", "true");
  return requestJson<ProviderModels>(`/api/providers/models?${params.toString()}`);
}

export function fetchHealth(): Promise<HealthResponse> {
  return requestJson<HealthResponse>("/api/v1/health");
}

export function checkCliUpgrade(opts?: { prerelease?: boolean }): Promise<CliUpgradeResponse> {
  return requestJson<CliUpgradeResponse>("/api/cli/upgrade/check", {
    method: "POST",
    body: JSON.stringify({ prerelease: Boolean(opts?.prerelease) }),
  });
}

export function runCliUpgrade(opts?: {
  prerelease?: boolean;
  force?: boolean;
}): Promise<CliUpgradeResponse> {
  return requestJson<CliUpgradeResponse>("/api/cli/upgrade", {
    method: "POST",
    body: JSON.stringify({
      prerelease: Boolean(opts?.prerelease),
      force: Boolean(opts?.force),
    }),
  });
}

export function fetchPrompts(): Promise<PromptsResponse> {
  return requestJson<PromptsResponse>("/api/prompts");
}

export function updatePrompt(id: string, template: string): Promise<PromptsResponse> {
  return requestJson<PromptsResponse>(`/api/prompts/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify({ template }),
  });
}

export function resetPrompt(id: string): Promise<PromptsResponse> {
  return requestJson<PromptsResponse>(`/api/prompts/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function resetAllPrompts(): Promise<PromptsResponse> {
  return requestJson<PromptsResponse>("/api/prompts", {
    method: "DELETE",
  });
}

/** A failed request that keeps its HTTP status, so callers can react to e.g. a 409. */
export class HttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

/** The server's answer when a closed (evicted) PR review is used without reopening it. */
export const REVIEW_NOT_OPEN = "review is not open; reload to reopen it";

export function isReviewNotOpen(err: unknown): boolean {
  return err instanceof HttpError && err.status === 404 && err.message === REVIEW_NOT_OPEN;
}

/** `api` whose requests also report a closed review to `onNotOpen`; they still reject. */
export function watchNotOpen(api: HunkweaveApi, onNotOpen: () => void): HunkweaveApi {
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(api)) {
    if (typeof value !== "function") {
      wrapped[key] = value;
      continue;
    }
    wrapped[key] = (...args: unknown[]) => {
      const result: unknown = (value as (...a: unknown[]) => unknown)(...args);
      if (!(result instanceof Promise)) return result;
      return result.catch((err: unknown) => {
        if (isReviewNotOpen(err)) onNotOpen();
        throw err;
      });
    };
  }
  return wrapped as unknown as HunkweaveApi;
}

async function parseErrorResponse(response: Response): Promise<never> {
  const text = await response.text().catch(() => "");
  let message = text.trim() || `HTTP ${response.status}`;
  try {
    const data = JSON.parse(text) as { error?: string };
    if (data.error) {
      message = data.error;
    }
  } catch {
    // Preserve plain-text error response (e.g., 401/403 from auth/CSRF middleware).
  }
  throw new HttpError(message, response.status);
}

export async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  if (isIdeHost()) {
    return ideRequestJson<T>(url, init);
  }
  const response = await fetch(url, {
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  if (!response.ok) {
    return parseErrorResponse(response);
  }

  return (await response.json()) as T;
}

export function fetchReviewSession(reviewId: string): Promise<SessionResponse> {
  return requestJson<SessionResponse>(`/api/r/${encodeURIComponent(reviewId)}/session`);
}

async function postSseStream<TReq, TRes>(
  url: string,
  req: TReq,
  opts?: {
    onProgress?: (message: string) => void;
    onDelta?: (delta: string) => void;
    signal?: AbortSignal;
  }
): Promise<TRes> {
  if (isIdeHost()) {
    return idePostSseStream<TReq, TRes>(url, req, opts);
  }
  const response = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(req),
    signal: opts?.signal,
  });

  if (!response.ok) {
    return parseErrorResponse(response);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Streaming response body is unavailable");
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let finalResult: TRes | null = null;
  let streamError: string | null = null;

  const dispatchBlock = (block: string) => {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (!rawLine || rawLine.startsWith(":")) continue;
      if (rawLine.startsWith("event:")) {
        eventName = rawLine.slice(6).trim();
      } else if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    const rawData = dataLines.join("\n");
    if (!rawData) return;

    if (eventName === "progress") {
      try {
        const parsed = JSON.parse(rawData) as { message?: string };
        if (parsed.message) opts?.onProgress?.(parsed.message);
      } catch {
        opts?.onProgress?.(rawData);
      }
    } else if (eventName === "delta") {
      try {
        const parsed = JSON.parse(rawData) as { delta?: string };
        if (parsed.delta) opts?.onDelta?.(parsed.delta);
      } catch {
        opts?.onDelta?.(rawData);
      }
    } else if (eventName === "result") {
      try {
        finalResult = JSON.parse(rawData) as TRes;
      } catch {
        streamError = "Malformed JSON in streaming result";
      }
    } else if (eventName === "error") {
      try {
        const parsed = JSON.parse(rawData) as { error?: string };
        streamError = parsed.error || rawData;
      } catch {
        streamError = rawData;
      }
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (value) {
      buffer += decoder.decode(value, { stream: !done });
    } else if (done) {
      buffer += decoder.decode();
    }

    let match = /\r?\n\r?\n/.exec(buffer);
    while (match !== null) {
      const block = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      dispatchBlock(block);
      match = /\r?\n\r?\n/.exec(buffer);
    }

    if (done) {
      if (buffer.trim()) dispatchBlock(buffer);
      break;
    }
  }

  if (streamError) {
    throw new Error(streamError);
  }
  if (!finalResult) {
    throw new Error("Stream ended without a result");
  }
  return finalResult;
}

/** `/r/<id>` → id; anything else is not a review page. */
export function reviewIdFromPath(pathname: string): string | null {
  const match = /^\/r\/([^/]+)\/?$/.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function createHunkweaveApi(reviewId: string): HunkweaveApi {
  const base = `/api/r/${encodeURIComponent(reviewId)}`;
  const u = (path: string) => `${base}${path}`;

  return {
    getSession() {
      return requestJson<SessionResponse>(u("/session"));
    },

    refreshReview(opts) {
      return requestJson<{ revision: number }>(
        u("/refresh"),
        opts
          ? { method: "POST", body: JSON.stringify(opts) }
          : { method: "POST" }
      );
    },

    previewVerificationVersion() {
      return requestJson<ForkContextPreview>(u("/verify-version/preview"), {
        method: "POST",
        body: JSON.stringify({}),
      });
    },

    startVerificationVersion(fingerprint) {
      return requestJson<{ review_id: string }>(u("/verify-version"), {
        method: "POST",
        body: JSON.stringify({ fingerprint }),
      });
    },

    getRevision() {
      return requestJson<{ revision: number }>(u("/revision"));
    },

    watchReview() {
      return requestJson<{ revision: number; changed: boolean }>(u("/watch"));
    },

    streamAnalysis(onProgress, onError) {
      if (isIdeHost()) {
        return ideStreamAnalysis(u("/analysis/stream"), onProgress, onError);
      }
      const source = new EventSource(u("/analysis/stream"), {
        withCredentials: true,
      });
      let closed = false;

      source.onmessage = (event) => {
        try {
          const parsed = JSON.parse(event.data) as AnalysisProgress;
          onProgress(parsed);
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            ("Complete" in parsed || "Failed" in parsed)
          ) {
            closed = true;
            source.close();
          }
        } catch (err) {
          onError?.(err instanceof Error ? err.message : "Failed to parse SSE event");
        }
      };

      source.onerror = () => {
        if (!closed) {
          closed = true;
          source.close();
          onError?.("Analysis stream connection interrupted");
        }
      };

      return () => {
        closed = true;
        source.close();
      };
    },

    rerunAnalysis(opts) {
      return requestJson<RerunResponse>(u("/analysis/rerun"), {
        method: "POST",
        body: JSON.stringify(opts),
      });
    },

    getFileContext(query) {
      const params = new URLSearchParams({
        repo_id: query.repo_id,
        path: query.path,
      });
      if (query.side) params.set("side", query.side);
      if (query.start_line !== undefined) params.set("start_line", String(query.start_line));
      if (query.end_line !== undefined) params.set("end_line", String(query.end_line));
      if (query.full_diff !== undefined) params.set("full_diff", String(query.full_diff));
      return requestJson<FileContextResponse>(u(`/file-context?${params.toString()}`));
    },

    getCallSites(query) {
      const params = new URLSearchParams({
        repo_id: query.repo_id,
        file_path: query.file_path,
        symbol: query.symbol,
      });
      return requestJson<SymbolCallSites>(u(`/call-sites?${params.toString()}`));
    },

    getRepoMap(repoId) {
      const params = repoId ? `?${new URLSearchParams({ repo_id: repoId }).toString()}` : "";
      return requestJson<RepoMap>(u(`/repo-map${params}`));
    },

    getContextHealth(repoId) {
      const params = repoId ? `?${new URLSearchParams({ repo_id: repoId }).toString()}` : "";
      return requestJson<RepoContextHealth>(u(`/context-health${params}`));
    },

    syncContextFromReview(req) {
      return requestJson<ContextSyncResponse>(u("/context-sync"), {
        method: "POST",
        body: JSON.stringify(req ?? {}),
      });
    },

    generateWalkthrough(req) {
      return requestJson<WalkthroughResponse>(u("/walkthrough"), {
        method: "POST",
        body: JSON.stringify(req),
      });
    },

    getFileFolding(req) {
      return requestJson<{ ranges: FoldRange[]; source: "ast" | "heuristic" | string }>(
        u("/folding"),
        {
          method: "POST",
          body: JSON.stringify(req),
        }
      );
    },

    hydrateContext(req) {
      return requestJson<HydrateContextResponse>(u("/context/hydrate"), {
        method: "POST",
        body: JSON.stringify(req),
      });
    },

    syncIndex(repoId) {
      const qs = repoId ? `?repo_id=${encodeURIComponent(repoId)}` : "";
      return requestJson<IndexSyncReport>(u(`/index/sync${qs}`), { method: "POST" });
    },

    getDocDrift(repoId) {
      const qs = repoId ? `?repo_id=${encodeURIComponent(repoId)}` : "";
      return requestJson<DocDriftReport>(u(`/context/drift${qs}`));
    },

    getBlastRadius() {
      return requestJson<BlastRadiusResponse>(u("/blast-radius"));
    },

    setHunkStatus(contentHash, reviewed) {
      return requestJson<HunkStatusResponse>(
        u(`/hunks/${encodeURIComponent(contentHash)}/status`),
        {
          method: "PUT",
          body: JSON.stringify({ reviewed }),
        }
      );
    },

    setChapterReviewed(chapterId, reviewed) {
      return requestJson<ChapterReviewedResponse>(
        u(`/chapters/${encodeURIComponent(chapterId)}/reviewed`),
        {
          method: "POST",
          body: JSON.stringify({ reviewed }),
        }
      );
    },

    resetReviewedProgress() {
      return requestJson<{ cleared_count: number }>(u("/reviewed/reset"), {
        method: "POST",
      });
    },

    createNote(draft) {
      return requestJson<ReviewNote>(u("/notes"), {
        method: "POST",
        body: JSON.stringify(draft),
      });
    },

    resolveAllNotes() {
      return requestJson<ResolveAllNotesResponse>(u("/notes/resolve-all"), {
        method: "POST",
      });
    },

    updateNote(id, body) {
      return requestJson<ReviewNote>(u(`/notes/${encodeURIComponent(id)}`), {
        method: "PATCH",
        body: JSON.stringify(body),
      });
    },

    deleteNote(id) {
      return requestJson<DeleteNoteResponse>(u(`/notes/${encodeURIComponent(id)}`), {
        method: "DELETE",
      });
    },

    exportAgentPrompt(noteIds) {
      return requestJson<ExportPromptResponse>(u("/export/agent-prompt"), {
        method: "POST",
        body: JSON.stringify(noteIds ? { note_ids: noteIds } : {}),
      });
    },

    exportMarkdown() {
      return requestJson<ExportMarkdownResponse>(u("/export/markdown"), {
        method: "POST",
      });
    },

    explainSelection(req) {
      return requestJson<ExplainPayload>(u("/explain"), {
        method: "POST",
        body: JSON.stringify(req),
      });
    },

    explainSelectionStream(req, opts) {
      return postSseStream<ExplainRequest, ExplainPayload>(u("/explain/stream"), req, opts);
    },

    askChatStream(req, opts) {
      return postSseStream<AskChatRequest, AskChatResponse>(u("/explain/chat/stream"), req, opts);
    },

    summarizeFile(req) {
      return requestJson<FileSummaryResponse>(u("/file-summary"), {
        method: "POST",
        body: JSON.stringify(req),
      });
    },

    summarizeFileStream(req, opts) {
      return postSseStream<FileSummaryRequest, FileSummaryResponse>(u("/file-summary/stream"), req, opts);
    },

    async closeAskChatSession(sessionId) {
      if (isIdeHost()) {
        await ideRequestJson<void>(u(`/explain/chat/session/${encodeURIComponent(sessionId)}`), {
          method: "DELETE",
        });
        return;
      }
      const response = await fetch(u(`/explain/chat/session/${encodeURIComponent(sessionId)}`), {
        method: "DELETE",
        credentials: "same-origin",
      });
      if (!response.ok) {
        return parseErrorResponse(response);
      }
    },

    getProviderModels(provider, refresh = false) {
      return fetchProviderModels(provider, refresh);
    },
  };
}

/** The API of the review this page shows. */
export const hunkweaveApi: HunkweaveApi = createHunkweaveApi(
  typeof window === "undefined" ? "" : reviewIdFromPath(window.location.pathname) ?? ""
);
