import { useEffect, useMemo, useState } from "react";
import type { AnalysisProgress } from "../../types/api";
import { Spinner } from "../ui";
import {
  IconCheckCircle,
  IconChevronLeft,
  IconChevronRight,
  IconClock,
  IconTerminal,
  IconXCircle,
  IconZap,
} from "../ui/Icons";

export type StepStatus = "pending" | "running" | "done" | "failed";

export interface WorkflowStep {
  id: string;
  label: string;
  detail?: string;
  status: StepStatus;
  startedAt?: number;
  endedAt?: number;
  logs: string[];
  children?: WorkflowStep[];
}

export interface TokenUsageState {
  inputTokens: number;
  outputTokens: number;
  promptBytes: number;
}

export interface AnalysisWorkflowState {
  status: "idle" | "running" | "complete" | "failed";
  startedAt: number | null;
  steps: WorkflowStep[];
  usage: TokenUsageState;
}

export function createInitialWorkflowState(now = Date.now()): AnalysisWorkflowState {
  return {
    status: "running",
    startedAt: now,
    steps: [
      { id: "prepare", label: "Prepare & index diff", status: "running", startedAt: now, logs: [] },
      { id: "synthesize", label: "Synthesize chapters", status: "pending", logs: [] },
      { id: "verify", label: "Verify 100% hunk coverage", status: "pending", logs: [] },
    ],
    usage: { inputTokens: 0, outputTokens: 0, promptBytes: 0 },
  };
}

function cloneSteps(steps: WorkflowStep[]): WorkflowStep[] {
  return steps.map((s) => ({
    ...s,
    logs: [...s.logs],
    children: s.children ? cloneSteps(s.children) : undefined,
  }));
}

function finishRunningSteps(steps: WorkflowStep[], now: number, nextStatus: "done" | "failed") {
  for (const step of steps) {
    if (step.children) finishRunningSteps(step.children, now, nextStatus);
    if (step.status === "running") {
      step.status = nextStatus;
      step.endedAt = now;
    }
  }
}

function ensureStepAfter(
  steps: WorkflowStep[],
  afterId: string,
  newStep: WorkflowStep
): WorkflowStep {
  const existing = steps.find((s) => s.id === newStep.id);
  if (existing) return existing;
  const idx = steps.findIndex((s) => s.id === afterId);
  if (idx >= 0) {
    steps.splice(idx + 1, 0, newStep);
  } else {
    steps.unshift(newStep);
  }
  return newStep;
}

function appendUniqueLog(step: WorkflowStep, line: string) {
  if (step.logs[step.logs.length - 1] !== line) {
    step.logs.push(line);
    if (step.logs.length > 60) step.logs.shift();
  }
}

