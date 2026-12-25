import { useEffect, useState } from "react";
import { checkCliUpgrade, fetchHealth, runCliUpgrade } from "../../lib/api";
import { isIdeHost } from "../../lib/ideBridge";
import type { CliUpgradeResponse } from "../../types/api";
import { IconCheckCircle, IconRefresh } from "./Icons";

export interface CliUpdateSectionProps {
  open: boolean;
}

/** Settings section to check for CLI updates and run `hunkweave upgrade`. */
export function CliUpdateSection({ open }: CliUpdateSectionProps) {
  const [serverVersion, setServerVersion] = useState<string | null>(null);
  const [prerelease, setPrerelease] = useState(false);
  const [checking, setChecking] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const [result, setResult] = useState<CliUpgradeResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    fetchHealth()
      .then((health) => {
        if (!active) return;
        setServerVersion(health.server_version);
        if (health.server_version.includes("-")) {
          setPrerelease(true);
        }
      })
      .catch(() => {
        // Ignore transient health lookup failure inside Settings.
      });
    return () => {
      active = false;
    };
  }, [open]);

  const busy = checking || upgrading;
  const displayedVersion = result?.current_version ?? serverVersion;

  const handleCheck = async () => {
    setChecking(true);
    setError(null);
    try {
      const res = await checkCliUpgrade({ prerelease });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to check for updates");
    } finally {
      setChecking(false);
    }
  };

  const handleUpgrade = async () => {
    setUpgrading(true);
    setError(null);
    try {
      const res = await runCliUpgrade({ prerelease });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "CLI upgrade failed");
    } finally {
      setUpgrading(false);
    }
  };

  return (
    <section
      data-testid="cli-update-section"
      className="space-y-3 border-t border-slate-200 pt-4"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <IconRefresh className="h-3.5 w-3.5 text-slate-500" />
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            CLI &amp; Updates
          </h3>
        </div>
        {displayedVersion && (
          <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-700">
            v{displayedVersion}
          </span>
        )}
      </div>

      <p className="text-[11px] leading-relaxed text-slate-500">
        Check GitHub Releases and upgrade the running{" "}
        <code className="rounded bg-slate-100 px-1 font-mono text-[10px]">hunkweave</code>{" "}
        CLI binary in place with SHA-256 verification.
      </p>

      <label className="flex cursor-pointer items-center gap-2 text-[11px] text-slate-700">
        <input
          type="checkbox"
          checked={prerelease}
          disabled={busy}
          onChange={(e) => setPrerelease(e.target.checked)}
          className="h-3.5 w-3.5 rounded border-slate-300 accent-[var(--hw-accent)]"
        />
        <span>Include pre-releases (alpha/beta)</span>
      </label>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={handleCheck}
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
        >
          <IconRefresh className={`h-3 w-3 ${checking ? "animate-spin" : ""}`} />
          <span>{checking ? "Checking…" : "Check for updates"}</span>
        </button>

        {result && result.update_available && result.supported && !result.upgraded && (
          <button
            type="button"
            onClick={handleUpgrade}
            disabled={busy}
            className="rounded bg-[var(--hw-accent)] px-2.5 py-1 text-[11px] font-semibold text-[var(--hw-accent-btn-text)] hover:bg-[var(--hw-accent-hover)] disabled:opacity-50"
          >
            {upgrading ? "Upgrading…" : `Upgrade to v${result.latest_version}`}
          </button>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="rounded border border-rose-300 bg-rose-50 px-2.5 py-2 text-[11px] text-rose-800"
        >
          {error}
        </div>
      )}

      {!error && result && result.upgraded && (
        <div className="space-y-1 rounded border border-emerald-300 bg-emerald-50 px-2.5 py-2 text-[11px] text-emerald-900">
          <div className="flex items-center gap-1.5 font-medium">
            <IconCheckCircle className="h-3.5 w-3.5 shrink-0 text-emerald-700" />
            <span>{result.message}</span>
          </div>
          <p className="text-[10px] text-emerald-800">
            {isIdeHost()
              ? "Restart the Hunkweave sidecar server to use the new CLI."
              : "Restart hunkweave in your terminal to use the new CLI."}
          </p>
        </div>
      )}

      {!error && result && !result.upgraded && !result.supported && (
        <div className="rounded border border-amber-300 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-900">
          {result.message}
        </div>
      )}

      {!error && result && !result.upgraded && result.supported && result.update_available && (
        <div className="rounded border border-amber-300 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-900">
          Update available:{" "}
          <span className="font-mono font-medium">
            v{result.current_version} → v{result.latest_version}
          </span>
        </div>
      )}

      {!error && result && !result.upgraded && result.supported && !result.update_available && (
        <div className="flex items-center gap-1.5 rounded border border-emerald-200 bg-emerald-50 px-2.5 py-2 text-[11px] text-emerald-800">
          <IconCheckCircle className="h-3.5 w-3.5 shrink-0" />
          <span>Up to date (v{result.current_version})</span>
        </div>
      )}
    </section>
  );
}
