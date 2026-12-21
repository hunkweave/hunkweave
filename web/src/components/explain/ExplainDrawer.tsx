import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { HighlighterCore } from "shiki/core";
import { detectLanguageFromPath } from "../../lib/diff";
import { parseCliAuthError } from "../../lib/authError";
import { invokeIdeCodeAction, isIdeHost } from "../../lib/ideBridge";
import { Markdown } from "../../lib/markdown";
import {
  ensureShikiLanguage,
  getShikiHighlighter,
  highlightLinesSync,
} from "../../lib/shiki";
import { useTheme } from "../../lib/theme";
import type { AiUsage, ExplainMode, ExplainPayload } from "../../types/api";
import { ElapsedTimer, TokenUsageBadge } from "../analysis/AnalysisProgressTree";
import { IconMaximize } from "../ui/Icons";
import { MermaidLightbox, buildMermaidSrcDoc } from "./MermaidLightbox";

export interface ExplainSelectionContext {
  repoId: string;
  filePath: string;
  contentHash?: string | null;
  startLine: number;
  endLine: number;
  selectedText: string;
  chapterSummary?: string | null;
  symbolName?: string | null;
}

export interface ExplainRunOptions {
  question?: string;
  followUp?: string;
  refresh?: boolean;
}

export interface AskChatTurn {
  id: string;
  role: "user" | "assistant";
  content: string;
  streaming?: boolean;
  status?: string;
  startedAt?: number;
  usage?: AiUsage;
  provider?: string;
  model?: string;
  error?: string;
}

export interface ExplainDrawerProps {
  open: boolean;
  selection: ExplainSelectionContext | null;
  repoRoot?: string | null;
  mode: ExplainMode;
  loading: boolean;
  error: string | null;
  payload: ExplainPayload | null;
  availableModes?: ExplainMode[];
  progressLogs?: string[];
  streamingText?: string;
  startedAt?: number | null;
  askTurns?: AskChatTurn[];
  askSessionActive?: boolean;
  onSendAskMessage?: (message: string) => void;
  onStopAskChat?: () => void;
  onClearAskChat?: () => void;
  onModeChange: (mode: ExplainMode) => void;
  onRunExplain?: (mode: ExplainMode, opts?: ExplainRunOptions) => void;
  onClose: () => void;
}

const MODE_TABS: Array<{ mode: ExplainMode; label: string; help: string }> = [
  { mode: "auto", label: "Auto", help: "Best-fit format chosen automatically by the model." },
  {
    mode: "example",
    label: "Worked Example",
    help: "Step-by-step trace with concrete input/output values.",
  },
  {
    mode: "diagram",
    label: "Diagram",
    help: "Visual Mermaid flow or sequence diagram plus explanation.",
  },
  {
    mode: "interactive_html",
    label: "Interactive HTML",
    help: "Sandboxed interactive walkthrough widget.",
  },
  {
    mode: "ask",
    label: "Ask",
    help: "Multi-turn streaming chat with live replies and token usage.",
  },
];

const MIN_IFRAME_HEIGHT = 120;
const MAX_IFRAME_HEIGHT = 1200;
const DEFAULT_IFRAME_HEIGHT = 360;

let lastExplainMermaidTheme: string | null = null;