export function applyAnalysisEvent(
  prev: AnalysisWorkflowState,
  ev: AnalysisProgress,
  now = Date.now()
): AnalysisWorkflowState {
  const steps = cloneSteps(prev.steps);
  let usage = { ...prev.usage };
  let status = prev.status;

  if (typeof ev === "object" && ev !== null && "Stage" in ev) {
    const msg = ev.Stage;
    const prepare = steps.find((s) => s.id === "prepare");
    if (msg.startsWith("Mapping ")) {
      if (prepare && prepare.status === "running") {
        prepare.status = "done";
        prepare.endedAt = now;
      }
      const mapStep = ensureStepAfter(steps, "prepare", {
        id: "map",
        label: msg,
        status: "running",
        startedAt: now,
        logs: [],
        children: [],
      });
      mapStep.label = msg;
      mapStep.status = "running";
    } else if (prepare) {
      prepare.status = "running";
      prepare.startedAt ??= now;
      prepare.detail = msg;
      appendUniqueLog(prepare, msg);
    }
  } else if (typeof ev === "object" && ev !== null && "BatchStarted" in ev) {
    const { index, total } = ev.BatchStarted;
    const prepare = steps.find((s) => s.id === "prepare");
    if (prepare && prepare.status === "running") {
      prepare.status = "done";
      prepare.endedAt = now;
    }
    const mapStep = ensureStepAfter(steps, "prepare", {
      id: "map",
      label: `Map ${total} diff batch(es)`,
      status: "running",
      startedAt: now,
      logs: [],
      children: [],
    });
    mapStep.status = "running";
    mapStep.children ??= [];
    const childId = `batch-${index}`;
    if (!mapStep.children.some((c) => c.id === childId)) {
      mapStep.children.push({
        id: childId,
        label: `Batch ${index}/${total}`,
        status: "running",
        startedAt: now,
        logs: [],
      });
      mapStep.children.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
    }
  } else if (typeof ev === "object" && ev !== null && "BatchDone" in ev) {
    const { index, total } = ev.BatchDone;
    const mapStep = steps.find((s) => s.id === "map");
    if (mapStep) {
      mapStep.children ??= [];
      const childId = `batch-${index}`;
      let child = mapStep.children.find((c) => c.id === childId);
      if (!child) {
        child = { id: childId, label: `Batch ${index}/${total}`, status: "done", startedAt: now, endedAt: now, logs: [] };
        mapStep.children.push(child);
      } else {
        child.status = "done";
        child.endedAt = now;
      }
      if (mapStep.children.length >= total && mapStep.children.every((c) => c.status === "done")) {
        mapStep.status = "done";
        mapStep.endedAt = now;
      }
    }
  } else if (ev === "Synthesizing") {
    for (const step of steps) {
      if (step.id === "prepare" || step.id === "map") {
        if (step.children) finishRunningSteps(step.children, now, "done");
        if (step.status !== "done") {
          step.status = "done";
          step.endedAt ??= now;
        }
      }
    }
    const synth = steps.find((s) => s.id === "synthesize");
    if (synth) {
      synth.status = "running";
      synth.startedAt ??= now;
    }
  } else if (ev === "Verifying") {
    const synth = steps.find((s) => s.id === "synthesize");
    if (synth && synth.status !== "done") {
      synth.status = "done";
      synth.endedAt ??= now;
    }
    const verify = steps.find((s) => s.id === "verify");
    if (verify) {
      verify.status = "running";
      verify.startedAt ??= now;
    }
  } else if (typeof ev === "object" && ev !== null && "Usage" in ev) {
    usage = {
      inputTokens: Math.max(usage.inputTokens, ev.Usage.input_tokens),
      outputTokens: Math.max(usage.outputTokens, ev.Usage.output_tokens),
      promptBytes: Math.max(usage.promptBytes, ev.Usage.prompt_bytes),
    };
  } else if (typeof ev === "object" && ev !== null && "Log" in ev) {
    const msg = ev.Log;
    const tokenMatch = /tokens=(\d+)\/(\d+)/.exec(msg);
    if (tokenMatch) {
      usage.inputTokens = Math.max(usage.inputTokens, Number(tokenMatch[1]) || 0);
      usage.outputTokens = Math.max(usage.outputTokens, Number(tokenMatch[2]) || 0);
    }
    const batchMatch = /^\[batch (\d+)\/(\d+)\]\s*(.*)$/.exec(msg);
    if (batchMatch) {
      const idx = batchMatch[1];
      const total = Number(batchMatch[2]);
      const line = batchMatch[3] || msg;
      const mapStep = ensureStepAfter(steps, "prepare", {
        id: "map",
        label: `Map ${total} diff batch(es)`,
        status: "running",
        startedAt: now,
        logs: [],
        children: [],
      });
      mapStep.children ??= [];
      let child = mapStep.children.find((c) => c.id === `batch-${idx}`);
      if (!child) {
        child = {
          id: `batch-${idx}`,
          label: `Batch ${idx}/${total}`,
          status: "running",
          startedAt: now,
          logs: [],
        };
        mapStep.children.push(child);
      }
      appendUniqueLog(child, line);
    } else {
      const target =
        steps.find((s) => s.status === "running") ??
        steps[steps.length - 1];
      if (target) appendUniqueLog(target, msg);
    }
  } else if (typeof ev === "object" && ev !== null && "Complete" in ev) {
    const { metrics } = ev.Complete;
    finishRunningSteps(steps, now, "done");
    for (const step of steps) {
      if (step.status === "pending") {
        step.status = "done";
        step.startedAt ??= now;
        step.endedAt ??= now;
      }
    }
    usage = {
      inputTokens: Math.max(usage.inputTokens, metrics.total_input_tokens),
      outputTokens: Math.max(usage.outputTokens, metrics.total_output_tokens),
      promptBytes: Math.max(usage.promptBytes, metrics.prompt_bytes),
    };
    status = "complete";
  } else if (typeof ev === "object" && ev !== null && "Failed" in ev) {
    finishRunningSteps(steps, now, "failed");
    const failedStep =
      steps.find((s) => s.status === "failed") ?? steps[steps.length - 1];
    if (failedStep) {
      failedStep.status = "failed";
      appendUniqueLog(failedStep, ev.Failed);
    }
    status = "failed";
  }

  return {
    status,
    startedAt: prev.startedAt ?? now,
    steps,
    usage,
  };
}

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}

