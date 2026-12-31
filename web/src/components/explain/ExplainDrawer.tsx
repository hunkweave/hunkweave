import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { HighlighterCore } from "shiki/core";
import { detectLanguageFromPath, splitPath } from "../../lib/diff";
import { parseCliAuthError } from "../../lib/authError";
import { parseFunctionExplainResponse } from "../../lib/functionExplain";
import { invokeIdeCodeAction, isIdeHost } from "../../lib/ideBridge";
import { copyTextToClipboard } from "../../lib/clipboard";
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
  HydratedContextItem,
  WalkthroughResponse,
} from "../../types/api";
import { ElapsedTimer, TokenUsageBadge } from "../analysis/AnalysisProgressTree";
import { Badge, Button, Input, SegmentedControl, Spinner, Textarea } from "../ui";
import {
  EffortPicker,
  providerSupportsEffort,
  splitEffortModel,
  type EffortLevel,
} from "../ui/EffortPicker";
import {
  IconBook,
  IconBookmark,
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconComment,
  IconCpu,
  IconCrosshair,
  IconExternalLink,
  IconFileSummary,
  IconListOrdered,
  IconMaximize,
  IconPin,
  IconRefresh,
  IconX,
} from "../ui/Icons";
import type { FileSummaryState } from "../../hooks/useFileSummaries";
import { renderMermaidSvg } from "../../lib/mermaid";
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
  hydratedContext?: HydratedContextItem[];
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
  activePanel?: "explain" | "summary" | "walkthrough" | "usages";
  pinned?: boolean;
  onTogglePin?: () => void;
  usagesCount?: number | null;
  onSelectUsagesPanel?: () => void;
  usagesContent?: ReactNode;
  summaryTarget?: { repoId: string | null; filePath: string } | null;
  summaryState?: FileSummaryState | null;
  summaryStartedAt?: number | null;
  onRegenerateSummary?: () => void;
  onSelectSummaryPanel?: () => void;
  walkthroughData?: WalkthroughResponse | null;
  walkthroughLoading?: boolean;
  walkthroughError?: string | null;
  walkthroughScope?: "full" | "diff" | "trace";
  onWalkthroughScopeChange?: (scope: "full" | "diff" | "trace") => void;
  onSelectWalkthroughPanel?: () => void;
  onRunWalkthrough?: (scope: "full" | "diff" | "trace") => void;
  activeWalkthroughStepId?: string | null;
  onSelectWalkthroughStep?: (stepId: string) => void;
  onSelectWalkthroughRange?: (repoId: string, filePath: string, startLine: number, endLine: number) => void;
  depth?: ExplainDepth;
  onDepthChange?: (depth: ExplainDepth) => void;
  runtimeProvider?: string;
  runtimeModel?: string;
  effort?: string | null;
  onEffortChange?: (effort: string | null) => void;
  selection: ExplainSelectionContext | null;
  contextPillsNode?: ReactNode;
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


