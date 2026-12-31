import { useCallback, useRef, useState } from "react";
import type {
  AskChatTurn,
  ExplainRunOptions,
  ExplainSelectionContext,
} from "../components/explain/ExplainDrawer";
import type { HunkweaveApi } from "../lib/api";
import { buildFunctionExplainPrompt } from "../lib/functionExplain";
import type {
  ExplainDepth,
  ExplainMode,
  ExplainPayload,
  ExplainUiMode,
  HydratedContextItem,
  SessionResponse,
} from "../types/api";

export function explainSelectionKey(ctx: ExplainSelectionContext): string {
  return `${ctx.repoId}:${ctx.filePath}:${ctx.startLine}-${ctx.endLine}:${ctx.selectedText}`;
}

export interface UseExplainAndChatArgs {
  api: HunkweaveApi;
  depth?: ExplainDepth;
  onBeforeOpenExplain: () => void;
}

/** Manages Explain Drawer state, cached Explain outputs, and Ask multi-turn streaming chat. */
export function useExplainAndChat({
  api,
  depth = "guided",
  onBeforeOpenExplain,
}: UseExplainAndChatArgs) {
  const [explainOpen, setExplainOpen] = useState(false);
  const [explainSelection, setExplainSelection] = useState<ExplainSelectionContext | null>(null);
  const [explainMode, setExplainMode] = useState<ExplainUiMode>("auto");
  const [explainLoading, setExplainLoading] = useState(false);
  const [explainError, setExplainError] = useState<string | null>(null);
  const [explainCache, setExplainCache] = useState<
    Record<string, Partial<Record<ExplainUiMode, ExplainPayload>>>
  >({});
  const [explainProgressLogs, setExplainProgressLogs] = useState<string[]>([]);
  const [explainStartedAt, setExplainStartedAt] = useState<number | null>(null);
  const [explainStreamingText, setExplainStreamingText] = useState<string>("");
  const [explainProvider, setExplainProvider] = useState<string>("auto");
  const [explainModel, setExplainModel] = useState<string>("");
  const [explainEffort, setExplainEffort] = useState<string>("");
  const [askChatsBySelection, setAskChatsBySelection] = useState<Record<string, AskChatTurn[]>>({});
  const [askSessionBySelection, setAskSessionBySelection] = useState<
    Record<string, { sessionId: string; provider: string; model: string }>
  >({});

  const explainSeqRef = useRef(0);
  const explainAbortRef = useRef<AbortController | null>(null);
  const askChatSeqRef = useRef(0);
  const askChatAbortRef = useRef<AbortController | null>(null);
  const explainCacheRef = useRef(explainCache);
  explainCacheRef.current = explainCache;
  const askChatsRef = useRef(askChatsBySelection);
  askChatsRef.current = askChatsBySelection;
  const askSessionRef = useRef(askSessionBySelection);
  askSessionRef.current = askSessionBySelection;

  const syncRuntimeFromSession = useCallback((resp: SessionResponse) => {
    setExplainProvider(
      resp.active_provider && resp.active_provider !== "none" ? resp.active_provider : "auto"
    );
    setExplainModel(resp.active_model ?? "");
    setExplainEffort(resp.active_effort ?? "");
  }, []);

  const openExplain = useCallback(
    (ctx: ExplainSelectionContext) => {
      explainSeqRef.current += 1;
      explainAbortRef.current?.abort();
      onBeforeOpenExplain();
      setExplainSelection(ctx);
      setExplainOpen(true);
      setExplainLoading(false);
      setExplainError(null);
      setExplainProgressLogs([]);
      setExplainStreamingText("");
      setExplainStartedAt(null);
    },
    [onBeforeOpenExplain]
  );

  /** Updates the active file/snippet context for auto-sync without closing or hijacking the dock tab. */
  const syncExplainSelection = useCallback((ctx: ExplainSelectionContext) => {
    setExplainSelection((prev) => {
      if (prev && prev.repoId === ctx.repoId && prev.filePath === ctx.filePath) {
        return prev;
      }
      explainSeqRef.current += 1;
      explainAbortRef.current?.abort();
      setExplainLoading(false);
      setExplainError(null);
      setExplainProgressLogs([]);
      setExplainStreamingText("");
      setExplainStartedAt(null);
      return ctx;
    });
  }, []);

  const runExplain = useCallback(
    async (ctx: ExplainSelectionContext, mode: ExplainUiMode, opts?: ExplainRunOptions) => {
      const seq = ++explainSeqRef.current;
      explainAbortRef.current?.abort();
      const abort = new AbortController();
      explainAbortRef.current = abort;

      const selKey = explainSelectionKey(ctx);
      const priorPayload = explainCacheRef.current[selKey]?.[mode] ?? null;

      setExplainSelection(ctx);
      setExplainMode(mode);
      setExplainOpen(true);
      setExplainLoading(true);
      setExplainError(null);
      setExplainProgressLogs([]);
      setExplainStreamingText("");
      setExplainStartedAt(Date.now());

      const runtimeProvider =
        explainProvider && explainProvider !== "none" ? explainProvider : undefined;
      const runtimeModel = explainModel.trim() || undefined;
      const runtimeEffort = explainEffort.trim() || undefined;
      const isSlidesMode = mode === "slides";
      const reqBody = {
        repo_id: ctx.repoId,
        file_path: ctx.filePath,
        content_hash: ctx.contentHash ?? null,
        start_line: ctx.startLine,
        end_line: ctx.endLine,
        selected_text: ctx.selectedText,
        mode: (isSlidesMode ? "ask" : mode) as ExplainMode,
        chapter_summary: ctx.chapterSummary ?? null,
        symbol_name: ctx.symbolName ?? null,
        ...(runtimeProvider ? { provider: runtimeProvider } : {}),
        ...(runtimeModel ? { model: runtimeModel } : {}),
        ...(runtimeEffort ? { effort: runtimeEffort } : {}),
        ...(opts?.hydratedContext && opts.hydratedContext.length > 0
          ? { hydrated_context: opts.hydratedContext }
          : {}),
        ...(isSlidesMode
          ? {
              question: buildFunctionExplainPrompt({
                repoId: ctx.repoId,
                filePath: ctx.filePath,
                symbolName: ctx.symbolName ?? "",
                startLine: ctx.startLine,
                endLine: ctx.endLine,
                code: ctx.selectedText,
                contentHash: ctx.contentHash ?? null,
                chapterSummary: ctx.chapterSummary ?? null,
                kind: "selection",
                followUp: opts?.followUp,
              }),
            }
          : {
              ...(opts?.question ? { question: opts.question } : {}),
              ...(opts?.followUp ? { follow_up: opts.followUp } : {}),
              ...(opts?.followUp && priorPayload?.markdown
                ? { prior_markdown: priorPayload.markdown }
                : {}),
              ...(opts?.followUp && priorPayload?.mermaid
                ? { prior_mermaid: priorPayload.mermaid }
                : {}),
              ...(opts?.followUp && priorPayload?.sanitized_html
                ? { prior_html: priorPayload.sanitized_html }
                : {}),
            }),
        ...(opts?.refresh ? { refresh: true } : {}),
        depth,
      };

      try {
        const payload = api.explainSelectionStream
          ? await api.explainSelectionStream(reqBody, {
              signal: abort.signal,
              onProgress: (msg) => {
                if (seq !== explainSeqRef.current) return;
                setExplainProgressLogs((prev) =>
                  prev[prev.length - 1] === msg ? prev : [...prev, msg].slice(-80)
                );
              },
              onDelta: (delta) => {
                if (seq !== explainSeqRef.current) return;
                setExplainStreamingText((prev) => prev + delta);
              },
            })
          : await api.explainSelection(reqBody);
        if (seq === explainSeqRef.current) {
          setExplainCache((prev) => ({
            ...prev,
            [selKey]: {
              ...(prev[selKey] ?? {}),
              [mode]: payload,
            },
          }));
        }
      } catch (err) {
        if (
          seq === explainSeqRef.current &&
          !(err instanceof DOMException && err.name === "AbortError")
        ) {
          setExplainError(err instanceof Error ? err.message : "Explain failed");
        }
      } finally {
        if (seq === explainSeqRef.current) {
          setExplainLoading(false);
          setExplainStreamingText("");
        }
      }
    },
    [api, depth, explainProvider, explainModel, explainEffort]
  );

  const sendAskMessage = useCallback(
    async (
      ctx: ExplainSelectionContext,
      text: string,
      hydratedContext?: HydratedContextItem[]
    ) => {
      const selKey = explainSelectionKey(ctx);
      const trimmed = text.trim();
      if (!trimmed) return;

      const seq = ++askChatSeqRef.current;
      askChatAbortRef.current?.abort();
      const abort = new AbortController();
      askChatAbortRef.current = abort;

      const existingTurns = (askChatsRef.current[selKey] ?? []).filter(
        (t) => !t.streaming && !t.error && t.content.trim()
      );
      const nextHistory = [
        ...existingTurns.map((t) => ({ role: t.role, content: t.content })),
        { role: "user" as const, content: trimmed },
      ];

      const userTurnId = `u-${Date.now()}-${seq}`;
      const assistantTurnId = `a-${Date.now()}-${seq}`;
      const startedAt = Date.now();

      setAskChatsBySelection((prev) => ({
        ...prev,
        [selKey]: [
          ...(prev[selKey] ?? []),
          { id: userTurnId, role: "user", content: trimmed },
          {
            id: assistantTurnId,
            role: "assistant",
            content: "",
            streaming: true,
            status: "Thinking…",
            startedAt,
          },
        ],
      }));

      const runtimeProvider =
        explainProvider && explainProvider !== "none" ? explainProvider : undefined;
      const runtimeModel = explainModel.trim() || undefined;
      const runtimeEffort = explainEffort.trim() || undefined;
      const providerKey = runtimeProvider ?? "auto";
      const modelKey = runtimeModel ?? "";
      const storedSession = askSessionRef.current[selKey];
      const activeSessionId =
        storedSession &&
        storedSession.provider === providerKey &&
        storedSession.model === modelKey
          ? storedSession.sessionId
          : undefined;

      try {
        if (api.askChatStream) {
          const resp = await api.askChatStream(
            {
              repo_id: ctx.repoId,
              file_path: ctx.filePath,
              content_hash: ctx.contentHash ?? null,
              start_line: ctx.startLine,
              end_line: ctx.endLine,
              selected_text: ctx.selectedText,
              chapter_summary: ctx.chapterSummary ?? null,
              symbol_name: ctx.symbolName ?? null,
              ...(runtimeProvider ? { provider: runtimeProvider } : {}),
              ...(runtimeModel ? { model: runtimeModel } : {}),
              ...(runtimeEffort ? { effort: runtimeEffort } : {}),
              ...(hydratedContext && hydratedContext.length > 0
                ? { hydrated_context: hydratedContext }
                : {}),
              ...(activeSessionId ? { session_id: activeSessionId } : {}),
              messages: nextHistory,
              depth,
            },
            {
              signal: abort.signal,
              onProgress: (msg) => {
                if (seq !== askChatSeqRef.current) return;
                setAskChatsBySelection((prev) => ({
                  ...prev,
                  [selKey]: (prev[selKey] ?? []).map((t) =>
                    t.id === assistantTurnId ? { ...t, status: msg } : t
                  ),
                }));
              },
              onDelta: (delta) => {
                if (seq !== askChatSeqRef.current) return;
                setAskChatsBySelection((prev) => ({
                  ...prev,
                  [selKey]: (prev[selKey] ?? []).map((t) =>
                    t.id === assistantTurnId
                      ? { ...t, content: t.content + delta, status: "Streaming…" }
                      : t
                  ),
                }));
              },
            }
          );
          if (seq === askChatSeqRef.current) {
            if (resp.session_id) {
              setAskSessionBySelection((prev) => ({
                ...prev,
                [selKey]: {
                  sessionId: resp.session_id!,
                  provider: providerKey,
                  model: modelKey,
                },
              }));
            }
            setAskChatsBySelection((prev) => ({
              ...prev,
              [selKey]: (prev[selKey] ?? []).map((t) =>
                t.id === assistantTurnId
                  ? {
                      ...t,
                      content: resp.reply || t.content,
                      streaming: false,
                      status: undefined,
                      usage: resp.usage,
                      provider: resp.provider,
                      model: resp.model,
                    }
                  : t
              ),
            }));
          }
        } else {
          const fallback = await api.explainSelection({
            repo_id: ctx.repoId,
            file_path: ctx.filePath,
            content_hash: ctx.contentHash ?? null,
            start_line: ctx.startLine,
            end_line: ctx.endLine,
            selected_text: ctx.selectedText,
            mode: "ask",
            chapter_summary: ctx.chapterSummary ?? null,
            symbol_name: ctx.symbolName ?? null,
            ...(runtimeProvider ? { provider: runtimeProvider } : {}),
            ...(runtimeModel ? { model: runtimeModel } : {}),
            ...(runtimeEffort ? { effort: runtimeEffort } : {}),
            ...(hydratedContext && hydratedContext.length > 0
              ? { hydrated_context: hydratedContext }
              : {}),
            question: trimmed,
            depth,
          });
          if (seq === askChatSeqRef.current) {
            setAskChatsBySelection((prev) => ({
              ...prev,
              [selKey]: (prev[selKey] ?? []).map((t) =>
                t.id === assistantTurnId
                  ? {
                      ...t,
                      content: fallback.markdown ?? "",
                      streaming: false,
                      status: undefined,
                      provider: runtimeProvider,
                      model: runtimeModel,
                    }
                  : t
              ),
            }));
          }
        }
      } catch (err) {
        if (seq !== askChatSeqRef.current) return;
        if (err instanceof DOMException && err.name === "AbortError") {
          setAskChatsBySelection((prev) => ({
            ...prev,
            [selKey]: (prev[selKey] ?? []).map((t) =>
              t.id === assistantTurnId ? { ...t, streaming: false, status: undefined } : t
            ),
          }));
          return;
        }
        const message = err instanceof Error ? err.message : "Chat failed";
        setAskChatsBySelection((prev) => ({
          ...prev,
          [selKey]: (prev[selKey] ?? []).map((t) =>
            t.id === assistantTurnId
              ? { ...t, streaming: false, status: undefined, error: message }
              : t
          ),
        }));
      }
    },
    [api, depth, explainProvider, explainModel, explainEffort]
  );

  const stopAskChat = useCallback(() => {
    askChatAbortRef.current?.abort();
  }, []);

  const clearAskChat = useCallback(
    (ctx: ExplainSelectionContext) => {
      askChatAbortRef.current?.abort();
      const selKey = explainSelectionKey(ctx);
      const stored = askSessionRef.current[selKey];
      if (stored?.sessionId) {
        void api.closeAskChatSession?.(stored.sessionId).catch(() => {});
      }
      setAskChatsBySelection((prev) => {
        const next = { ...prev };
        delete next[selKey];
        return next;
      });
      setAskSessionBySelection((prev) => {
        const next = { ...prev };
        delete next[selKey];
        return next;
      });
    },
    [api]
  );

  const abortAll = useCallback(() => {
    explainAbortRef.current?.abort();
    askChatAbortRef.current?.abort();
  }, []);

  const closeExplain = useCallback(() => {
    abortAll();
    setExplainOpen(false);
  }, [abortAll]);

  const selKey = explainSelection ? explainSelectionKey(explainSelection) : null;
  const modesForSelection = selKey ? explainCache[selKey] : undefined;
  const currentExplainPayload = modesForSelection?.[explainMode] ?? null;
  const availableExplainModes = modesForSelection
    ? (Object.keys(modesForSelection) as ExplainUiMode[])
    : [];
  const currentAskTurns = selKey ? askChatsBySelection[selKey] ?? [] : [];
  const currentProviderKey =
    explainProvider && explainProvider !== "none" ? explainProvider : "auto";
  const currentModelKey = explainModel.trim();
  const storedAskSession = selKey ? askSessionBySelection[selKey] : undefined;
  const askSessionActive = Boolean(
    storedAskSession &&
      storedAskSession.provider === currentProviderKey &&
      storedAskSession.model === currentModelKey
  );

  return {
    explainOpen,
    setExplainOpen,
    explainSelection,
    explainMode,
    setExplainMode,
    explainLoading,
    explainError,
    setExplainError,
    explainProgressLogs,
    explainStartedAt,
    explainStreamingText,
    explainProvider,
    setExplainProvider,
    explainModel,
    setExplainModel,
    explainEffort,
    setExplainEffort,
    currentExplainPayload,
    availableExplainModes,
    currentAskTurns,
    askSessionActive,
    syncRuntimeFromSession,
    openExplain,
    syncExplainSelection,
    runExplain,
    closeExplain,
    sendAskMessage,
    stopAskChat,
    clearAskChat,
    abortAll,
  };
}