export function ExplainDrawer({
  open,
  selection,
  repoRoot,
  mode,
  loading,
  error,
  payload,
  availableModes,
  progressLogs = [],
  streamingText = "",
  startedAt = null,
  askTurns = [],
  askSessionActive = false,
  onSendAskMessage,
  onStopAskChat,
  onClearAskChat,
  onModeChange,
  onRunExplain,
  onClose,
}: ExplainDrawerProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const progressBoxRef = useRef<HTMLDivElement | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const [iframeHeight, setIframeHeight] = useState<number>(DEFAULT_IFRAME_HEIGHT);
  const [mermaidSvg, setMermaidSvg] = useState<string | null>(null);
  const [mermaidError, setMermaidError] = useState<string | null>(null);
  const [mermaidZoomOpen, setMermaidZoomOpen] = useState(false);
  const [snippetExpanded, setSnippetExpanded] = useState(true);
  const [highlighter, setHighlighter] = useState<HighlighterCore | null>(null);
  const [shikiLangTick, setShikiLangTick] = useState(0);
  const [chatInput, setChatInput] = useState("");
  const [followUpInput, setFollowUpInput] = useState("");
  const [copiedAuthCmd, setCopiedAuthCmd] = useState<string | null>(null);
  const { resolved: theme } = useTheme();

  const copyAuthCmd = async (cmd: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cmd);
      }
      setCopiedAuthCmd(cmd);
      window.setTimeout(() => {
        setCopiedAuthCmd((prev) => (prev === cmd ? null : prev));
      }, 2000);
    } catch {
      // Clipboard may be unavailable in restricted webviews.
    }
  };

  const renderErrorContent = (message: string) => {
    const auth = parseCliAuthError(message);
    if (!auth) return message;
    return (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 flex-1">{message}</span>
        <button
          type="button"
          onClick={() => void copyAuthCmd(auth.loginCommand)}
          className="shrink-0 rounded border border-amber-300 bg-white px-2 py-0.5 font-mono text-[11px] text-amber-900 hover:bg-amber-100"
        >
          {copiedAuthCmd === auth.loginCommand ? "Copied ✓" : `Copy \`${auth.loginCommand}\``}
        </button>
      </div>
    );
  };
  const mermaidId = useId().replace(/[^a-zA-Z0-9_-]/g, "");

  const snippetLang = useMemo(
    () => (selection ? detectLanguageFromPath(selection.filePath) : "text"),
    [selection]
  );
  const snippetLines = useMemo(
    () => (selection ? selection.selectedText.split(/\r?\n/) : []),
    [selection]
  );

  useEffect(() => {
    setIframeHeight(DEFAULT_IFRAME_HEIGHT);
  }, [payload?.widget_url, payload?.sanitized_html]);

  useEffect(() => {
    if (!open || !mermaidSvg) {
      setMermaidZoomOpen(false);
    }
  }, [open, mermaidSvg]);

  useEffect(() => {
    if (!open || !selection || !snippetExpanded) return;
    let alive = true;
    getShikiHighlighter().then(async (hl) => {
      if (!alive || !hl) return;
      const loaded = await ensureShikiLanguage(hl, snippetLang);
      if (!alive) return;
      setHighlighter(hl);
      if (loaded) setShikiLangTick((n) => n + 1);
    });
    return () => {
      alive = false;
    };
  }, [open, selection, snippetExpanded, snippetLang]);

  const highlightedSnippet = useMemo(
    () =>
      snippetExpanded ? highlightLinesSync(highlighter, snippetLines, snippetLang, theme) : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snippetExpanded, highlighter, snippetLines, snippetLang, shikiLangTick, theme]
  );

  useEffect(() => {
    if (progressBoxRef.current) {
      progressBoxRef.current.scrollTop = progressBoxRef.current.scrollHeight;
    }
  }, [progressLogs.length]);

  const lastTurnContent = askTurns.length > 0 ? askTurns[askTurns.length - 1].content : "";
  useEffect(() => {
    if (mode === "ask" && chatScrollRef.current) {
      chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
    }
  }, [mode, askTurns.length, lastTurnContent]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const contentWindow = iframeRef.current?.contentWindow;
      if (!contentWindow || event.source !== contentWindow) {
        return;
      }

      const rawHeight =
        typeof event.data === "object" && event.data !== null
          ? (event.data as { height?: unknown }).height
          : undefined;

      if (typeof rawHeight !== "number" || !Number.isFinite(rawHeight)) {
        return;
      }

      const clamped = Math.min(
        MAX_IFRAME_HEIGHT,
        Math.max(MIN_IFRAME_HEIGHT, Math.round(rawHeight))
      );
      setIframeHeight(clamped);
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const diagramText = payload?.mermaid?.trim();
    if (!open || !diagramText) {
      setMermaidSvg(null);
      setMermaidError(null);
      return;
    }

    (async () => {
      try {
        const mermaidModule = await import("mermaid");
        const mermaid = mermaidModule.default;
        const targetMermaidTheme = theme === "dark" ? "dark" : "default";
        if (lastExplainMermaidTheme !== targetMermaidTheme) {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            theme: targetMermaidTheme,
          });
          lastExplainMermaidTheme = targetMermaidTheme;
        }
        const rendered = await mermaid.render(`hunkweave-mermaid-${mermaidId}`, diagramText);
        if (!cancelled) {
          setMermaidSvg(rendered.svg);
          setMermaidError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setMermaidSvg(null);
          setMermaidError(err instanceof Error ? err.message : "Mermaid render failed");
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, payload?.mermaid, mermaidId, theme]);

  const askTotals = useMemo(() => {
    let inputTokens = 0;
    let outputTokens = 0;
    let promptBytes = 0;
    let hasUsage = false;
    for (const turn of askTurns) {
      if (turn.role === "assistant" && turn.usage) {
        hasUsage = true;
        inputTokens += turn.usage.input_tokens ?? 0;
        outputTokens += turn.usage.output_tokens ?? 0;
        promptBytes += turn.usage.prompt_bytes ?? 0;
      }
    }
    return hasUsage ? { inputTokens, outputTokens, promptBytes } : null;
  }, [askTurns]);

  if (!open) {
    return null;
  }

  const activeTab = MODE_TABS.find((t) => t.mode === mode) ?? MODE_TABS[0];
  const hasSavedForMode =
    mode === "ask" ? askTurns.length > 0 : availableModes?.includes(mode) ?? false;
  const isAskStreaming = askTurns.some((t) => t.streaming);

  const runButtonLabel = loading
    ? "Explaining…"
    : payload
    ? hasSavedForMode || payload.format === mode
      ? "Regenerate"
      : `Explain with ${activeTab.label}`
    : "Generate explanation";

  const triggerPrimaryRun = () => {
    if (!onRunExplain || !selection || loading) return;
    if (payload && (hasSavedForMode || payload.format === mode)) {
      onRunExplain(mode, { refresh: true });
    } else {
      onRunExplain(mode);
    }
  };

  const submitChatMessage = () => {
    const trimmed = chatInput.trim();
    if (!trimmed || !selection || isAskStreaming) return;
    setChatInput("");
    if (onSendAskMessage) {
      onSendAskMessage(trimmed);
    } else if (onRunExplain) {
      onRunExplain("ask", { question: trimmed });
    }
  };

  const triggerFollowUp = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = followUpInput.trim();
    if (!trimmed || !onRunExplain || !selection || loading) return;
    setFollowUpInput("");
    onRunExplain(mode, { followUp: trimmed });
  };

  const latestProgress = progressLogs.length > 0 ? progressLogs[progressLogs.length - 1] : null;

  const snippetCard = selection && (
    <div className="rounded-md border border-slate-200 bg-white">
      <button
        type="button"
        aria-expanded={snippetExpanded}
        onClick={() => setSnippetExpanded((prev) => !prev)}
        className="flex w-full items-center justify-between px-3 py-2 text-left text-[11px] font-medium uppercase tracking-wide text-slate-500 hover:bg-slate-50"
      >
        <span>
          {snippetExpanded ? "▾" : "▸"} Selected Snippet ({snippetLines.length}{" "}
          {snippetLines.length === 1 ? "line" : "lines"})
        </span>
        {snippetLang !== "text" && (
          <span className="font-mono text-[10px] lowercase text-slate-400">{snippetLang}</span>
        )}
      </button>
      {snippetExpanded && (
        <pre className="max-h-40 overflow-auto border-t border-slate-100 px-3 py-2 font-mono text-xs leading-5 text-slate-800">
          {highlightedSnippet
            ? highlightedSnippet.map((tokens, lineIdx) => (
                <div key={lineIdx}>
                  {tokens.length > 0 ? (
                    tokens.map((tok, tokIdx) => (
                      <span key={tokIdx} style={tok.color ? { color: tok.color } : undefined}>
                        {tok.content}
                      </span>
                    ))
                  ) : (
                    "\n"
                  )}
                </div>
              ))
            : selection.selectedText}
        </pre>
      )}
    </div>
  );

  return (
    <aside
      data-testid="explain-drawer"
      aria-label="Explain Selection"
      className="fixed inset-y-0 right-0 z-40 flex w-full max-w-2xl flex-col border-l border-slate-200 bg-white shadow-2xl"
    >
      <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Explain Selection</h2>
            {mode !== "ask" && payload?.cached && (
              <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800">
                Cached
              </span>
            )}
          </div>
          {selection && (
            <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1">
              <p className="truncate font-mono text-xs text-slate-500">
                {selection.repoId}:{selection.filePath} (L{selection.startLine}–L{selection.endLine})
              </p>
              {repoRoot && isIdeHost() && (
                <span className="flex shrink-0 gap-1">
                  <button
                    type="button"
                    onClick={() =>
                      invokeIdeCodeAction(
                        repoRoot,
                        selection.filePath,
                        selection.startLine,
                        "hover",
                        selection.symbolName
                      )
                    }
                    className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-100"
                    title="Show native IDE documentation for this reviewed location"
                  >
                    IDE Hover
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      invokeIdeCodeAction(
                        repoRoot,
                        selection.filePath,
                        selection.startLine,
                        "definition",
                        selection.symbolName
                      )
                    }
                    className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-100"
                    title="Go to the definition in the native IDE"
                  >
                    Go to Definition
                  </button>
                </span>
              )}
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-100"
        >
          Close
        </button>
      </div>

      <div className="border-b border-slate-200 bg-white px-4 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Explanation mode">
            {MODE_TABS.map((tab) => {
              const active = mode === tab.mode;
              const hasCached =
                tab.mode === "ask" ? askTurns.length > 0 : availableModes?.includes(tab.mode) ?? false;
              return (
                <button
                  key={tab.mode}
                  type="button"
                  aria-label={tab.label}
                  aria-pressed={active}
                  onClick={() => onModeChange(tab.mode)}
                  className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs font-medium transition ${
                    active
                      ? "border-sky-600 bg-sky-600 text-white"
                      : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                  }`}
                >
                  <span>{tab.label}</span>
                  {hasCached && (
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 rounded-full ${
                        active ? "bg-white" : "bg-emerald-500"
                      }`}
                    />
                  )}
                </button>
              );
            })}
          </div>
          {mode !== "ask" && onRunExplain && (
            <button
              type="button"
              disabled={!selection || loading}
              onClick={triggerPrimaryRun}
              className="rounded bg-sky-600 px-3 py-1 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
            >
              {runButtonLabel}
            </button>
          )}
        </div>
        <p className="mt-1.5 text-[11px] text-slate-500">{activeTab.help}</p>
      </div>

      {mode === "ask" ? (
        <div className="flex min-h-0 flex-1 flex-col bg-slate-50/50">
          {(askTotals || askSessionActive) && (
            <div
              data-testid="ask-session-bar"
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white px-4 py-1.5 text-[11px] text-slate-600"
            >
              <div className="flex items-center gap-2">
                <span className="font-medium text-slate-700">Total tokens</span>
                {askTotals ? (
                  <TokenUsageBadge testId="ask-total-token-usage" usage={askTotals} />
                ) : (
                  <span className="font-mono text-slate-400">—</span>
                )}
              </div>
              {askSessionActive && (
                <span
                  data-testid="ask-session-active"
                  title="Continuing the same CLI session until Clear or provider/model change"
                  className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800"
                >
                  <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  Session active
                </span>
              )}
            </div>
          )}
          <div className="shrink-0 px-4 pt-3">{snippetCard}</div>

          <div
            ref={chatScrollRef}
            data-testid="ask-chat-thread"
            className="flex-1 space-y-3 overflow-y-auto px-4 py-3"
          >
            {askTurns.length === 0 && (
              <div className="rounded-md border border-slate-200 bg-white p-4 text-xs text-slate-600">
                Ask anything about this code — e.g.{" "}
                <span className="italic text-slate-800">"explain this regex anchor by anchor"</span> or{" "}
                <span className="italic text-slate-800">"what edge cases can fail here?"</span>. Responses stream live with token counts.
              </div>
            )}

            {askTurns.map((turn) =>
              turn.role === "user" ? (
                <div key={turn.id} className="flex justify-end">
                  <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-sky-600 px-3.5 py-2 text-xs leading-relaxed text-white shadow-2xs">
                    {turn.content}
                  </div>
                </div>
              ) : (
                <div key={turn.id} className="flex justify-start">
                  <div className="w-full max-w-[95%] space-y-2 rounded-xl rounded-bl-sm border border-slate-200 bg-white p-3 shadow-2xs">
                    {turn.streaming && (
                      <div className="flex items-center justify-between gap-2 text-[11px] text-sky-800">
                        <div className="flex items-center gap-1.5">
                          <span
                            aria-hidden="true"
                            className="inline-block h-2 w-2 animate-pulse rounded-full bg-sky-600"
                          />
                          <span>{turn.status ?? "Streaming response…"}</span>
                        </div>
                        {turn.startedAt !== undefined && (
                          <ElapsedTimer startedAt={turn.startedAt} running />
                        )}
                      </div>
                    )}

                    {turn.content && (
                      <div className="text-sm text-slate-800">
                        <Markdown text={turn.content} />
                      </div>
                    )}

                    {turn.error && (
                      <div
                        role="alert"
                        className={`rounded border px-2.5 py-1.5 text-xs ${
                          parseCliAuthError(turn.error)
                            ? "border-amber-200 bg-amber-50 text-amber-950"
                            : "border-rose-200 bg-rose-50 text-rose-800"
                        }`}
                      >
                        {renderErrorContent(turn.error)}
                      </div>
                    )}

                    {!turn.streaming && !turn.error && (turn.usage || turn.provider || turn.model) && (
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-1.5 text-[11px] text-slate-500">
                        <span className="font-mono">
                          {[turn.provider, turn.model].filter(Boolean).join(" · ")}
                        </span>
                        {turn.usage && (
                          <TokenUsageBadge
                            testId="chat-token-usage"
                            usage={{
                              inputTokens: turn.usage.input_tokens ?? 0,
                              outputTokens: turn.usage.output_tokens ?? 0,
                              promptBytes: turn.usage.prompt_bytes,
                            }}
                          />
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )
            )}
          </div>

          <form
            aria-label="Ask chat composer"
            onSubmit={(e) => {
              e.preventDefault();
              submitChatMessage();
            }}
            className="shrink-0 border-t border-slate-200 bg-white p-3"
          >
            <div className="flex items-end gap-2">
              <textarea
                rows={2}
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    submitChatMessage();
                  }
                }}
                placeholder="Message AI about this snippet… (Enter to send, Shift+Enter for newline)"
                aria-label="Chat message"
                className="min-h-[2.75rem] flex-1 resize-none rounded-md border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-sky-500 focus:outline-hidden"
              />
              <div className="flex shrink-0 flex-col gap-1">
                {isAskStreaming && onStopAskChat ? (
                  <button
                    type="button"
                    onClick={onStopAskChat}
                    className="rounded-md bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
                  >
                    Stop
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={!selection || !chatInput.trim() || isAskStreaming}
                    className="rounded-md bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-40"
                  >
                    Send
                  </button>
                )}
                {askTurns.length > 0 && !isAskStreaming && onClearAskChat && (
                  <button
                    type="button"
                    onClick={onClearAskChat}
                    className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] text-slate-600 hover:bg-slate-100"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>
          </form>
        </div>
      ) : (
        <div className="flex-1 space-y-4 overflow-y-auto bg-slate-50/50 p-4">
          {snippetCard}

          {!loading && !error && !payload && (
            <div className="rounded-md border border-slate-200 bg-white p-4 text-xs text-slate-600">
              Choose the explanation format above, then click{" "}
              <strong className="font-semibold text-slate-900">Generate explanation</strong> to send this snippet to the AI provider.
            </div>
          )}

          {loading && (
            <div
              role="status"
              className="space-y-2 rounded-md border border-sky-200 bg-sky-50 p-3 text-xs text-sky-900"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="inline-block h-2 w-2 animate-pulse rounded-full bg-sky-600"
                  />
                  <span className="font-medium">
                    {latestProgress ?? "Asking the AI provider — this usually takes 10–60 seconds…"}
                  </span>
                </div>
                {startedAt !== null && <ElapsedTimer startedAt={startedAt} running={loading} />}
              </div>
              {progressLogs.length > 1 && (
                <div
                  ref={progressBoxRef}
                  data-testid="explain-progress-log"
                  className="max-h-28 overflow-y-auto rounded border border-sky-200/80 bg-white/80 p-2 font-mono text-[11px] leading-relaxed text-slate-700"
                >
                  {progressLogs.map((entry, idx) => (
                    <div key={`${idx}-${entry}`} className="break-words">
                      {entry}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {loading && streamingText && (
            <section
              data-testid="explain-streaming-preview"
              className="rounded-md border border-slate-200 bg-white p-4"
            >
              <div className="mb-2 flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Explanation
                </span>
                <span className="text-[11px] font-medium text-sky-700">Streaming…</span>
              </div>
              <div className="text-sm text-slate-800">
                <Markdown text={streamingText} />
              </div>
            </section>
          )}

          {error && (
            <div
              role="alert"
              className={`rounded-md border p-3 text-xs ${
                parseCliAuthError(error)
                  ? "border-amber-200 bg-amber-50 text-amber-950"
                  : "border-rose-200 bg-rose-50 text-rose-800"
              }`}
            >
              {renderErrorContent(error)}
            </div>
          )}

          {!loading && !error && payload && (
            <>
              {payload.markdown && (
                <section className="rounded-md border border-slate-200 bg-white p-4">
                  <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                    Explanation
                  </div>
                  <div className="text-sm text-slate-800">
                    <Markdown text={payload.markdown} />
                  </div>
                </section>
              )}

              {payload.mermaid && (
                <section className="rounded-md border border-slate-200 bg-white p-4">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      Mermaid Diagram
                    </span>
                    {mermaidSvg && (
                      <button
                        type="button"
                        onClick={() => setMermaidZoomOpen(true)}
                        aria-label="Expand diagram"
                        title="Open diagram in zoomable view"
                        className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                      >
                        <IconMaximize className="h-3 w-3" />
                        <span>Zoom</span>
                      </button>
                    )}
                  </div>
                  {mermaidSvg ? (
                    <iframe
                      title="Explain Selection Mermaid Diagram"
                      sandbox=""
                      referrerPolicy="no-referrer"
                      srcDoc={buildMermaidSrcDoc(mermaidSvg, false, theme === "dark")}
                      className="h-72 w-full resize-y rounded border border-slate-200 bg-slate-50"
                    />
                  ) : (
                    <div className="space-y-2">
                      {mermaidError && (
                        <div className="text-xs text-amber-800">
                          Diagram preview fallback: {mermaidError}
                        </div>
                      )}
                      <pre className="overflow-x-auto rounded border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-800">
                        {payload.mermaid}
                      </pre>
                    </div>
                  )}
                </section>
              )}

              {(payload.widget_url || payload.sanitized_html) && (
                <section className="rounded-md border border-slate-200 bg-white p-4">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      Sandboxed Interactive Widget
                    </span>
                    <span className="font-mono text-[11px] text-slate-500">
                      sandbox="allow-scripts"
                    </span>
                  </div>
                  <iframe
                    ref={iframeRef}
                    title="Explain Selection Interactive Widget"
                    sandbox="allow-scripts"
                    referrerPolicy="no-referrer"
                    {...(payload.widget_url && (!isIdeHost() || !payload.sanitized_html)
                      ? { src: payload.widget_url }
                      : { srcDoc: payload.sanitized_html ?? undefined })}
                    style={{ height: `${iframeHeight}px` }}
                    className="w-full rounded border border-slate-200 bg-white"
                  />
                </section>
              )}

              {onRunExplain && (
                <form
                  onSubmit={triggerFollowUp}
                  aria-label="Follow-up"
                  className="flex gap-2 rounded-md border border-slate-200 bg-white p-2.5"
                >
                  <input
                    type="text"
                    value={followUpInput}
                    onChange={(e) => setFollowUpInput(e.target.value)}
                    placeholder={
                      mode === "interactive_html"
                        ? "Follow up or request a widget tweak (e.g. add a step button)…"
                        : "Ask a follow-up question about this explanation…"
                    }
                    aria-label="Follow-up prompt"
                    className="min-w-0 flex-1 rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 placeholder:text-slate-400"
                  />
                  <button
                    type="submit"
                    disabled={!followUpInput.trim() || loading}
                    className="shrink-0 rounded bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-40"
                  >
                    Send follow-up
                  </button>
                </form>
              )}
            </>
          )}
        </div>
      )}
      <MermaidLightbox
        open={mermaidZoomOpen && Boolean(mermaidSvg)}
        svg={mermaidSvg}
        title={selection ? `${selection.filePath} (Mermaid)` : "Mermaid Diagram"}
        onClose={() => setMermaidZoomOpen(false)}
      />
    </aside>
  );
}