export function ExplainDrawer({
  open,
  docked = false,
  activePanel = "explain",
  pinned = false,
  onTogglePin,
  usagesCount = null,
  onSelectUsagesPanel,
  usagesContent,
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
  runtimeProvider,
  runtimeModel,
  effort = null,
  onEffortChange,
  selection,
  contextPillsNode,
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
  const [snippetExpanded, setSnippetExpanded] = useState(false);
  const [highlighter, setHighlighter] = useState<HighlighterCore | null>(null);
  const [shikiLangTick, setShikiLangTick] = useState(0);
  const [chatInput, setChatInput] = useState("");
  const [followUpInput, setFollowUpInput] = useState("");
  const [copiedAuthCmd, setCopiedAuthCmd] = useState<string | null>(null);
  const [savedTurnId, setSavedTurnId] = useState<string | null>(null);
  const [internalWalkStepId, setInternalWalkStepId] = useState<string | null>(null);
  const { resolved: theme } = useTheme();

  const copyAuthCmd = async (cmd: string) => {
    const ok = await copyTextToClipboard(cmd);
    if (!ok) return;
    setCopiedAuthCmd(cmd);
    window.setTimeout(() => {
      setCopiedAuthCmd((prev) => (prev === cmd ? null : prev));
    }, 2000);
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
        const renderedSvg = await renderMermaidSvg(`hunkweave-mermaid-${mermaidId}`, diagramText, theme);
        if (!cancelled) {
          setMermaidSvg(renderedSvg);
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
  const isUsagesView = activePanel === "usages";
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
  const modelSuffixEffort = runtimeModel ? splitEffortModel(runtimeModel).effort : null;
  const compactEffortValue: EffortLevel = modelSuffixEffort
    ? modelSuffixEffort
    : (["auto", "low", "medium", "high"] as EffortLevel[]).includes(
        (effort ?? "auto").toLowerCase() as EffortLevel
      )
    ? ((effort ?? "auto").toLowerCase() as EffortLevel)
    : "auto";
  const compactEffortControl =
    onEffortChange && providerSupportsEffort(runtimeProvider) ? (
      <span
        title={
          modelSuffixEffort
            ? `Effort is set by model ID (${runtimeModel}) — change it in Settings`
            : undefined
        }
      >
        <EffortPicker
          compact
          disabled={Boolean(modelSuffixEffort)}
          ariaLabel="Reasoning effort"
          value={compactEffortValue}
          onChange={(next) => onEffortChange(next === "auto" ? null : next)}
        />
      </span>
    ) : null;

  const activeTargetPath =
    isSummaryView || isWalkthroughView
      ? summaryTarget?.filePath ?? selection?.filePath ?? ""
      : selection?.filePath ?? summaryTarget?.filePath ?? "";
  const activeFileName = activeTargetPath ? splitPath(activeTargetPath).name : "AI Dock";
  const activeRangeBadge =
    !isSummaryView && !isWalkthroughView && !isUsagesView && selection
      ? `L${selection.startLine}–${selection.endLine}`
      : null;
  const snippetCard = selection && (
    <div className="rounded-md border border-[var(--hw-border)] bg-[var(--hw-card)]">
      <button
        type="button"
        aria-expanded={snippetExpanded}
        onClick={() => setSnippetExpanded((prev) => !prev)}
        className="flex w-full items-center justify-between px-2.5 py-1.5 text-left text-[11px] font-medium text-[var(--hw-muted)] transition hover:bg-[var(--hw-subtle)] hover:text-[var(--hw-text)]"
      >
        <span className="truncate font-mono">
          {snippetExpanded ? "▾" : "▸"} Selected Snippet ({snippetLines.length}{" "}
          {snippetLines.length === 1 ? "line" : "lines"})
        </span>
        {snippetLang !== "text" && (
          <span className="shrink-0 font-mono text-[10px] lowercase opacity-75">{snippetLang}</span>
        )}
      </button>
      {snippetExpanded && (
        <pre className="max-h-40 overflow-auto border-t border-[var(--hw-border)] px-3 py-2 font-mono text-xs leading-5 text-[var(--hw-text)]">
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
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <h2
            className="truncate font-mono text-xs font-semibold text-[var(--hw-text)]"
            title={
              activeTargetPath
                ? `${activeTargetPath}${activeRangeBadge ? ` (${activeRangeBadge})` : ""}`
                : undefined
            }
          >
            {activeFileName}
          </h2>
          {activeRangeBadge && (
            <Badge tone="neutral" mono>
              {activeRangeBadge}
            </Badge>
          )}
          {pinned && <Badge tone="warning">Pinned</Badge>}
          {((isSummaryView && summaryState?.cached) ||
            (!isSummaryView && !isWalkthroughView && !isUsagesView && mode !== "ask" && payload?.cached)) && (
            <Badge tone="success">Cached</Badge>
          )}
          {isWalkthroughView && walkthroughData && (
            <Badge tone="accent">{walkthroughData.used_ai ? "AI mapped" : "Section map"}</Badge>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onDepthChange && (
            <SegmentedControl<ExplainDepth>
              size="xs"
              ariaLabel="Reviewer depth"
              value={depth}
              onChange={onDepthChange}
              options={[
                {
                  value: "guided",
                  label: "Guided",
                  title: "Guided: explains why patterns exist and highlights pitfalls",
                },
                {
                  value: "senior",
                  label: "Senior",
                  title: "Senior: terse invariants, edge cases, concurrency, perf & security",
                },
              ]}
            />
          )}
          {onTogglePin && (
            <Button
              variant="icon"
              size="xs"
              active={pinned}
              aria-pressed={pinned}
              aria-label={pinned ? "Unpin AI dock" : "Pin AI dock"}
              title={pinned ? "Unpin & resume auto-sync with active file" : "Pin AI dock to current file"}
              onClick={onTogglePin}
            >
              <IconPin className="h-3.5 w-3.5" />
            </Button>
          )}
          {!isSummaryView && !isWalkthroughView && !isUsagesView && selection && repoRoot && isIdeHost() && (
            <>
              <Button
                variant="icon"
                size="xs"
                aria-label="IDE Hover"
                title="Show native IDE documentation for this location"
                onClick={() =>
                  invokeIdeCodeAction(
                    repoRoot,
                    selection.filePath,
                    selection.startLine,
                    "hover",
                    selection.symbolName
                  )
                }
              >
                <IconBook className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="icon"
                size="xs"
                aria-label="Go to Definition"
                title="Go to definition in the native IDE"
                onClick={() =>
                  invokeIdeCodeAction(
                    repoRoot,
                    selection.filePath,
                    selection.startLine,
                    "definition",
                    selection.symbolName
                  )
                }
              >
                <IconExternalLink className="h-3.5 w-3.5" />
              </Button>
            </>
          )}
          <Button
            variant="icon"
            size="xs"
            aria-label="Close"
            title="Close AI dock"
            shortcut="Esc"
            onClick={onClose}
          >
            <IconX className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-subtle)] px-2 py-1.5">
        <div
          className="flex min-w-0 flex-1 items-center gap-1"
          role="group"
          aria-label="Explanation mode"
        >
          {summaryTarget && onSelectSummaryPanel && (
            <button
              type="button"
              aria-label="File Summary"
              aria-pressed={isSummaryView}
              title="File Summary — Concise overview of this file change"
              onClick={onSelectSummaryPanel}
              className={`inline-flex h-7 flex-1 min-w-0 items-center justify-center gap-1.5 rounded-md border px-2 text-[11.5px] font-medium transition ${
                isSummaryView
                  ? "border-[var(--hw-border)] bg-[var(--hw-card)] text-[var(--hw-text)] shadow-2xs"
                  : "border-transparent bg-transparent text-[var(--hw-text-secondary)] hover:bg-[var(--hw-card)]/60 hover:text-[var(--hw-text)]"
              }`}
            >
              <IconFileSummary className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">Summary</span>
              {summaryState?.summary && (
                <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
              )}
            </button>
          )}
          {summaryTarget && onSelectWalkthroughPanel && (
            <button
              type="button"
              aria-label="Walkthrough"
              aria-pressed={isWalkthroughView}
              title="Walkthrough — Line-mapped step-by-step guide"
              onClick={onSelectWalkthroughPanel}
              className={`inline-flex h-7 flex-1 min-w-0 items-center justify-center gap-1.5 rounded-md border px-2 text-[11.5px] font-medium transition ${
                isWalkthroughView
                  ? "border-[var(--hw-border)] bg-[var(--hw-card)] text-[var(--hw-text)] shadow-2xs"
                  : "border-transparent bg-transparent text-[var(--hw-text-secondary)] hover:bg-[var(--hw-card)]/60 hover:text-[var(--hw-text)]"
              }`}
            >
              <IconListOrdered className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">Walkthrough</span>
              {walkthroughData && (
                <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
              )}
            </button>
          )}
          {(() => {
            const explainActive =
              !isSummaryView && !isWalkthroughView && !isUsagesView && mode !== "ask";
            const hasAnyExplainCached = Boolean(
              availableModes?.some((m) => m !== "ask")
            );
            return (
              <button
                type="button"
                aria-label="Explain"
                aria-pressed={explainActive}
                title="Explain — Auto, Worked Example, Diagram, Widget, or Slides"
                onClick={() => onModeChange(mode === "ask" ? "auto" : mode)}
                className={`inline-flex h-7 flex-1 min-w-0 items-center justify-center gap-1.5 rounded-md border px-2 text-[11.5px] font-medium transition ${
                  explainActive
                    ? "border-[var(--hw-border)] bg-[var(--hw-card)] text-[var(--hw-text)] shadow-2xs"
                    : "border-transparent bg-transparent text-[var(--hw-text-secondary)] hover:bg-[var(--hw-card)]/60 hover:text-[var(--hw-text)]"
                }`}
              >
                <IconCpu className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">Explain</span>
                {hasAnyExplainCached && (
                  <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                )}
              </button>
            );
          })()}
          {(() => {
            const askActive =
              !isSummaryView && !isWalkthroughView && !isUsagesView && mode === "ask";
            return (
              <button
                type="button"
                aria-label="Ask"
                aria-pressed={askActive}
                title="Ask — Interactive chat about this code"
                onClick={() => onModeChange("ask")}
                className={`inline-flex h-7 flex-1 min-w-0 items-center justify-center gap-1.5 rounded-md border px-2 text-[11.5px] font-medium transition ${
                  askActive
                    ? "border-[var(--hw-border)] bg-[var(--hw-card)] text-[var(--hw-text)] shadow-2xs"
                    : "border-transparent bg-transparent text-[var(--hw-text-secondary)] hover:bg-[var(--hw-card)]/60 hover:text-[var(--hw-text)]"
                }`}
              >
                <IconComment className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">Ask</span>
                {askTurns.length > 0 && (
                  <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                )}
              </button>
            );
          })()}
          {usagesContent && onSelectUsagesPanel && (
            <button
              type="button"
              aria-label="Usages"
              aria-pressed={isUsagesView}
              title="Docked symbol usages & references"
              onClick={onSelectUsagesPanel}
              className={`inline-flex h-7 flex-1 min-w-0 items-center justify-center gap-1 rounded-md border px-2 text-[11.5px] font-medium transition ${
                isUsagesView
                  ? "border-[var(--hw-border)] bg-[var(--hw-card)] text-[var(--hw-text)] shadow-2xs"
                  : "border-transparent bg-transparent text-[var(--hw-text-secondary)] hover:bg-[var(--hw-card)]/60 hover:text-[var(--hw-text)]"
              }`}
            >
              <IconCrosshair className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">Usages{usagesCount !== null ? ` (${usagesCount})` : ""}</span>
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {isSummaryView && onRegenerateSummary ? (
            summaryState?.summary ? (
              <Button
                variant="icon"
                size="xs"
                loading={summaryLoading}
                aria-label="Regenerate"
                title="Regenerate file summary"
                onClick={onRegenerateSummary}
              >
                <IconRefresh className="h-3 w-3" />
              </Button>
            ) : (
              <Button
                variant="primary"
                size="xs"
                loading={summaryLoading}
                onClick={onRegenerateSummary}
              >
                {summaryLoading ? "Summarizing…" : "Summarize"}
              </Button>
            )
          ) : isWalkthroughView && onRunWalkthrough ? (
            walkthroughData ? (
              <Button
                variant="icon"
                size="xs"
                loading={walkthroughLoading}
                aria-label="Refresh"
                title="Refresh walkthrough"
                onClick={() => onRunWalkthrough(walkthroughScope)}
              >
                <IconRefresh className="h-3 w-3" />
              </Button>
            ) : (
              <Button
                variant="primary"
                size="xs"
                loading={walkthroughLoading}
                onClick={() => onRunWalkthrough(walkthroughScope)}
              >
                {walkthroughLoading ? "Mapping…" : "Generate"}
              </Button>
            )
          ) : (
            !isSummaryView &&
            !isWalkthroughView &&
            !isUsagesView &&
            mode !== "ask" &&
            onRunExplain &&
            (payload && (hasSavedForMode || isCurrentModePayload) ? (
              <Button
                variant="icon"
                size="xs"
                loading={loading}
                disabled={!selection}
                aria-label={runButtonLabel}
                title={runButtonLabel}
                onClick={triggerPrimaryRun}
              >
                <IconRefresh className="h-3 w-3" />
              </Button>
            ) : (
              <Button
                variant="primary"
                size="xs"
                loading={loading}
                disabled={!selection}
                onClick={triggerPrimaryRun}
              >
                {runButtonLabel}
              </Button>
            ))
          )}
        </div>
      </div>

      {isUsagesView && usagesContent ? (
        <div className="flex min-h-0 flex-1 flex-col bg-[var(--hw-canvas)]">{usagesContent}</div>
      ) : isWalkthroughView ? (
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
                <button
                  type="button"
                  aria-pressed={walkthroughScope === "trace"}
                  onClick={() => onWalkthroughScopeChange("trace")}
                  className={`rounded px-2 py-0.5 font-medium transition ${
                    walkthroughScope === "trace"
                      ? "bg-[var(--hw-card)] text-[var(--hw-accent-text)] shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Trace flow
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
                <Spinner size="xs" className="text-[var(--hw-accent-text)]" />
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
                {walkthroughData.mermaid_sequence && (
                  <pre
                    data-testid="walkthrough-trace-sequence"
                    className="overflow-x-auto rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)] p-2.5 font-mono text-[10.5px] leading-relaxed text-[var(--hw-text-secondary)]"
                  >
                    {walkthroughData.mermaid_sequence}
                  </pre>
                )}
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
                        className={`cursor-pointer rounded-lg border p-2.5 text-left transition ${
                          active
                            ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)]/50 ring-1 ring-[var(--hw-accent)]"
                            : "border-[var(--hw-border)] bg-[var(--hw-card)] hover:border-[var(--hw-border-strong)]"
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
                            {step.file_path ? `${splitPath(step.file_path).name}:` : ""}L{step.start_line}–{step.end_line}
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
                <Spinner size="xs" className="text-[var(--hw-accent-text)]" />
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
        <div className="flex min-h-0 flex-1 flex-col bg-[var(--hw-canvas)]">
          <div
            ref={chatScrollRef}
            data-testid="ask-chat-thread"
            className="flex-1 space-y-2.5 overflow-y-auto p-3"
          >
            {snippetCard}
            {contextPillsNode}
            {askTurns.length === 0 && (
              <div className="rounded-lg border border-dashed border-[var(--hw-border-strong)] bg-[var(--hw-card)] p-3 text-xs text-[var(--hw-muted)]">
                Ask anything about this code — e.g.{" "}
                <span className="italic text-[var(--hw-text)]">"explain this regex anchor by anchor"</span> or{" "}
                <span className="italic text-[var(--hw-text)]">"what edge cases can fail here?"</span>. Responses stream live with token counts.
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
                          <Spinner size="xs" className="text-[var(--hw-accent-text)]" />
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
            className="shrink-0 border-t border-[var(--hw-border)] bg-[var(--hw-chrome)] px-2.5 py-2"
          >
            {onSendAskMessage && selection && !isAskStreaming && askTurns.length === 0 && (
              <div className="mb-1.5 flex flex-wrap gap-1">
                {SMART_REVIEW_PROMPTS.map((promptText) => (
                  <button
                    key={promptText}
                    type="button"
                    onClick={() => onSendAskMessage(promptText)}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--hw-border)] bg-[var(--hw-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--hw-text-secondary)] transition hover:border-[var(--hw-accent)] hover:bg-[var(--hw-accent-soft)] hover:text-[var(--hw-accent-text)]"
                  >
                    <IconComment className="h-3 w-3" />
                    <span>{promptText}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="flex items-center gap-1.5">
              <Textarea
                rows={1}
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    submitChatMessage();
                  }
                }}
                placeholder="Ask AI about this code… (Enter to send)"
                aria-label="Chat message"
                className="min-h-[30px] max-h-24 flex-1 resize-y px-2.5 py-1.5"
              />
              {isAskStreaming && onStopAskChat ? (
                <Button variant="danger" size="sm" onClick={onStopAskChat}>
                  Stop
                </Button>
              ) : (
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={!selection || !chatInput.trim() || isAskStreaming}
                >
                  Send
                </Button>
              )}
              {askTurns.length > 0 && !isAskStreaming && onClearAskChat && (
                <Button variant="secondary" size="sm" onClick={onClearAskChat}>
                  Clear
                </Button>
              )}
            </div>
          </form>
          <div
            data-testid="ask-session-bar"
            className="flex min-h-[30px] shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--hw-border)] bg-[var(--hw-subtle)] px-3 py-1 font-mono text-[10.5px] text-[var(--hw-muted)]"
          >
            <div className="flex min-w-0 items-center gap-2">
              {askSessionActive ? (
                <span
                  data-testid="ask-session-active"
                  title="Continuing the same CLI session until Clear or provider/model change"
                  className="inline-flex items-center gap-1 text-[var(--hw-success-text)]"
                >
                  <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  Session active
                </span>
              ) : (
                <span>{pinned ? "Pinned" : "Auto-sync ON"}</span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {compactEffortControl}
              {askTotals ? (
                <TokenUsageBadge testId="ask-total-token-usage" usage={askTotals} />
              ) : (
                <span>—</span>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex-1 space-y-3 overflow-y-auto bg-[var(--hw-canvas)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SegmentedControl<ExplainUiMode>
              size="xs"
              ariaLabel="Explanation format"
              value={mode}
              onChange={(nextMode) => onModeChange(nextMode)}
              options={MODE_TABS.filter((tab) => tab.mode !== "ask").map((tab) => ({
                value: tab.mode,
                ariaLabel: tab.label,
                title: `${tab.label} — ${tab.help}`,
                label: (
                  <span className="inline-flex items-center gap-1">
                    <span>
                      {tab.mode === "auto"
                        ? "Auto"
                        : tab.mode === "example"
                        ? "Example"
                        : tab.mode === "interactive_html"
                        ? "Widget"
                        : tab.label}
                    </span>
                    {availableModes?.includes(tab.mode) && (
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-1.5 rounded-full bg-emerald-500"
                      />
                    )}
                  </span>
                ),
              }))}
            />
            {compactEffortControl}
          </div>

          {snippetCard}
          {contextPillsNode}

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
                  <Spinner size="xs" className="text-[var(--hw-accent-text)]" />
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
                  <Input
                    type="text"
                    size="md"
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
                    className="flex-1 text-xs"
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