export function TokenUsageBadge({
  usage,
  testId = "analysis-token-usage",
}: {
  usage: TokenUsageState;
  testId?: string;
}) {
  const hasExact = usage.inputTokens > 0 || usage.outputTokens > 0;
  const total = usage.inputTokens + usage.outputTokens;
  if (!hasExact && usage.promptBytes === 0) return null;

  if (hasExact) {
    return (
      <span
        data-testid={testId}
        title={`Input: ${usage.inputTokens.toLocaleString()} tokens · Output: ${usage.outputTokens.toLocaleString()} tokens (${total.toLocaleString()} total)`}
        className="inline-flex items-center gap-1 rounded border border-violet-200 bg-violet-50 px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-violet-800"
      >
        <IconZap className="h-3 w-3 shrink-0 text-violet-600" />
        <span>{formatTokenCount(usage.inputTokens)} in</span>
        <span className="text-violet-400">·</span>
        <span>{formatTokenCount(usage.outputTokens)} out</span>
      </span>
    );
  }

  const estTokens = Math.max(1, Math.round(usage.promptBytes / 4));
  const kb = (usage.promptBytes / 1024).toFixed(1);
  return (
    <span
      data-testid={testId}
      title={`Prompt sent: ${kb} KB (~${estTokens.toLocaleString()} estimated input tokens; exact CLI token count arrives on completion)`}
      className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-slate-600"
    >
      <IconZap className="h-3 w-3 shrink-0 text-slate-500" />
      <span>~{formatTokenCount(estTokens)} est. in</span>
      <span className="text-slate-400">({kb} KB)</span>
    </span>
  );
}

function StepStatusIcon({ status }: { status: StepStatus }) {
  switch (status) {
    case "running":
      return <Spinner size="xs" className="text-[var(--hw-accent-text)]" />;
    case "done":
      return <IconCheckCircle className="h-3.5 w-3.5 shrink-0 text-emerald-600" />;
    case "failed":
      return <IconXCircle className="h-3.5 w-3.5 shrink-0 text-rose-600" />;
    case "pending":
      return <IconClock className="h-3.5 w-3.5 shrink-0 text-slate-300" />;
  }
}

function formatDuration(step: WorkflowStep): string | null {
  if (!step.startedAt || !step.endedAt) return null;
  const ms = Math.max(0, step.endedAt - step.startedAt);
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function ElapsedTimer({
  startedAt,
  running,
}: {
  startedAt?: number | null;
  running: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running || !startedAt) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running, startedAt]);

  if (!running) return null;
  const secs = startedAt ? Math.max(0, Math.floor((now - startedAt) / 1000)) : 0;
  return <span className="font-mono text-[11px] tabular-nums text-slate-500">{secs}s</span>;
}

interface AnalysisProgressTreeProps {
  workflow: AnalysisWorkflowState;
  elapsedSecs?: number;
  compact?: boolean;
}

interface GraphColumn {
  id: string;
  title?: string;
  isParallel: boolean;
  nodes: Array<{
    step: WorkflowStep;
    y: number;
    cy: number;
  }>;
  headerY?: number;
}

const NODE_GAP = 10;
const GROUP_HEADER_H = 22;
const CONNECTOR_W = 40;

const EDGE_STROKE: Record<StepStatus, string> = {
  done: "#10b981",
  running: "var(--hw-accent)",
  failed: "#e11d48",
  pending: "#cbd5e1",
};

