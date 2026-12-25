import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { HighlighterCore } from "shiki/core";
import { detectLanguageFromPath } from "../../lib/diff";
import { parseCliAuthError } from "../../lib/authError";
import { parseFunctionExplainResponse } from "../../lib/functionExplain";
import { invokeIdeCodeAction, isIdeHost } from "../../lib/ideBridge";
import { Markdown } from "../../lib/markdown";
import {
  ensureShikiLanguage,
  getShikiHighlighter,
  highlightLinesSync,
} from "../../lib/shiki";
import { useTheme } from "../../lib/theme";
import type {
  AiUsage,
  ExplainDepth,
  ExplainPayload,
  ExplainUiMode,
  WalkthroughResponse,
} from "../../types/api";
import { ElapsedTimer, TokenUsageBadge } from "../analysis/AnalysisProgressTree";
import {
  IconBook,
  IconBookmark,
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconCode,
  IconComment,
  IconFileSummary,
  IconGitBranch,
  IconListOrdered,
  IconMaximize,
  IconSparkles,
  IconTerminal,
  IconZap,
} from "../ui/Icons";
import type { FileSummaryState } from "../chapters/FileSummaryDrawer";
import { CodeBreakdownView } from "./CodeBreakdownView";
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
  docked?: boolean;
  activePanel?: "explain" | "summary" | "walkthrough";
  summaryTarget?: { repoId: string | null; filePath: string } | null;
  summaryState?: FileSummaryState | null;
  summaryStartedAt?: number | null;
  onRegenerateSummary?: () => void;
  onSelectSummaryPanel?: () => void;
  walkthroughData?: WalkthroughResponse | null;
  walkthroughLoading?: boolean;
  walkthroughError?: string | null;
  walkthroughScope?: "full" | "diff";
  onWalkthroughScopeChange?: (scope: "full" | "diff") => void;
  onSelectWalkthroughPanel?: () => void;
  onRunWalkthrough?: (scope: "full" | "diff") => void;
  activeWalkthroughStepId?: string | null;
  onSelectWalkthroughStep?: (stepId: string) => void;
  onSelectWalkthroughRange?: (repoId: string, filePath: string, startLine: number, endLine: number) => void;
  depth?: ExplainDepth;
  onDepthChange?: (depth: ExplainDepth) => void;
  selection: ExplainSelectionContext | null;
  repoRoot?: string | null;
  mode: ExplainUiMode;
  loading: boolean;
  error: string | null;
  payload: ExplainPayload | null;
  availableModes?: ExplainUiMode[];
  progressLogs?: string[];
  streamingText?: string;
  startedAt?: number | null;
  askTurns?: AskChatTurn[];
  askSessionActive?: boolean;
  onSendAskMessage?: (message: string) => void;
  onStopAskChat?: () => void;
  onClearAskChat?: () => void;
  onModeChange: (mode: ExplainUiMode) => void;
  onRunExplain?: (mode: ExplainUiMode, opts?: ExplainRunOptions) => void;
  onSaveAsNote?: (content: string) => Promise<void>;
  onClose: () => void;
}

const SMART_REVIEW_PROMPTS = [
  "Check edge cases",
  "Any race conditions?",
  "Trace error path",
] as const;

