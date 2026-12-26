import { useState } from "react";
import { isIdeHost } from "../../lib/ideBridge";
import type { StartContext } from "../../types/start";
import { Dialog } from "../ui/Dialog";
import {
  IconCheck,
  IconCheckCircle,
  IconCopy,
  IconCpu,
  IconFolder,
  IconShield,
  IconTerminal,
  IconXCircle,
} from "../ui/Icons";

export interface SetupDoctorDialogProps {
  open: boolean;
  onClose: () => void;
  context: StartContext | null;
  repoCount: number;
}

const PROVIDER_META: Record<string, { label: string; installCmd: string; hint: string }> = {
  claude: {
    label: "Claude Code CLI",
    installCmd: "npm i -g @anthropic-ai/claude-code",
    hint: "Install and run `claude` once to sign in.",
  },
  codex: {
    label: "OpenAI Codex CLI",
    installCmd: "npm i -g @openai/codex",
    hint: "Install and run `codex` once to sign in.",
  },
  copilot: {
    label: "GitHub Copilot CLI",
    installCmd: "gh extension install github/gh-copilot",
    hint: "Requires GitHub CLI (`gh`) authenticated with Copilot.",
  },
  agy: {
    label: "Antigravity CLI",
    installCmd: "agy login",
    hint: "Sign in via `agy login` to enable Antigravity analysis.",
  },
};

const DEFAULT_PROVIDER_ORDER = ["claude", "codex", "copilot", "agy"];

/** Interactive environment checker showing Offline AST readiness, AI CLIs, and IDE bridge status. */
export function SetupDoctorDialog({
  open,
  onClose,
  context,
  repoCount,
}: SetupDoctorDialogProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const ideHost = isIdeHost();

  const statusMap = new Map<string, boolean>();
  for (const p of context?.providers ?? []) {
    statusMap.set(p.name, p.available);
  }
  const providerNames = Array.from(
    new Set([...DEFAULT_PROVIDER_ORDER, ...(context?.providers.map((p) => p.name) ?? [])])
  );
  const availableCount = providerNames.filter((name) => statusMap.get(name)).length;

  const copyCommand = async (id: string, command: string) => {
    try {
      await navigator.clipboard?.writeText(command);
      setCopiedId(id);
      setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1800);
    } catch {
      // Clipboard may be unavailable in restricted environments.
    }
  };

  return (
    <Dialog open={open} label="Setup & Environment Doctor" onClose={onClose}>
      <div
        data-testid="setup-doctor-dialog"
        className="flex max-h-[85vh] flex-col overflow-hidden bg-[var(--hw-card)] text-[var(--hw-text)]"
      >
        <div className="flex items-center justify-between border-b border-[var(--hw-border)] bg-[var(--hw-subtle)] px-5 py-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Setup &amp; Environment Doctor</h2>
            <p className="text-xs text-slate-600">
              {availableCount > 0
                ? `${availableCount} of ${providerNames.length} AI CLIs detected · Offline AST ready`
                : "No AI CLIs detected yet · Offline AST & full Diff Cockpit ready"}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded border border-[var(--hw-border-strong)] bg-[var(--hw-card)] px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-[var(--hw-subtle)]"
          >
            Close
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          <section className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-3.5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <IconShield className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" />
                <div>
                  <div className="font-semibold text-emerald-950">
                    Core Engine &amp; Offline AST
                  </div>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-emerald-900">
                    Unified, Split, Ribbon, Clean, and 3-Way diffs, Review Notes, Walkthrough UI, and
                    Offline AST grouping work immediately with zero AI setup or API keys.
                  </p>
                </div>
              </div>
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-300 bg-white px-2 py-0.5 text-[10px] font-semibold text-emerald-800">
                <IconCheckCircle className="h-3 w-3" />
                <span>Ready</span>
              </span>
            </div>
          </section>

          <section className="space-y-2">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <IconCpu className="h-3.5 w-3.5" />
              <span>AI CLI Providers (optional)</span>
            </div>
            <div className="divide-y divide-[var(--hw-border)] rounded-lg border border-[var(--hw-border)] bg-[var(--hw-card)]">
              {providerNames.map((name) => {
                const available = Boolean(statusMap.get(name));
                const meta = PROVIDER_META[name] ?? {
                  label: name,
                  installCmd: `which ${name}`,
                  hint: "Ensure this CLI is installed and available on PATH.",
                };
                return (
                  <div
                    key={name}
                    className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-slate-900">{meta.label}</span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                            available
                              ? "border-emerald-300 bg-emerald-50 text-emerald-800"
                              : "border-[var(--hw-border)] bg-[var(--hw-subtle)] text-slate-600"
                          }`}
                        >
                          {available ? (
                            <IconCheckCircle className="h-3 w-3" />
                          ) : (
                            <IconXCircle className="h-3 w-3" />
                          )}
                          <span>{available ? "Detected" : "Not found"}</span>
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-slate-500">{meta.hint}</p>
                    </div>
                    {!available && (
                      <button
                        type="button"
                        onClick={() => void copyCommand(name, meta.installCmd)}
                        title={meta.installCmd}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded border border-[var(--hw-border-strong)] bg-[var(--hw-subtle)] px-2 py-1 font-mono text-[10.5px] text-slate-800 hover:bg-[var(--hw-card)]"
                      >
                        {copiedId === name ? (
                          <>
                            <IconCheck className="h-3 w-3 text-emerald-600" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <IconTerminal className="h-3 w-3 text-slate-500" />
                            <span>Copy setup</span>
                            <IconCopy className="h-3 w-3 text-slate-400" />
                          </>
                        )}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          <section className="space-y-2">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <IconFolder className="h-3.5 w-3.5" />
              <span>Workspace &amp; IDE Bridge</span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="rounded-lg border border-[var(--hw-border)] bg-[var(--hw-subtle)] px-3 py-2">
                <div className="text-[10.5px] font-medium text-slate-500">Host surface</div>
                <div className="mt-0.5 font-semibold text-slate-900">
                  {ideHost ? "IDE Webview Bridge" : "Standalone Browser"}
                </div>
              </div>
              <div className="rounded-lg border border-[var(--hw-border)] bg-[var(--hw-subtle)] px-3 py-2">
                <div className="text-[10.5px] font-medium text-slate-500">Remembered repos</div>
                <div className="mt-0.5 font-semibold text-slate-900">
                  {repoCount === 0 ? "None yet (try Demo Review)" : `${repoCount} repository(ies)`}
                </div>
              </div>
            </div>
          </section>
        </div>
      </div>
    </Dialog>
  );
}