const NODE_CARD_STYLE: Record<StepStatus, string> = {
  done: "border-emerald-200 bg-white hover:border-emerald-400",
  running: "border-sky-400 bg-sky-50/60 shadow-xs hover:border-sky-500",
  failed: "border-rose-300 bg-rose-50/70 hover:border-rose-400",
  pending: "border-slate-200 bg-white/80 hover:border-slate-300",
};

const STATUS_BADGE_STYLE: Record<StepStatus, string> = {
  done: "border-emerald-200 bg-emerald-50 text-emerald-700",
  running: "border-sky-200 bg-sky-50 text-sky-700",
  failed: "border-rose-200 bg-rose-50 text-rose-700",
  pending: "border-slate-200 bg-slate-100 text-slate-500",
};

function findStepMatch(
  steps: WorkflowStep[],
  targetId: string | null
): { step: WorkflowStep; parent: WorkflowStep | null } | null {
  if (!targetId) return null;
  for (const s of steps) {
    if (s.id === targetId) return { step: s, parent: null };
    if (s.children) {
      const child = s.children.find((c) => c.id === targetId);
      if (child) return { step: child, parent: s };
    }
  }
  return null;
}

function buildGraphLayout(
  steps: WorkflowStep[],
  nodeH: number
): { columns: GraphColumn[]; canvasHeight: number } {
  const rawHeights = steps.map((step) => {
    const count = step.children && step.children.length > 0 ? step.children.length : 1;
    const isParallel = Boolean(step.children && step.children.length > 0);
    return (isParallel ? GROUP_HEADER_H : 0) + count * nodeH + Math.max(0, count - 1) * NODE_GAP;
  });

  const canvasHeight = Math.max(nodeH, ...rawHeights);
  const columns: GraphColumn[] = steps.map((step, idx) => {
    const children = step.children && step.children.length > 0 ? step.children : null;
    const isParallel = children !== null;
    const items = children ?? [step];
    const colH = rawHeights[idx];
    const topOffset = Math.max(0, Math.round((canvasHeight - colH) / 2));
    const listStart = topOffset + (isParallel ? GROUP_HEADER_H : 0);

    return {
      id: step.id,
      title: isParallel ? step.label : undefined,
      isParallel,
      headerY: isParallel ? topOffset : undefined,
      nodes: items.map((item, nIdx) => {
        const y = listStart + nIdx * (nodeH + NODE_GAP);
        return {
          step: item,
          y,
          cy: y + nodeH / 2,
        };
      }),
    };
  });

  return { columns, canvasHeight };
}

