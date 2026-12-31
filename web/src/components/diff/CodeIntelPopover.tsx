import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { openExternalUrl } from "../../lib/ideBridge";
import { Markdown } from "../../lib/markdown";
import type { SymbolReviewContext } from "../../lib/symbolReviewContext";
import type {
  IdeDiagnostic,
  IdeHoverResponse,
  IdeSourceTarget,
  IdeSymbolKind,
} from "../../types/ideIntel";
import { Badge, Spinner } from "../ui";
import {
  IconAlertTriangle,
  IconArrowLeft,
  IconBookmark,
  IconCode,
  IconComment,
  IconCpu,
  IconCrosshair,
  IconExternalLink,
  IconEye,
  IconPin,
  IconX,
} from "../ui/Icons";

export interface CodeIntelPopoverProps {
  x: number;
  y: number;
  symbolWord: string;
  hoveredFilePath?: string | null;
  hoveredLine?: number | null;
  loading: boolean;
  hover: IdeHoverResponse | null;
  diagnostics: IdeDiagnostic[];
  canIdeNavigate: boolean;
  reviewContext?: SymbolReviewContext | null;
  onJumpToReviewHunk?: (hunkId: string) => void;
  pinned?: boolean;
  onTogglePin?: () => void;
  onMicroExplain?: (opts: {
    onDelta: (delta: string) => void;
    signal: AbortSignal;
  }) => Promise<string | null>;
  onNavigateDocLink?: (link: string) => Promise<IdeHoverResponse | null>;
  onOpenSource?: (target?: IdeSourceTarget | null) => void;
  onPeekDef: () => void;
  onGoToDef: () => void;
  onFindUsages: () => void;
  onExplain: () => void;
  onExplainFunction?: () => void;
  onAddDiagnosticNote?: (diag: IdeDiagnostic) => void;
  onClose: () => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}

const ALLOWED_DOC_TAGS = new Set([
  "p", "div", "span", "br", "hr", "pre", "code",
  "b", "strong", "i", "em", "u", "s", "sub", "sup",
  "ul", "ol", "li", "dl", "dt", "dd",
  "table", "thead", "tbody", "tfoot", "tr", "th", "td",
  "a", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote",
]);

const DROPPED_DOC_TAGS = new Set([
  "script", "style", "iframe", "object", "embed", "svg", "math",
  "template", "base", "form", "input", "button", "textarea", "select",
  "link", "meta", "img",
]);

/** Strictly sanitizes hover HTML using a tag/attribute allowlist while preserving safe links. */
export function sanitizeClientHtml(raw: string): string {
  if (typeof DOMParser === "undefined") {
    return raw.replace(/<[^>]+>/g, " ").trim();
  }
  const doc = new DOMParser().parseFromString(raw, "text/html");
  const out = doc.createElement("div");

  const copySafe = (srcNode: Node, targetParent: Node) => {
    if (srcNode.nodeType === Node.TEXT_NODE) {
      targetParent.appendChild(doc.createTextNode(srcNode.textContent ?? ""));
      return;
    }
    if (srcNode.nodeType !== Node.ELEMENT_NODE) return;
    const el = srcNode as Element;
    const tag = el.tagName.toLowerCase();
    if (DROPPED_DOC_TAGS.has(tag)) return;

    if (!ALLOWED_DOC_TAGS.has(tag)) {
      // Unwrap unknown benign tags by keeping only sanitized children.
      for (const child of [...el.childNodes]) {
        copySafe(child, targetParent);
      }
      return;
    }

    const clean = doc.createElement(tag);
    if (tag === "a") {
      const psiLink = el.getAttribute("data-psi-link")?.trim();
      const rawHref = el.getAttribute("href")?.trim() ?? "";
      if (psiLink) {
        clean.setAttribute("data-psi-link", psiLink);
        clean.setAttribute("href", "#");
      } else if (rawHref === "#" || /^https?:\/\//i.test(rawHref)) {
        clean.setAttribute("href", rawHref);
        if (/^https?:\/\//i.test(rawHref)) {
          clean.setAttribute("rel", "noopener noreferrer");
        }
      }
    } else if (tag === "td" || tag === "th") {
      for (const attr of ["colspan", "rowspan"] as const) {
        const val = el.getAttribute(attr);
        if (val && /^\d+$/.test(val.trim())) {
          const n = Math.max(1, Math.min(20, Number.parseInt(val.trim(), 10)));
          clean.setAttribute(attr, String(n));
        }
      }
    }

    for (const child of [...el.childNodes]) {
      copySafe(child, clean);
    }
    targetParent.appendChild(clean);
  };

  for (const child of [...doc.body.childNodes]) {
    copySafe(child, out);
  }
  return out.innerHTML;
}