const MODE_TABS: Array<{ mode: ExplainUiMode; label: string; help: string }> = [
  { mode: "auto", label: "Auto", help: "Best-fit format chosen automatically by the model." },
  {
    mode: "slides",
    label: "Slides",
    help: "Black Box summary, worked examples, and synced step-by-step code slides.",
  },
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
  docked = false,
  activePanel = "explain",
  summaryTarget = null,
  summaryState = null,
  summaryStartedAt = null,
  onRegenerateSummary,
  onSelectSummaryPanel,
  walkthroughData = null,
  walkthroughLoading = false,
  walkthroughError = null,
  walkthroughScope = "full",
  onWalkthroughScopeChange,
  onSelectWalkthroughPanel,
  onRunWalkthrough,
  activeWalkthroughStepId: controlledWalkStepId,
  onSelectWalkthroughStep,
  onSelectWalkthroughRange,
  depth = "guided",
  onDepthChange,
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
  onSaveAsNote,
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
  const [savedTurnId, setSavedTurnId] = useState<string | null>(null);
  const [internalWalkStepId, setInternalWalkStepId] = useState<string | null>(null);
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
          {copiedAuthCmd === auth.loginCommand ? (
            <span className="inline-flex items-center gap-1">
              <span>Copied</span>
              <IconCheck className="h-3 w-3" />
            </span>
          ) : `Copy \`${auth.loginCommand}\``}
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

  const parsedSlidesData = useMemo(
    () => (mode === "slides" && payload?.markdown ? parseFunctionExplainResponse(payload.markdown) : null),
    [mode, payload?.markdown]
  );

  if (!open) {
    return null;
  }

  const activeTab = MODE_TABS.find((t) => t.mode === mode) ?? MODE_TABS[0];
  const isSummaryView = activePanel === "summary" && Boolean(summaryTarget);
  const isWalkthroughView = activePanel === "walkthrough" && Boolean(summaryTarget);
  const activeWalkStepId =
    controlledWalkStepId !== undefined ? controlledWalkStepId : internalWalkStepId;
  const walkSteps = walkthroughData?.steps ?? [];
  const activeWalkIdx = Math.max(
    0,
    walkSteps.findIndex((s) => s.id === activeWalkStepId)
  );
  const activeWalkStep = walkSteps[activeWalkIdx] ?? null;
  const selectWalkStep = (stepId: string) => {
    setInternalWalkStepId(stepId);
    onSelectWalkthroughStep?.(stepId);
    const step = walkSteps.find((s) => s.id === stepId);
    if (step && walkthroughData && onSelectWalkthroughRange) {
      onSelectWalkthroughRange(
        walkthroughData.repo_id,
        walkthroughData.file_path,
        step.start_line,
        step.end_line
      );
    }
  };
  const summaryLoading = Boolean(summaryState?.loading);
  const modeIcon = (tabMode: ExplainUiMode) => {
    switch (tabMode) {
      case "auto":
        return IconSparkles;
      case "slides":
        return IconListOrdered;
      case "example":
        return IconCode;
      case "diagram":
        return IconGitBranch;
      case "interactive_html":
        return IconTerminal;
      case "ask":
        return IconComment;
    }
  };
  const hasSavedForMode =
    mode === "ask" ? askTurns.length > 0 : availableModes?.includes(mode) ?? false;
  const isAskStreaming = askTurns.some((t) => t.streaming);

  const isCurrentModePayload =
    mode === "slides" ? Boolean(payload) : Boolean(payload && payload.format === mode);

  const runButtonLabel = loading
    ? "Explaining…"
    : payload
    ? hasSavedForMode || isCurrentModePayload
      ? "Regenerate"
      : `Explain with ${activeTab.label}`
    : "Generate explanation";

  const triggerPrimaryRun = () => {
    if (!onRunExplain || !selection || loading) return;
    if (payload && (hasSavedForMode || isCurrentModePayload)) {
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
      data-testid={isSummaryView ? "file-summary-drawer" : "explain-drawer"}
      aria-label={isSummaryView ? "File Summary" : isWalkthroughView ? "Line-Mapped Walkthrough" : "Explain Selection"}
      className={
        docked
          ? "flex h-full min-h-0 w-full flex-col border-l border-[var(--hw-border)] bg-[var(--hw-card)]"
          : "fixed inset-y-0 right-0 z-40 flex w-full max-w-2xl flex-col border-l border-[var(--hw-border)] bg-[var(--hw-card)] shadow-2xl"
      }
    >
      <div className="flex items-center justify-between gap-3 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-4 py-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-900">
              {isSummaryView
                ? "File Summary"
                : isWalkthroughView
                ? "Walkthrough"
                : "Explain Selection"}
            </h2>
            {isSummaryView && summaryState?.cached && (
              <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800">
                Cached
              </span>
            )}
            {isWalkthroughView && walkthroughData && (
              <span className="rounded border border-[var(--hw-border)] bg-[var(--hw-accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--hw-accent-text)]">
                {walkthroughData.used_ai ? "AI mapped" : "Section map"}
              </span>
            )}
            {!isSummaryView && !isWalkthroughView && mode !== "ask" && payload?.cached && (
              <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800">
                Cached
              </span>
            )}
          </div>
          {(isSummaryView || isWalkthroughView) && summaryTarget && (
            <p className="mt-0.5 truncate font-mono text-xs text-slate-500">
              {summaryTarget.repoId ? `${summaryTarget.repoId}:${summaryTarget.filePath}` : summaryTarget.filePath}
            </p>
          )}
          {!isSummaryView && !isWalkthroughView && selection && (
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

      <div className="border-b border-[var(--hw-border)] bg-[var(--hw-card)] px-4 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Explanation mode">
            {summaryTarget && onSelectSummaryPanel && (
              <button
                type="button"
                aria-label="File Summary"
                aria-pressed={isSummaryView}
                title="File Summary — Concise overview of this file change"
                onClick={onSelectSummaryPanel}
                className={`relative inline-flex h-8 w-8 items-center justify-center rounded-md border transition ${
                  isSummaryView
                    ? "border-[var(--hw-accent)] bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)] shadow-2xs"
                    : "border-[var(--hw-border)] bg-[var(--hw-subtle)] text-slate-600 hover:bg-[var(--hw-card)] hover:text-slate-900"
                }`}
              >
                <IconFileSummary className="h-4 w-4" />
                {summaryState?.summary && (
                  <span
                    aria-hidden="true"
                    className={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full ${
                      isSummaryView ? "bg-[var(--hw-accent-btn-text)]" : "bg-emerald-500"
                    }`}
                  />
                )}
              </button>
            )}
            {summaryTarget && onSelectWalkthroughPanel && (
              <button
                type="button"
                aria-label="Walkthrough"
                aria-pressed={isWalkthroughView}
                title="Walkthrough — Line-mapped step-by-step guide (Diff or Full file)"
                onClick={onSelectWalkthroughPanel}
                className={`relative inline-flex h-8 w-8 items-center justify-center rounded-md border transition ${
                  isWalkthroughView
                    ? "border-[var(--hw-accent)] bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)] shadow-2xs"
                    : "border-[var(--hw-border)] bg-[var(--hw-subtle)] text-slate-600 hover:bg-[var(--hw-card)] hover:text-slate-900"
                }`}
              >
                <IconListOrdered className="h-4 w-4" />
                {walkthroughData && (
                  <span
                    aria-hidden="true"
                    className={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full ${
                      isWalkthroughView ? "bg-[var(--hw-accent-btn-text)]" : "bg-emerald-500"
                    }`}
                  />
                )}
              </button>
            )}
            {MODE_TABS.map((tab) => {
              const active = !isSummaryView && !isWalkthroughView && mode === tab.mode;
              const hasCached =
                tab.mode === "ask" ? askTurns.length > 0 : availableModes?.includes(tab.mode) ?? false;
              const TabIcon = modeIcon(tab.mode);
              return (
                <button
                  key={tab.mode}
                  type="button"
                  aria-label={tab.label}
                  aria-pressed={active}
                  title={`${tab.label} — ${tab.help}`}
                  onClick={() => onModeChange(tab.mode)}
                  className={`relative inline-flex h-8 w-8 items-center justify-center rounded-md border transition ${
                    active
                      ? "border-[var(--hw-accent)] bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)] shadow-2xs"
                      : "border-[var(--hw-border)] bg-[var(--hw-subtle)] text-slate-600 hover:bg-[var(--hw-card)] hover:text-slate-900"
                  }`}
                >
                  <TabIcon className="h-4 w-4" />
                  {hasCached && (
                    <span
                      aria-hidden="true"
                      className={`absolute right-1 top-1 h-1.5 w-1.5 rounded-full ${
                        active ? "bg-[var(--hw-accent-btn-text)]" : "bg-emerald-500"
                      }`}
                    />
                  )}
                </button>
              );
            })}
          </div>
          {isSummaryView && onRegenerateSummary ? (
            <button
              type="button"
              disabled={summaryLoading}
              onClick={onRegenerateSummary}
              className="rounded-md bg-[var(--hw-accent)] px-3 py-1 text-xs font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-50"
            >
              {summaryLoading
                ? "Summarizing…"
                : summaryState?.summary
                ? "Regenerate"
                : "Summarize file"}
            </button>
          ) : isWalkthroughView && onRunWalkthrough ? (
            <button
              type="button"
              disabled={walkthroughLoading}
              onClick={() => onRunWalkthrough(walkthroughScope)}
              className="rounded-md bg-[var(--hw-accent)] px-3 py-1 text-xs font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-50"
            >
              {walkthroughLoading ? "Mapping…" : walkthroughData ? "Refresh" : "Generate"}
            </button>
          ) : (
            !isSummaryView && !isWalkthroughView && mode !== "ask" && onRunExplain && (
              <button
                type="button"
                disabled={!selection || loading}
                onClick={triggerPrimaryRun}
                className="rounded-md bg-[var(--hw-accent)] px-3 py-1 text-xs font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-50"
              >
                {runButtonLabel}
              </button>
            )
          )}
        </div>
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
          <p className="text-[11px] text-slate-500">
            {isSummaryView
              ? "Concise Markdown overview of this file change."
              : isWalkthroughView
              ? "Synced step-by-step guide mapped to line numbers."
              : `${activeTab.label}: ${activeTab.help}`}
          </p>
          {onDepthChange && (
            <div
              role="group"
              aria-label="Reviewer depth"
              className="inline-flex shrink-0 items-center overflow-hidden rounded-full border border-[var(--hw-border)] bg-[var(--hw-subtle)] p-0.5 text-[10px] font-medium"
            >
              <button
                type="button"
                aria-pressed={depth === "guided"}
                title="Guided (Junior-friendly): explains why patterns exist and highlights pitfalls"
                onClick={() => onDepthChange("guided")}
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 transition ${
                  depth === "guided"
                    ? "bg-[var(--hw-card)] text-[var(--hw-accent-text)] shadow-2xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                <IconBook className="h-3 w-3" />
                <span>Guided</span>
              </button>
              <button
                type="button"
                aria-pressed={depth === "senior"}
                title="Senior (Terse): invariants, edge cases, concurrency, perf & security only"
                onClick={() => onDepthChange("senior")}
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 transition ${
                  depth === "senior"
                    ? "bg-[var(--hw-card)] text-[var(--hw-accent-text)] shadow-2xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                <IconZap className="h-3 w-3" />
                <span>Senior</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {isWalkthroughView ? (
        <div className="flex min-h-0 flex-1 flex-col bg-[var(--hw-canvas)]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-card)] px-3 py-2 text-[11px]">
            {onWalkthroughScopeChange && (
              <div
                role="group"
                aria-label="Walkthrough scope"
                className="inline-flex rounded-md border border-[var(--hw-border)] bg-[var(--hw-subtle)] p-0.5"
              >
                <button
                  type="button"
                  aria-pressed={walkthroughScope === "full"}
                  onClick={() => onWalkthroughScopeChange("full")}
                  className={`rounded px-2 py-0.5 font-medium transition ${
                    walkthroughScope === "full"
                      ? "bg-[var(--hw-card)] text-[var(--hw-accent-text)] shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Full file
                </button>
                <button
                  type="button"
                  aria-pressed={walkthroughScope === "diff"}
                  onClick={() => onWalkthroughScopeChange("diff")}
                  className={`rounded px-2 py-0.5 font-medium transition ${
                    walkthroughScope === "diff"
                      ? "bg-[var(--hw-card)] text-[var(--hw-accent-text)] shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Diff hunks
                </button>
              </div>
            )}
            {walkSteps.length > 0 && (
              <div className="flex items-center gap-1">
                <span className="mr-1 font-mono text-[10px] text-slate-500">
                  Step {activeWalkIdx + 1}/{walkSteps.length}
                </span>
                <button
                  type="button"
                  aria-label="Previous walkthrough step"
                  onClick={() =>
                    selectWalkStep(
                      walkSteps[(activeWalkIdx - 1 + walkSteps.length) % walkSteps.length].id
                    )
                  }
                  className="inline-flex h-6 w-6 items-center justify-center rounded border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 hover:bg-[var(--hw-subtle)]"
                >
                  <IconChevronLeft className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="Next walkthrough step"
                  onClick={() =>
                    selectWalkStep(walkSteps[(activeWalkIdx + 1) % walkSteps.length].id)
                  }
                  className="inline-flex h-6 w-6 items-center justify-center rounded border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-700 hover:bg-[var(--hw-subtle)]"
                >
                  <IconChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>

          <div className="flex-1 space-y-3 overflow-y-auto p-3">
            {walkthroughLoading && (
              <div
                role="status"
                className="flex items-center gap-2 rounded-md border border-[var(--hw-border)] bg-[var(--hw-accent-soft)] p-3 text-xs text-[var(--hw-accent-text)]"
              >
                <span
                  aria-hidden="true"
                  className="inline-block h-2 w-2 animate-pulse rounded-full bg-[var(--hw-accent)]"
                />
                <span>Mapping file sections &amp; lines…</span>
              </div>
            )}

            {!walkthroughLoading && walkthroughError && (
              <div role="alert" className="rounded-md border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
                {walkthroughError}
              </div>
            )}

            {!walkthroughLoading && !walkthroughError && !walkthroughData && (
              <div className="rounded-lg border border-dashed border-[var(--hw-border-strong)] bg-[var(--hw-card)] p-4 text-center text-xs text-slate-600">
                Choose <strong>Full file</strong> or <strong>Diff hunks</strong> above and click{" "}
                <strong>Generate</strong> to build a line-mapped walkthrough for this file.
              </div>
            )}

            {!walkthroughLoading && walkthroughData && (
              <>
                <div className="space-y-2">
                  {walkSteps.map((step, idx) => {
                    const active = activeWalkStep?.id === step.id || (!activeWalkStep && idx === 0);
                    return (
                      <div
                        key={step.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => selectWalkStep(step.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            selectWalkStep(step.id);
                          }
                        }}
                        className={`cursor-pointer rounded-lg border border-l-[3px] p-2.5 text-left transition ${
                          active
                            ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)]/50 shadow-2xs"
                            : "border-[var(--hw-border)] border-l-slate-300 bg-[var(--hw-card)] hover:border-[var(--hw-border-strong)]"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                            <span
                              className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[9px] font-bold ${
                                active
                                  ? "bg-[var(--hw-accent)] text-[var(--hw-accent-btn-text)]"
                                  : "bg-[var(--hw-subtle)] text-slate-600"
                              }`}
                            >
                              {idx + 1}
                            </span>
                            <span>{step.title}</span>
                          </span>
                          <span className="shrink-0 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
                            L{step.start_line}–{step.end_line}
                          </span>
                        </div>
                        <p className="mt-1.5 text-[11.5px] leading-relaxed text-slate-700">
                          {step.explanation}
                        </p>
                        <div className="mt-2 flex items-center justify-between gap-2">
                          <span className="rounded-full border border-[var(--hw-border)] bg-[var(--hw-accent-soft)] px-2 py-0.5 text-[9.5px] font-semibold uppercase text-[var(--hw-accent-text)]">
                            {step.badge}
                          </span>
                          {onSaveAsNote && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void onSaveAsNote(
                                  `[${step.title} L${step.start_line}–${step.end_line}] ${step.explanation}`
                                );
                              }}
                              className="inline-flex items-center gap-1 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-1.5 py-0.5 text-[10px] font-medium text-slate-600 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
                            >
                              <IconBookmark className="h-2.5 w-2.5" />
                              <span>Save note</span>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </div>
      ) : isSummaryView ? (
        <div className="flex-1 space-y-4 overflow-y-auto bg-[var(--hw-canvas)] p-4">
          {!summaryLoading && !summaryState?.error && !summaryState?.summary && (
            <div className="rounded-lg border border-dashed border-[var(--hw-border-strong)] bg-[var(--hw-card)] p-4 text-center text-xs text-slate-600">
              <p>
                No summary generated for this file yet. Click{" "}
                <strong>Summarize file</strong> to generate one on demand.
              </p>
              {onRegenerateSummary && (
                <button
                  type="button"
                  onClick={onRegenerateSummary}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-[var(--hw-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)]"
                >
                  <IconFileSummary className="h-3.5 w-3.5" />
                  <span>Summarize file</span>
                </button>
              )}
            </div>
          )}
          {summaryLoading && (
            <div
              role="status"
              className="flex items-center justify-between gap-2 rounded-md border border-[var(--hw-border)] bg-[var(--hw-accent-soft)] p-3 text-xs text-[var(--hw-accent-text)]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden="true"
                  className="inline-block h-2 w-2 shrink-0 animate-pulse rounded-full bg-[var(--hw-accent)]"
                />
                <span className="truncate">{summaryState?.status ?? "Summarizing file changes…"}</span>
              </div>
              {summaryStartedAt !== null && <ElapsedTimer startedAt={summaryStartedAt} running={summaryLoading} />}
            </div>
          )}

          {!summaryLoading && summaryState?.error && (
            <div role="alert" className="rounded-md border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
              {summaryState.error}
            </div>
          )}

          {!summaryState?.error && summaryState?.summary && (
            <section className="space-y-3 rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-4 shadow-2xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Overview
                </span>
                {summaryLoading && (
                  <span className="text-[11px] font-medium text-[var(--hw-accent-text)]">Streaming…</span>
                )}
              </div>
              <div className="text-sm text-slate-800">
                <Markdown text={summaryState.summary} />
              </div>
              {!summaryLoading && summaryState.usage && (
                <div className="flex justify-end border-t border-[var(--hw-border)] pt-2">
                  <TokenUsageBadge
                    testId="file-summary-token-usage"
                    usage={{
                      inputTokens: summaryState.usage.input_tokens ?? 0,
                      outputTokens: summaryState.usage.output_tokens ?? 0,
                      promptBytes: summaryState.usage.prompt_bytes,
                    }}
                  />
                </div>
              )}
            </section>
          )}
        </div>
      ) : mode === "ask" ? (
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
                  <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-[var(--hw-accent)] px-3.5 py-2 text-xs leading-relaxed text-[var(--hw-accent-btn-text)] shadow-2xs">
                    {turn.content}
                  </div>
                </div>
              ) : (
                <div key={turn.id} className="flex justify-start">
                  <div className="w-full max-w-[95%] space-y-2 rounded-xl rounded-bl-sm border border-slate-200 bg-white p-3 shadow-2xs">
                    {turn.streaming && (
                      <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--hw-accent-text)]">
                        <div className="flex items-center gap-1.5">
                          <span
                            aria-hidden="true"
                            className="inline-block h-2 w-2 animate-pulse rounded-full bg-[var(--hw-accent)]"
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

                    {!turn.streaming && !turn.error && (turn.usage || turn.provider || turn.model || (onSaveAsNote && turn.content)) && (
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-1.5 text-[11px] text-slate-500">
                        <span className="font-mono">
                          {[turn.provider, turn.model].filter(Boolean).join(" · ")}
                        </span>
                        <div className="flex items-center gap-1.5">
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
                          {onSaveAsNote && turn.content && (
                            <button
                              type="button"
                              onClick={() => {
                                void onSaveAsNote(turn.content).then(() => {
                                  setSavedTurnId(turn.id);
                                  window.setTimeout(() => {
                                    setSavedTurnId((cur) => (cur === turn.id ? null : cur));
                                  }, 1600);
                                });
                              }}
                              className="inline-flex items-center gap-1 rounded border border-[var(--hw-border)] bg-[var(--hw-accent-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--hw-accent-text)] transition hover:opacity-85"
                            >
                              {savedTurnId === turn.id ? (
                                <>
                                  <IconCheck className="h-3 w-3" />
                                  <span>Saved</span>
                                </>
                              ) : (
                                <>
                                  <IconBookmark className="h-3 w-3" />
                                  <span>Save as Note</span>
                                </>
                              )}
                            </button>
                          )}
                        </div>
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
            {onSendAskMessage && selection && !isAskStreaming && (
              <div className="mb-2 flex flex-wrap gap-1.5">
                {SMART_REVIEW_PROMPTS.map((promptText) => (
                  <button
                    key={promptText}
                    type="button"
                    onClick={() => onSendAskMessage(promptText)}
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--hw-border)] bg-[var(--hw-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-slate-700 transition hover:border-[var(--hw-accent)] hover:bg-[var(--hw-accent-soft)] hover:text-[var(--hw-accent-text)]"
                  >
                    <IconSparkles className="h-3 w-3" />
                    <span>{promptText}</span>
                  </button>
                ))}
              </div>
            )}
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
                className="min-h-[2.75rem] flex-1 resize-none rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[var(--hw-accent)] focus:outline-hidden"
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
                    className="rounded-md bg-[var(--hw-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-40"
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
              className="space-y-2 rounded-md border border-[var(--hw-border)] bg-[var(--hw-accent-soft)] p-3 text-xs text-[var(--hw-accent-text)]"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="inline-block h-2 w-2 animate-pulse rounded-full bg-[var(--hw-accent)]"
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
                  className="max-h-28 overflow-y-auto rounded border border-[var(--hw-border)] bg-[var(--hw-card)]/90 p-2 font-mono text-[11px] leading-relaxed text-slate-700"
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

          {loading && streamingText && mode !== "slides" && (
            <section
              data-testid="explain-streaming-preview"
              className="rounded-md border border-slate-200 bg-white p-4"
            >
              <div className="mb-2 flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Explanation
                </span>
                <span className="text-[11px] font-medium text-[var(--hw-accent-text)]">Streaming…</span>
              </div>
              <div className="text-sm text-slate-800">
                <Markdown text={streamingText} />
              </div>
            </section>
          )}

          {loading && streamingText && mode === "slides" && (
            <div
              data-testid="explain-streaming-preview"
              className="truncate rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)] px-3 py-2 font-mono text-[10.5px] text-slate-500"
            >
              {streamingText.slice(-140)}
            </div>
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
              {mode === "slides" && selection ? (
                <CodeBreakdownView
                  data={parsedSlidesData}
                  rawText={payload.markdown ?? null}
                  code={selection.selectedText}
                  startLine={selection.startLine}
                  filePath={selection.filePath}
                  subjectKind="selection"
                  compact
                  showInlineTabs
                />
              ) : (
                payload.markdown && (
                  <section className="rounded-md border border-slate-200 bg-white p-4">
                    <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      Explanation
                    </div>
                    <div className="text-sm text-slate-800">
                      <Markdown text={payload.markdown} />
                    </div>
                  </section>
                )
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
                    <span className="text-[11px] text-slate-500">
                      Isolated preview
                    </span>
                  </div>
                  <iframe
                    ref={iframeRef}
                    title="Explain Selection Interactive Widget"
                    sandbox="allow-scripts"
                    referrerPolicy="no-referrer"
                    {...(payload.widget_url &&
                    payload.widget_url.startsWith("/") &&
                    !payload.widget_url.startsWith("//") &&
                    (!isIdeHost() || !payload.sanitized_html)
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
                      mode === "slides"
                        ? "Refine slides or examples (e.g. add an edge case or split step 2)…"
                        : mode === "interactive_html"
                        ? "Follow up or request a widget tweak (e.g. add a step button)…"
                        : "Ask a follow-up question about this explanation…"
                    }
                    aria-label="Follow-up prompt"
                    className="min-w-0 flex-1 rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 placeholder:text-slate-400"
                  />
                  <button
                    type="submit"
                    disabled={!followUpInput.trim() || loading}
                    className="shrink-0 rounded bg-[var(--hw-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-40"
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