export function AnalysisProgressTree({
  workflow,
  elapsedSecs,
  compact = false,
}: AnalysisProgressTreeProps) {
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const nodeH = compact ? 48 : 56;
  const nodeW = compact ? 156 : 184;

  const { columns, canvasHeight } = useMemo(
    () => buildGraphLayout(workflow.steps, nodeH),
    [workflow.steps, nodeH]
  );

  const selectedMatch = useMemo(
    () => findStepMatch(workflow.steps, selectedStepId),
    [workflow.steps, selectedStepId]
  );

  const allFlatNodes = useMemo(() => {
    const items: Array<{ id: string; label: string; status: StepStatus }> = [];
    for (const s of workflow.steps) {
      if (s.children && s.children.length > 0) {
        for (const c of s.children) {
          items.push({ id: c.id, label: c.label, status: c.status });
        }
      } else {
        items.push({ id: s.id, label: s.label, status: s.status });
      }
    }
    return items;
  }, [workflow.steps]);

  const renderNodeSubtitle = (step: WorkflowStep) => {
    const dur = formatDuration(step);
    const logsPart = step.logs.length > 0 ? `${step.logs.length} log${step.logs.length === 1 ? "" : "s"}` : null;
    const statusText = dur ?? (step.status === "running" ? "running" : step.status);
    return [statusText, logsPart].filter(Boolean).join(" · ");
  };

  return (
    <div
      data-testid="analysis-workflow-tree"
      className={`flex flex-col rounded-md border border-slate-200 bg-white ${
        compact ? "max-h-72 p-2" : "max-h-[46vh] p-3 shadow-2xs"
      }`}
    >
      <div className="mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-1.5">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
          {workflow.status === "running"
            ? "Workflow running"
            : workflow.status === "failed"
            ? "Workflow failed"
            : "Workflow completed"}
        </span>
        <div className="flex items-center gap-2">
          <TokenUsageBadge usage={workflow.usage} />
          {workflow.status === "running" &&
            (elapsedSecs !== undefined ? (
              <span className="font-mono text-[11px] tabular-nums text-slate-500">{elapsedSecs}s</span>
            ) : (
              <ElapsedTimer startedAt={workflow.startedAt} running />
            ))}
        </div>
      </div>

      <div
        className={`min-h-0 flex-1 ${
          selectedMatch && !compact ? "grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]" : "flex flex-col"
        }`}
      >
        <div
          data-testid="analysis-workflow-graph"
          style={{
            backgroundImage: "radial-gradient(var(--wf-dot-color, #cbd5e1) 1px, transparent 1px)",
            backgroundSize: "14px 14px",
          }}
          className={`min-h-0 overflow-auto rounded border border-[var(--hw-border)] bg-[var(--hw-canvas)] p-3 ${
            selectedMatch && compact ? "hidden" : "flex-1"
          }`}
        >
          <div className="inline-flex min-w-full items-start" style={{ height: canvasHeight }}>
            {columns.map((col, colIdx) => {
              const nextCol = colIdx + 1 < columns.length ? columns[colIdx + 1] : null;
              return (
                <div key={col.id} className="flex shrink-0 items-start">
                  <div className="relative shrink-0" style={{ width: nodeW, height: canvasHeight }}>
                    {col.isParallel && col.title && (
                      <div
                        style={{ top: col.headerY ?? 0, height: GROUP_HEADER_H }}
                        className="absolute inset-x-0 flex items-center justify-between gap-1 px-0.5 text-[10px]"
                      >
                        <span className="min-w-0 truncate font-semibold text-slate-600" title={col.title}>
                          {col.title}
                        </span>
                        <span className="shrink-0 rounded border border-[var(--hw-border)] bg-[var(--hw-accent-soft)] px-1 py-0.5 font-medium text-[var(--hw-accent-text)]">
                          Parallel
                        </span>
                      </div>
                    )}

                    {col.nodes.map(({ step, y }) => {
                      const lastLog = step.logs[step.logs.length - 1];
                      const isSelected = selectedStepId === step.id;
                      return (
                        <button
                          key={step.id}
                          type="button"
                          data-testid={`workflow-node-${step.id}`}
                          onClick={() => setSelectedStepId(step.id)}
                          style={{ top: y, height: nodeH }}
                          title={`Click to inspect ${step.label}`}
                          className={`group absolute inset-x-0 flex flex-col justify-between rounded-md border px-2.5 py-1.5 text-left transition ${
                            isSelected
                              ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] ring-1 ring-[var(--hw-accent)]"
                              : NODE_CARD_STYLE[step.status]
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <StepStatusIcon status={step.status} />
                              <span
                                className={`min-w-0 truncate text-xs font-medium ${
                                  step.status === "pending" ? "text-slate-400" : "text-slate-900"
                                }`}
                              >
                                {step.label}
                              </span>
                            </span>
                            <IconChevronRight className="h-3 w-3 shrink-0 text-slate-300 transition group-hover:text-[var(--hw-accent)]" />
                          </div>
                          <div className="flex items-center justify-between gap-1 text-[10px] text-slate-500">
                            <span className="truncate font-mono">
                              {!compact && lastLog && step.status === "running"
                                ? lastLog
                                : renderNodeSubtitle(step)}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {nextCol && (
                    <svg
                      width={CONNECTOR_W}
                      height={canvasHeight}
                      viewBox={`0 0 ${CONNECTOR_W} ${canvasHeight}`}
                      className="shrink-0 overflow-visible"
                      aria-hidden="true"
                    >
                      {col.nodes.flatMap((fromNode) =>
                        nextCol.nodes.map((toNode) => {
                          const stroke = EDGE_STROKE[fromNode.step.status];
                          const d = `M 0 ${fromNode.cy} C ${CONNECTOR_W * 0.5} ${fromNode.cy}, ${
                            CONNECTOR_W * 0.5
                          } ${toNode.cy}, ${CONNECTOR_W} ${toNode.cy}`;
                          return (
                            <g key={`${fromNode.step.id}->${toNode.step.id}`}>
                              <path
                                d={d}
                                fill="none"
                                stroke={stroke}
                                strokeWidth={1.75}
                                className={
                                  fromNode.step.status === "running" ? "hw-edge-running" : undefined
                                }
                              />
                              <circle cx={0} cy={fromNode.cy} r={2.5} fill={stroke} />
                              <circle cx={CONNECTOR_W} cy={toNode.cy} r={2.5} fill={stroke} />
                            </g>
                          );
                        })
                      )}
                    </svg>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {selectedMatch && (
          <div data-testid="analysis-workflow-detail" className="flex min-h-0 flex-1 flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                {compact && (
                  <button
                    type="button"
                    onClick={() => setSelectedStepId(null)}
                    aria-label="Back to workflow graph"
                    className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                  >
                    <IconChevronLeft className="h-3 w-3" />
                    <span>Workflow</span>
                  </button>
                )}
                <IconTerminal className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                <StepStatusIcon status={selectedMatch.step.status} />
                <span className="min-w-0 truncate text-xs font-semibold text-slate-900">
                  {selectedMatch.step.label}
                </span>
                {selectedMatch.parent && (
                  <span className="rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">
                    {selectedMatch.parent.label}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {formatDuration(selectedMatch.step) && (
                  <span className="font-mono text-[11px] tabular-nums text-slate-500">
                    {formatDuration(selectedMatch.step)}
                  </span>
                )}
                <span
                  className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                    STATUS_BADGE_STYLE[selectedMatch.step.status]
                  }`}
                >
                  {selectedMatch.step.status}
                </span>
                {!compact && (
                  <button
                    type="button"
                    onClick={() => setSelectedStepId(null)}
                    aria-label="Back to workflow graph"
                    className="rounded border border-[var(--hw-border)] bg-[var(--hw-card)] px-1.5 py-0.5 text-[10px] text-slate-600 hover:bg-[var(--hw-subtle)]"
                  >
                    Hide
                  </button>
                )}
              </div>
            </div>

            {compact && allFlatNodes.length > 1 && (
              <div className="flex flex-wrap items-center gap-1">
                {allFlatNodes.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => setSelectedStepId(n.id)}
                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition ${
                      selectedMatch.step.id === n.id
                        ? "border-[var(--hw-accent)] bg-[var(--hw-accent-soft)] font-semibold text-[var(--hw-accent-text)]"
                        : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                    }`}
                  >
                    <StepStatusIcon status={n.status} />
                    <span className="max-w-[120px] truncate">{n.label}</span>
                  </button>
                ))}
              </div>
            )}

            {selectedMatch.step.detail && (
              <div className="rounded border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] text-slate-700">
                {selectedMatch.step.detail}
              </div>
            )}

            {selectedMatch.step.children && selectedMatch.step.children.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {selectedMatch.step.children.map((child) => (
                  <button
                    key={child.id}
                    type="button"
                    onClick={() => setSelectedStepId(child.id)}
                    className="inline-flex items-center gap-1.5 rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-800 hover:border-[var(--hw-accent)] hover:bg-[var(--hw-accent-soft)]"
                  >
                    <StepStatusIcon status={child.status} />
                    <span>{child.label}</span>
                  </button>
                ))}
              </div>
            )}

            <div
              data-testid="analysis-workflow-detail-logs"
              className={`min-h-0 flex-1 overflow-y-auto rounded-md bg-slate-950 px-3 py-2 font-mono text-[11px] leading-relaxed text-slate-100 ${
                compact ? "max-h-36" : "max-h-56"
              }`}
            >
              {selectedMatch.step.logs.length > 0 ? (
                selectedMatch.step.logs.map((entry, idx) => (
                  <div key={`${idx}-${entry}`} className="flex gap-2 break-words">
                    <span className="w-5 shrink-0 select-none text-right text-slate-500">
                      {idx + 1}
                    </span>
                    <span className="min-w-0 flex-1">{entry}</span>
                  </div>
                ))
              ) : (
                <div className="text-slate-400">
                  {selectedMatch.step.status === "running"
                    ? "Running — waiting for step output…"
                    : selectedMatch.step.status === "pending"
                    ? "Queued — waiting for upstream stage."
                    : "Completed with no extra log output."}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
