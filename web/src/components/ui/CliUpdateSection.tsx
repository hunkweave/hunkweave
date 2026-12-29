import { useEffect, useState } from "react";
import { checkCliUpgrade, fetchHealth, runCliUpgrade } from "../../lib/api";
import { isIdeHost } from "../../lib/ideBridge";
import type { CliUpgradeResponse } from "../../types/api";
import { Badge } from "./Badge";
import { Button } from "./Button";
import { Checkbox } from "./Checkbox";
import { InlineAlert } from "./InlineAlert";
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
      className="space-y-3 border-t border-[var(--hw-border)] pt-4"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <IconRefresh className="h-3.5 w-3.5 text-[var(--hw-muted)]" />
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-[var(--hw-muted)]">
            CLI &amp; Updates
          </h3>
        </div>
        {displayedVersion && (
          <Badge tone="neutral" mono>v{displayedVersion}</Badge>
        )}
      </div>

      <p className="text-[11px] leading-relaxed text-[var(--hw-muted)]">
        Check GitHub Releases and upgrade the running{" "}
        <code className="rounded bg-[var(--hw-subtle)] px-1 font-mono text-[10px]">hunkweave</code>{" "}
        CLI binary in place with SHA-256 verification.
      </p>

      <Checkbox
        label="Include pre-releases (alpha/beta)"
        checked={prerelease}
        disabled={busy}
        onChange={(e) => setPrerelease(e.target.checked)}
      />

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          loading={checking}
          disabled={busy}
          onClick={handleCheck}
          leadingIcon={<IconRefresh className="h-3 w-3" />}
        >
          {checking ? "Checking…" : "Check for updates"}
        </Button>

        {result && result.update_available && result.supported && !result.upgraded && (
          <Button
            variant="primary"
            size="sm"
            loading={upgrading}
            disabled={busy}
            onClick={handleUpgrade}
          >
            {upgrading ? "Upgrading…" : `Upgrade to v${result.latest_version}`}
          </Button>
        )}
      </div>

      {error && <InlineAlert tone="danger">{error}</InlineAlert>}

      {!error && result && result.upgraded && (
        <InlineAlert tone="success">
          <div className="flex items-center gap-1.5 font-medium">
            <IconCheckCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{result.message}</span>
          </div>
          <p className="mt-0.5 text-[10px] opacity-90">
            {isIdeHost()
              ? "Restart the Hunkweave sidecar server to use the new CLI."
              : "Restart hunkweave in your terminal to use the new CLI."}
          </p>
        </InlineAlert>
      )}

      {!error && result && !result.upgraded && !result.supported && (
        <InlineAlert tone="warning">{result.message}</InlineAlert>
      )}

      {!error && result && !result.upgraded && result.supported && result.update_available && (
        <InlineAlert tone="warning">
          Update available:{" "}
          <span className="font-mono font-medium">
            v{result.current_version} → v{result.latest_version}
          </span>
        </InlineAlert>
      )}

      {!error && result && !result.upgraded && result.supported && !result.update_available && (
        <InlineAlert tone="success">
          <div className="flex items-center gap-1.5">
            <IconCheckCircle className="h-3.5 w-3.5 shrink-0" />
            <span>Up to date (v{result.current_version})</span>
          </div>
        </InlineAlert>
      )}
    </section>
  );
}