const SHORT_KIND_LABEL: Partial<Record<IdeSymbolKind, string>> = {
  function: "fn",
  method: "method",
  struct: "struct",
  class: "class",
  interface: "interface",
  trait: "trait",
  enum: "enum",
  type: "type",
  field: "field",
  variable: "var",
  constant: "const",
  module: "mod",
  macro: "macro",
};

/** Fallback classifier when an IDE plugin doesn't include `symbolKind` in hover payloads. */
export function inferSymbolKind(hover: IdeHoverResponse | null): IdeSymbolKind | null {
  if (!hover) return null;
  if (hover.symbolKind) return hover.symbolKind;
  const raw = [hover.signature ?? "", hover.docsMarkdown ?? "", hover.docsHtml ?? ""]
    .join("\n")
    .replace(/<[^>]+>/g, " ")
    .slice(0, 400);
  if (!raw.trim()) return null;
  if (/\(method\)|\bmethod\b/i.test(raw)) return "method";
  if (/\(function\)|\b(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|function|func|def|fun)\s+\w+/i.test(raw)) {
    return "function";
  }
  if (/\bmacro_rules!\s|\bmacro\s+\w+|^\s*\w+!\s*\(/m.test(raw)) return "macro";
  if (/\bstruct\s+\w+/i.test(raw)) return "struct";
  if (/\binterface\s+\w+/i.test(raw)) return "interface";
  if (/\btrait\s+\w+/i.test(raw)) return "trait";
  if (/\benum\s+\w+/i.test(raw)) return "enum";
  if (/\bclass\s+\w+/i.test(raw)) return "class";
  if (/\btype\s+\w+/i.test(raw)) return "type";
  if (/\bconst\s+\w+|\bstatic\s+\w+/i.test(raw)) return "constant";
  if (/\(property\)|\bfield\b/i.test(raw)) return "field";
  if (/\b(mod|module|namespace|package)\s+\w+/i.test(raw)) return "module";
  if (/\(parameter\)|\(local\s+var\)|\b(let|var)\s+\w+/i.test(raw)) return "variable";
  return null;
}

/**
 * Editorial hover card rendered over code tokens showing live IDE signatures,
 * documentation (with interactive `psi_element://` and external links),
 * matching diagnostics, and quick actions (Peek / Go to Def / Usages / Explain).
 */
export function CodeIntelPopover({
  x,
  y,
  symbolWord,
  hoveredFilePath = null,
  hoveredLine = null,
  loading,
  hover,
  diagnostics,
  canIdeNavigate,
  reviewContext,
  onJumpToReviewHunk,
  pinned = false,
  onTogglePin,
  onMicroExplain,
  onNavigateDocLink,
  onOpenSource,
  onPeekDef,
  onGoToDef,
  onFindUsages,
  onExplain,
  onExplainFunction,
  onAddDiagnosticNote,
  onClose,
  onMouseEnter,
  onMouseLeave,
}: CodeIntelPopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [docHistory, setDocHistory] = useState<Array<{ symbolWord: string; hover: IdeHoverResponse }>>([]);
  const [linkedDoc, setLinkedDoc] = useState<{ symbolWord: string; hover: IdeHoverResponse } | null>(null);
  const [linkLoading, setLinkLoading] = useState(false);
  const [dragOffset, setDragOffset] = useState<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const dragOriginRef = useRef<{ startX: number; startY: number; origDx: number; origDy: number } | null>(null);
  const [microState, setMicroState] = useState<{
    open: boolean;
    loading: boolean;
    text: string;
    error: string | null;
  }>({ open: false, loading: false, text: "", error: null });
  const mountedRef = useRef(true);
  const linkSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      linkSeqRef.current += 1;
    };
  }, []);
  const microAbortRef = useRef<AbortController | null>(null);

  // Reset navigation stack and micro-explain when the root hovered token changes.
  useEffect(() => {
    setDocHistory([]);
    setLinkedDoc(null);
    setLinkLoading(false);
    microAbortRef.current?.abort();
    microAbortRef.current = null;
    setMicroState({ open: false, loading: false, text: "", error: null });
  }, [symbolWord, hover]);

  useEffect(() => {
    return () => {
      microAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!pinned) {
      setDragOffset({ dx: 0, dy: 0 });
    }
  }, [pinned, x, y]);

  useEffect(() => {
    if (pinned) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onMouseDown = (e: MouseEvent) => {
      const el = popoverRef.current;
      if (el && !el.contains(e.target as Node)) {
        onClose();
      }
    };
    const onScroll = (e: Event) => {
      const el = popoverRef.current;
      if (el && e.target instanceof Node && el.contains(e.target)) {
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [onClose, pinned]);

  const handleHeaderMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!pinned) return;
    if ((e.target as HTMLElement | null)?.closest("button")) return;
    e.preventDefault();
    dragOriginRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origDx: dragOffset.dx,
      origDy: dragOffset.dy,
    };
    const onMove = (ev: MouseEvent) => {
      const origin = dragOriginRef.current;
      if (!origin) return;
      setDragOffset({
        dx: origin.origDx + (ev.clientX - origin.startX),
        dy: origin.origDy + (ev.clientY - origin.startY),
      });
    };
    const onUp = () => {
      dragOriginRef.current = null;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const triggerMicroExplain = () => {
    if (!onMicroExplain) return;
    microAbortRef.current?.abort();
    const controller = new AbortController();
    microAbortRef.current = controller;
    setMicroState({ open: true, loading: true, text: "", error: null });
    onMicroExplain({
      onDelta: (delta) => {
        if (controller.signal.aborted) return;
        setMicroState((prev) => ({
          ...prev,
          open: true,
          text: prev.text + delta,
        }));
      },
      signal: controller.signal,
    }).then(
      (finalText) => {
        if (controller.signal.aborted) return;
        setMicroState((prev) => ({
          open: true,
          loading: false,
          text: finalText ?? prev.text,
          error: null,
        }));
      },
      (err) => {
        if (controller.signal.aborted) return;
        setMicroState((prev) => ({
          ...prev,
          loading: false,
          error: err instanceof Error ? err.message : "Failed to explain symbol",
        }));
      }
    );
  };

  const activeHover = linkedDoc?.hover ?? hover;
  const activeTitle = linkedDoc?.symbolWord ?? hover?.symbolName ?? symbolWord;
  const resolvedKind = inferSymbolKind(activeHover);
  const shortKindLabel = resolvedKind ? SHORT_KIND_LABEL[resolvedKind] ?? null : null;
  const isCallable =
    resolvedKind === "function" || resolvedKind === "method" || resolvedKind === "macro";
  const hasDef = activeHover?.hasDefinition ?? Boolean(activeHover?.sourceTarget);
  const matchesHoveredLocation = Boolean(
    activeHover?.sourceTarget &&
      hoveredFilePath &&
      hoveredLine != null &&
      (activeHover.sourceTarget.repoRelPath === hoveredFilePath ||
        activeHover.sourceTarget.absPath.endsWith(`/${hoveredFilePath}`) ||
        activeHover.sourceTarget.absPath.endsWith(`\\${hoveredFilePath}`)) &&
      Math.abs(activeHover.sourceTarget.line - hoveredLine) <= 1
  );
  const atDef =
    docHistory.length === 0 && (activeHover?.isAtDefinition ?? matchesHoveredLocation);
  const safeDocsHtml = useMemo(
    () => (activeHover?.docsHtml ? sanitizeClientHtml(activeHover.docsHtml) : null),
    [activeHover?.docsHtml]
  );
  const hasRichDocs = Boolean(activeHover?.docsMarkdown || safeDocsHtml);
  const isBusy = loading || linkLoading;
  const showSourceAction = Boolean(
    docHistory.length > 0 && canIdeNavigate && onOpenSource && activeHover?.sourceTarget
  );
  const showDefActions = Boolean(
    canIdeNavigate && !isBusy && !atDef && (hasDef || activeHover == null)
  );
  const showUsagesAction = Boolean(
    !isBusy &&
      (hasDef ||
        atDef ||
        resolvedKind !== null ||
        /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(activeTitle))
  );
  const showExplainFnAction = Boolean(
    onExplainFunction && !isBusy && (isCallable || (resolvedKind === null && activeHover == null))
  );

  const handleDocClick = (e: React.MouseEvent<HTMLElement>) => {
    const anchor = (e.target as HTMLElement | null)?.closest("a");
    if (!anchor) return;
    const psiLink = anchor.getAttribute("data-psi-link");
    if (psiLink && onNavigateDocLink) {
      e.preventDefault();
      e.stopPropagation();
      const prevEntry = {
        symbolWord: activeTitle,
        hover: activeHover ?? {},
      };
      setLinkLoading(true);
      const seq = ++linkSeqRef.current;
      onNavigateDocLink(psiLink).then(
        (res) => {
          if (!mountedRef.current || seq !== linkSeqRef.current) return;
          setLinkLoading(false);
          if (res && (res.docsHtml || res.docsMarkdown || res.signature)) {
            setDocHistory((prev) => [...prev, prevEntry]);
            setLinkedDoc({
              symbolWord: res.symbolName || psiLink.split("::").pop() || psiLink,
              hover: res,
            });
          }
        },
        () => {
          if (!mountedRef.current || seq !== linkSeqRef.current) return;
          setLinkLoading(false);
        }
      );
      return;
    }
    const href = anchor.getAttribute("href");
    if (href && /^https?:\/\//i.test(href)) {
      e.preventDefault();
      e.stopPropagation();
      openExternalUrl(href);
    }
  };

  // Clamp position inside viewport so hover cards never clip off-screen.
  const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const baseLeft = Math.max(12, Math.min(x, vw - 440));
  const baseTop = y + 260 > vh ? Math.max(12, y - 180) : Math.max(12, y + 14);
  const left = Math.max(12, Math.min(baseLeft + dragOffset.dx, vw - 120));
  const top = Math.max(12, Math.min(baseTop + dragOffset.dy, vh - 80));
  const reviewFileBase = reviewContext?.filePath.split("/").pop() ?? reviewContext?.filePath ?? "";
  const statusPillLabel = reviewContext
    ? reviewContext.status === "new"
      ? reviewContext.chapterOrder != null
        ? `New · Ch ${reviewContext.chapterOrder}`
        : "New in diff"
      : reviewContext.chapterOrder != null
      ? `Modified · Ch ${reviewContext.chapterOrder}`
      : "Modified in diff"
    : null;

  const popoverNode = (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={`Symbol details for ${activeTitle}`}
      data-testid="code-intel-popover"
      data-pinned={pinned ? "true" : "false"}
      onMouseEnter={onMouseEnter}
      onMouseLeave={pinned || microState.open ? undefined : onMouseLeave}
      style={{ left, top }}
      className={`fixed z-50 w-[420px] max-w-[calc(100vw-24px)] overflow-hidden rounded-lg border border-[var(--hw-border-strong)] bg-[var(--hw-card)] font-sans text-xs shadow-xl ${
        pinned ? "ring-1 ring-[var(--hw-accent)]/40" : ""
      }`}
    >
      <div
        onMouseDown={handleHeaderMouseDown}
        className={`flex items-center justify-between gap-2 border-b border-[var(--hw-border)] bg-[var(--hw-chrome)] px-3 py-1.5 ${
          pinned ? "cursor-grab select-none active:cursor-grabbing" : ""
        }`}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {docHistory.length > 0 && (
            <button
              type="button"
              aria-label="Back to previous documentation"
              onClick={() => {
                const prev = docHistory[docHistory.length - 1];
                setDocHistory((h) => h.slice(0, -1));
                if (docHistory.length === 1) setLinkedDoc(null);
                else setLinkedDoc(prev);
              }}
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border border-[var(--hw-border)] bg-[var(--hw-card)] text-slate-600 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
            >
              <IconArrowLeft className="h-3 w-3" />
            </button>
          )}
          {shortKindLabel && (
            <span data-testid="hover-symbol-kind" className="inline-flex shrink-0">
              <Badge tone="accent" size="xs" mono>
                {shortKindLabel}
              </Badge>
            </span>
          )}
          <span className="truncate font-mono text-[11px] font-semibold text-slate-900">
            {activeTitle}
          </span>
          {atDef && !isBusy && docHistory.length === 0 && (
            <Badge tone="neutral" size="xs">
              At def
            </Badge>
          )}
          {reviewContext && statusPillLabel && docHistory.length === 0 && (
            <button
              type="button"
              data-testid="hover-review-status-pill"
              title={
                reviewContext.chapterTitle
                  ? `Jump to hunk in ${reviewContext.filePath} (${reviewContext.chapterTitle})`
                  : `Jump to hunk in ${reviewContext.filePath}`
              }
              onClick={() => {
                onJumpToReviewHunk?.(reviewContext.hunkId);
                if (!pinned) onClose();
              }}
              className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px] font-semibold transition hover:opacity-90 ${
                reviewContext.status === "new"
                  ? "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200"
                  : "bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)] ring-1 ring-[var(--hw-accent)]/25"
              }`}
            >
              {statusPillLabel}
            </button>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {activeHover?.indexing && (
            <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-800 ring-1 ring-amber-200">
              IDE indexing…
            </span>
          )}
          {onTogglePin && (
            <button
              type="button"
              data-testid="hover-pin-btn"
              aria-pressed={Boolean(pinned)}
              aria-label={pinned ? "Unpin symbol card" : "Pin symbol card"}
              title={pinned ? "Unpin card" : "Pin card (drag header to move)"}
              onClick={onTogglePin}
              className={`inline-flex h-5 w-5 items-center justify-center rounded transition ${
                pinned
                  ? "bg-[var(--hw-accent-soft)] text-[var(--hw-accent-text)]"
                  : "text-slate-500 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
              }`}
            >
              <IconPin className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            aria-label="Close symbol popover"
            onClick={onClose}
            className="inline-flex h-5 w-5 items-center justify-center rounded text-slate-500 hover:bg-[var(--hw-subtle)] hover:text-slate-900"
          >
            <IconX className="h-3 w-3" />
          </button>
        </div>
      </div>

      <div className="max-h-72 space-y-2 overflow-y-auto px-3 py-2" onClick={handleDocClick}>
        {reviewContext?.signatureDiff && docHistory.length === 0 && (
          <div
            data-testid="hover-signature-diff"
            className="overflow-hidden rounded border border-[var(--hw-border)] font-mono text-[10.5px] leading-snug"
          >
            <div className="overflow-x-auto whitespace-pre bg-rose-50 px-2 py-1 text-rose-900">
              <span className="mr-1.5 select-none font-semibold text-rose-600">−</span>
              {reviewContext.signatureDiff.before}
            </div>
            <div className="overflow-x-auto whitespace-pre border-t border-[var(--hw-border)] bg-emerald-50 px-2 py-1 text-emerald-900">
              <span className="mr-1.5 select-none font-semibold text-emerald-600">+</span>
              {reviewContext.signatureDiff.after}
            </div>
          </div>
        )}

        {reviewContext &&
          docHistory.length === 0 &&
          (reviewContext.openNotesCount > 0 || reviewContext.keyDecisionTitle) && (
            <button
              type="button"
              data-testid="hover-review-context"
              onClick={() => {
                onJumpToReviewHunk?.(reviewContext.hunkId);
                if (!pinned) onClose();
              }}
              className="flex w-full items-center gap-2 rounded border border-[var(--hw-border)] bg-[var(--hw-subtle)]/80 px-2 py-1 text-left text-[10.5px] text-slate-700 transition hover:border-[var(--hw-accent)] hover:text-[var(--hw-accent-text)]"
            >
              {reviewContext.openNotesCount > 0 && (
                <span className="inline-flex shrink-0 items-center gap-1 font-medium">
                  <IconComment className="h-3 w-3 text-amber-600" />
                  <span>
                    {reviewContext.openNotesCount} open note
                    {reviewContext.openNotesCount === 1 ? "" : "s"} in {reviewFileBase}
                  </span>
                </span>
              )}
              {reviewContext.keyDecisionTitle && (
                <span className="inline-flex min-w-0 items-center gap-1 truncate">
                  <IconBookmark className="h-3 w-3 shrink-0 text-[var(--hw-accent-text)]" />
                  <span className="truncate">Key decision: {reviewContext.keyDecisionTitle}</span>
                </span>
              )}
            </button>
          )}

        {microState.open && (
          <div
            data-testid="hover-micro-explain"
            className="space-y-1.5 rounded-md border border-[var(--hw-accent)]/30 bg-[var(--hw-accent-soft)]/50 px-2.5 py-2"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-[var(--hw-accent-text)]">
                <IconCpu className="h-3 w-3" />
                <span>Why here?</span>
              </span>
              <button
                type="button"
                onClick={onExplain}
                className="text-[10.5px] font-medium text-[var(--hw-accent-text)] hover:underline"
              >
                Open in Dock
              </button>
            </div>
            {microState.loading && !microState.text && (
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--hw-muted)]">
                <Spinner size="xs" className="text-[var(--hw-accent-text)]" />
                <span>Thinking…</span>
              </div>
            )}
            {microState.text && (
              <div className="text-[11.5px] leading-relaxed text-slate-800">
                <Markdown text={microState.text} />
              </div>
            )}
            {microState.error && (
              <p className="text-[11px] text-rose-700">{microState.error}</p>
            )}
          </div>
        )}
        {diagnostics.length > 0 && docHistory.length === 0 && (
          <div className="space-y-1.5">
            {diagnostics.map((d, i) => (
              <div
                key={`${d.line}-${d.startCol}-${i}`}
                className={`flex items-start justify-between gap-2 rounded-md border px-2 py-1.5 text-[11px] ${
                  d.severity === "error"
                    ? "border-rose-200 bg-rose-50 text-rose-900"
                    : "border-amber-200 bg-amber-50 text-amber-900"
                }`}
              >
                <div className="flex min-w-0 items-start gap-1.5">
                  <IconAlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <div className="min-w-0">
                    <div className="break-words">{d.message}</div>
                    {d.source && (
                      <div className="mt-0.5 font-mono text-[10px] opacity-70">{d.source}</div>
                    )}
                  </div>
                </div>
                {onAddDiagnosticNote && (
                  <button
                    type="button"
                    title="Add diagnostic as review note"
                    onClick={() => onAddDiagnosticNote(d)}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-current/25 bg-white/80 px-1.5 py-0.5 text-[10px] font-medium hover:bg-white"
                  >
                    <IconComment className="h-2.5 w-2.5" />
                    <span>Note</span>
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        {isBusy && (
          <div className="flex items-center gap-2 text-[11px] text-[var(--hw-muted)]">
            <Spinner size="xs" className="text-[var(--hw-accent-text)]" />
            <span>{linkLoading ? "Loading linked documentation…" : "Querying IDE analyzer…"}</span>
          </div>
        )}

        {activeHover?.signature && !hasRichDocs && (
          <pre className="overflow-x-auto rounded border border-[var(--hw-border)] bg-[var(--hw-subtle)] px-2 py-1.5 font-mono text-[11px] leading-snug text-slate-900">
            {activeHover.signature}
          </pre>
        )}

        {activeHover?.docsMarkdown ? (
          <div className="prose-xs text-[11.5px] leading-relaxed text-slate-700 [&_a]:cursor-pointer [&_a]:text-[var(--hw-accent-text)] [&_a]:underline [&_a]:decoration-[var(--hw-accent)]/40 hover:[&_a]:decoration-[var(--hw-accent)]">
            <Markdown text={activeHover.docsMarkdown} />
          </div>
        ) : safeDocsHtml ? (
          <div
            className="text-[11.5px] leading-relaxed text-slate-700 [&_a]:cursor-pointer [&_a]:text-[var(--hw-accent-text)] [&_a]:underline [&_a]:decoration-[var(--hw-accent)]/40 hover:[&_a]:decoration-[var(--hw-accent)] [&_code]:rounded [&_code]:bg-[var(--hw-subtle)] [&_code]:px-1 [&_code]:font-mono [&_code]:text-[10.5px] [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-[var(--hw-subtle)] [&_pre]:p-2"
            dangerouslySetInnerHTML={{ __html: safeDocsHtml }}
          />
        ) : (
          !isBusy &&
          !activeHover?.signature &&
          diagnostics.length === 0 && (
            <p className="text-[11px] text-slate-500">
              {activeHover?.indexing
                ? "The IDE is still indexing this project."
                : "No quick documentation available for this token."}
            </p>
          )
        )}

        {activeHover?.externalUrls && activeHover.externalUrls.length > 0 && (
          <div className="space-y-1 border-t border-[var(--hw-border)] pt-2">
            {activeHover.externalUrls.map((url) => {
              let host = url;
              try {
                host = new URL(url).hostname;
              } catch {
                // Keep raw URL when parsing fails.
              }
              return (
                <button
                  key={url}
                  type="button"
                  onClick={() => openExternalUrl(url)}
                  className="flex items-center gap-1 text-[11px] font-medium text-[var(--hw-accent-text)] hover:underline"
                >
                  <code className="rounded bg-[var(--hw-subtle)] px-1 font-mono text-[10px]">{activeTitle}</code>
                  <span>on {host}</span>
                  <IconExternalLink className="h-3 w-3 shrink-0 opacity-80" />
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1 border-t border-[var(--hw-border)] bg-[var(--hw-subtle)]/70 px-2.5 py-1.5">
        {showSourceAction && onOpenSource && (
          <button
            type="button"
            title="Open source file in IDE"
            onClick={() => onOpenSource(activeHover?.sourceTarget ?? null)}
            className="inline-flex items-center gap-1 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 py-0.5 text-[10.5px] font-medium text-slate-700 hover:border-[var(--hw-accent)] hover:text-[var(--hw-accent-text)]"
          >
            <IconCode className="h-3 w-3" />
            <span>Source</span>
          </button>
        )}
        {showDefActions && (
          <>
            <button
              type="button"
              onClick={onPeekDef}
              className="inline-flex items-center gap-1 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 py-0.5 text-[10.5px] font-medium text-slate-700 hover:border-[var(--hw-accent)] hover:text-[var(--hw-accent-text)]"
            >
              <IconEye className="h-3 w-3" />
              <span>Peek Def</span>
            </button>
            <button
              type="button"
              onClick={onGoToDef}
              className="inline-flex items-center gap-1 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 py-0.5 text-[10.5px] font-medium text-slate-700 hover:border-[var(--hw-accent)] hover:text-[var(--hw-accent-text)]"
            >
              <IconExternalLink className="h-3 w-3" />
              <span>Go to Def</span>
            </button>
          </>
        )}
        {showUsagesAction && (
          <button
            type="button"
            onClick={onFindUsages}
            className="inline-flex items-center gap-1 rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-2 py-0.5 text-[10.5px] font-medium text-slate-700 hover:border-[var(--hw-accent)] hover:text-[var(--hw-accent-text)]"
          >
            <IconCrosshair className="h-3 w-3" />
            <span>Usages</span>
          </button>
        )}
        <div className="ml-auto flex items-center gap-1">
          {showExplainFnAction && onExplainFunction && (
            <button
              type="button"
              data-testid="hover-explain-fn-btn"
              onClick={onExplainFunction}
              className="inline-flex items-center gap-1 rounded border border-[var(--hw-accent)]/35 bg-[var(--hw-card)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--hw-accent-text)] hover:border-[var(--hw-accent)] hover:bg-[var(--hw-accent-soft)]"
            >
              <IconCode className="h-3 w-3" />
              <span>Explain fn</span>
            </button>
          )}
          {onMicroExplain && (
            <button
              type="button"
              data-testid="hover-why-here-btn"
              onClick={triggerMicroExplain}
              className="inline-flex items-center gap-1 rounded border border-[var(--hw-accent)]/35 bg-[var(--hw-accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--hw-accent-text)] hover:border-[var(--hw-accent)]"
            >
              <IconComment className="h-3 w-3" />
              <span>Why here?</span>
            </button>
          )}
          <button
            type="button"
            onClick={onExplain}
            className="inline-flex items-center gap-1 rounded bg-[var(--hw-accent)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)]"
          >
            <IconCpu className="h-3 w-3" />
            <span>Explain</span>
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(popoverNode, document.body) : popoverNode;
}
